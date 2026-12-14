import { constantTimeEqual, hmacSha256Hex } from "./crypto";
import { declaredBodyTooLarge, jsonResponse, type ResolvedRuntime, type WorkerEnv } from "./env";

/**
 * Internal team login — PREVIEW/DEV ONLY, disabled by default.
 *
 * Why this exists: the official test numbers are not Telegram-linked, so a
 * team member who signs out cannot get back in through the bot, and the
 * preview origin is not in ALLOWED_ORIGINS so linking cannot even start
 * there. Rasha asked for an internal login with an allowlist, server-side
 * verification, hashed credentials, attempt limits, audit, immediate
 * revocation, and a hard production ban.
 *
 * Shape: the browser posts {username, password} here. This Worker checks
 * the username against a non-secret allowlist, verifies the password
 * against a PBKDF2 hash in D1 (never plaintext), rate-limits and audits
 * every attempt, then asks Supabase Auth (Admin generateLink) for a
 * one-time magic-link token hash for that member's internal email identity
 * and returns only that hash. The browser exchanges it with
 * supabase.auth.verifyOtp({token_hash, type:"magiclink"}), so the session,
 * refresh, RLS and Realtime are fully native — no fake client login, no
 * RLS bypass, and no service key ever reaches the frontend.
 *
 * Hard gates, all required or the route is 404:
 * - INTERNAL_TEAM_LOGIN_ENABLED === "true" (production never sets it)
 * - INTERNAL_TEAM_ALLOWED_ORIGINS lists the exact preview/dev origin
 * - INTERNAL_TEAM_USERNAMES lists the exact team usernames
 * - SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (secret) + audit HMAC secret
 * The service-role key is the big decision: it can administer every user.
 * It lives only as a Worker secret, is used for exactly one Admin call,
 * and must be approved by Mohammed/Rasha before any remote setup.
 */

export const INTERNAL_TEAM_LOGIN_PATH = "/internal/team-login";

const MAX_BODY_BYTES = 1024;
const USERNAME_PATTERN = /^[a-z0-9_]{2,24}$/;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_WINDOW = 5;
const PBKDF2_ITERATIONS = 210_000;

export interface TeamCredential {
  username: string;
  internalEmail: string;
  passwordHash: string;
  revokedAtMs: number | null;
}

export interface TeamLoginStore {
  findCredential(username: string): Promise<TeamCredential | null>;
  countRecentFailures(username: string, requesterHash: string, sinceMs: number): Promise<number>;
  recordAudit(event: {
    username: string;
    requesterHash: string;
    outcome: "success" | "failure" | "rate_limited" | "revoked";
    atMs: number;
  }): Promise<void>;
}

/** D1-backed store; tables come from migrations/0003_internal_team_login.sql. */
export class D1TeamLoginStore implements TeamLoginStore {
  constructor(private readonly db: D1Database) {}

  async findCredential(username: string): Promise<TeamCredential | null> {
    const row = await this.db
      .prepare(
        "SELECT username, internal_email, password_hash, revoked_at_ms FROM internal_team_credentials WHERE username = ?",
      )
      .bind(username)
      .first<{
        username: string;
        internal_email: string;
        password_hash: string;
        revoked_at_ms: number | null;
      }>();
    if (!row) return null;
    return {
      username: row.username,
      internalEmail: row.internal_email,
      passwordHash: row.password_hash,
      revokedAtMs: row.revoked_at_ms,
    };
  }

  async countRecentFailures(
    username: string,
    requesterHash: string,
    sinceMs: number,
  ): Promise<number> {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM internal_team_login_audit WHERE username = ? AND requester_hash = ? AND outcome = 'failure' AND at_ms >= ?",
      )
      .bind(username, requesterHash, sinceMs)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async recordAudit(event: {
    username: string;
    requesterHash: string;
    outcome: "success" | "failure" | "rate_limited" | "revoked";
    atMs: number;
  }): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO internal_team_login_audit (username, requester_hash, outcome, at_ms) VALUES (?, ?, ?, ?)",
      )
      .bind(event.username, event.requesterHash, event.outcome, event.atMs)
      .run();
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return base64Url(new Uint8Array(bits));
}

/** Hash a team password for seeding D1. Format: pbkdf2$iterations$salt$hash. */
export async function hashTeamPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${base64Url(salt)}$${hash}`;
}

export async function verifyTeamPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 2_000_000) {
    return false;
  }
  try {
    const candidate = await pbkdf2(password, fromBase64Url(parts[2] ?? ""), iterations);
    return constantTimeEqual(candidate, parts[3] ?? "");
  } catch {
    return false;
  }
}

function csv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export interface TeamLoginConfig {
  allowedOrigins: string[];
  usernames: string[];
  supabaseUrl: string;
  serviceRoleKey: string;
  auditSecret: string;
}

/** Null unless every hard gate is explicitly configured. Default: off. */
export function teamLoginConfig(env: WorkerEnv): TeamLoginConfig | null {
  if (env.INTERNAL_TEAM_LOGIN_ENABLED !== "true") return null;
  const allowedOrigins = csv(env.INTERNAL_TEAM_ALLOWED_ORIGINS);
  const usernames = csv(env.INTERNAL_TEAM_USERNAMES);
  const supabaseUrl = env.SUPABASE_URL?.trim();
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const auditSecret = env.INTERNAL_TEAM_AUDIT_SECRET?.trim();
  if (
    allowedOrigins.length === 0 ||
    usernames.length === 0 ||
    !supabaseUrl ||
    !serviceRoleKey ||
    !auditSecret
  ) {
    return null;
  }
  // Production ban: only workers.dev preview/dev origins may ever be listed.
  if (
    !allowedOrigins.every((origin) =>
      /^https:\/\/[a-z0-9-]+\.rayyan-mu\.workers\.dev$/.test(origin),
    )
  ) {
    return null;
  }
  return { allowedOrigins, usernames, supabaseUrl, serviceRoleKey, auditSecret };
}

export async function handleInternalTeamLogin(
  request: Request,
  env: WorkerEnv,
  store: TeamLoginStore,
  runtime: ResolvedRuntime,
): Promise<Response> {
  const config = teamLoginConfig(env);
  if (!config) return jsonResponse({ error: "not_found" }, 404);

  const origin = request.headers.get("origin");
  if (!origin || !config.allowedOrigins.includes(origin)) {
    return jsonResponse({ error: "forbidden_origin" }, 403);
  }
  const cors = { "access-control-allow-origin": origin, vary: "Origin" };
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
        "cache-control": "no-store",
      },
    });
  }
  if (request.method !== "POST") return jsonResponse({ error: "not_found" }, 404, cors);

  const body = declaredBodyTooLarge(request, MAX_BODY_BYTES)
    ? new ArrayBuffer(MAX_BODY_BYTES + 1)
    : await request.arrayBuffer();
  let username = "";
  let password = "";
  if (body.byteLength <= MAX_BODY_BYTES) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.username === "string") username = record.username.trim().toLowerCase();
        if (typeof record.password === "string") password = record.password;
      }
    } catch {
      username = "";
    }
  }

  const nowMs = runtime.now();
  const requester = request.headers.get("cf-connecting-ip") ?? "unknown";
  const requesterHash = await hmacSha256Hex(
    config.auditSecret,
    "mesup-team-login-requester",
    requester,
  );
  const audit = (outcome: "success" | "failure" | "rate_limited" | "revoked") =>
    store.recordAudit({ username: username || "invalid", requesterHash, outcome, atMs: nowMs });

  // One generic refusal for every credential problem: no allowlist oracle.
  const refuse = async (outcome: "failure" | "revoked") => {
    await audit(outcome).catch(() => {});
    return jsonResponse({ error: "invalid_credentials" }, 401, cors);
  };

  if (!USERNAME_PATTERN.test(username) || password.length < 8 || password.length > 128) {
    return refuse("failure");
  }
  const failures = await store
    .countRecentFailures(username, requesterHash, nowMs - FAILURE_WINDOW_MS)
    .catch(() => MAX_FAILURES_PER_WINDOW);
  if (failures >= MAX_FAILURES_PER_WINDOW) {
    await audit("rate_limited").catch(() => {});
    return jsonResponse({ error: "rate_limited" }, 429, cors);
  }
  if (!config.usernames.includes(username)) return refuse("failure");

  const credential = await store.findCredential(username).catch(() => null);
  if (!credential) return refuse("failure");
  if (credential.revokedAtMs !== null) return refuse("revoked");
  if (!(await verifyTeamPassword(password, credential.passwordHash))) return refuse("failure");

  // Mint a one-time Supabase magic-link token hash for the internal email
  // identity. The service key never leaves this Worker.
  let tokenHash: string | null = null;
  try {
    const response = await runtime.fetchFn(`${config.supabaseUrl}/auth/v1/admin/generate_link`, {
      method: "POST",
      headers: {
        apikey: config.serviceRoleKey,
        authorization: `Bearer ${config.serviceRoleKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "magiclink", email: credential.internalEmail }),
    });
    if (response.ok) {
      const payload: unknown = await response.json().catch(() => null);
      if (typeof payload === "object" && payload !== null) {
        const record = payload as Record<string, unknown>;
        const properties =
          typeof record.properties === "object" && record.properties !== null
            ? (record.properties as Record<string, unknown>)
            : {};
        const candidate = record.hashed_token ?? properties.hashed_token;
        if (typeof candidate === "string" && candidate.length > 0) tokenHash = candidate;
      }
    }
  } catch {
    tokenHash = null;
  }
  if (!tokenHash) {
    await audit("failure").catch(() => {});
    return jsonResponse({ error: "unavailable" }, 503, cors);
  }

  await audit("success").catch(() => {});
  return jsonResponse({ token_hash: tokenHash, type: "magiclink" }, 200, cors);
}

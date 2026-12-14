import { constantTimeEqual, hmacSha256Hex, randomLinkToken, sha256Hex } from "./crypto";
import { declaredBodyTooLarge, jsonResponse, type ResolvedRuntime, type WorkerEnv } from "./env";
import { hashTeamPassword, teamLoginConfig } from "./internal-team-login";

/**
 * One-time team password setup — preview Worker only.
 *
 * Each member chooses their own password; nobody else ever sees it.
 * An operator mints a setup link per member with the admin secret
 * (POST /internal/team-setup/mint, Bearer INTERNAL_TEAM_ADMIN_SECRET).
 * The link carries a 256-bit token in the URL fragment of the preview
 * origin, so it is never sent to a server or written to access logs.
 * Only the token's SHA-256 hash is stored, bound to one username,
 * expiring in 24 hours, single use: redeeming marks it used in the same
 * conditional update that claims it, so a replay cannot race through.
 * The password is stored only as a PBKDF2 hash (hashTeamPassword).
 * Minting a new link invalidates earlier unused links for that member.
 * Neither token nor password is ever logged.
 */

export const TEAM_SETUP_MINT_PATH = "/internal/team-setup/mint";
export const TEAM_SETUP_REDEEM_PATH = "/internal/team-setup";
export const PREVIEW_ORIGIN = "https://mesup-preview.rayyan-mu.workers.dev";
export const TEAM_USERNAMES = ["rayyan", "rasha", "salma"] as const;

const MAX_BODY_BYTES = 1024;
const SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface TeamSetupStore {
  invalidateUnusedTokens(username: string, atMs: number): Promise<void>;
  createToken(
    username: string,
    tokenHash: string,
    expiresAtMs: number,
    atMs: number,
  ): Promise<void>;
  /** Atomically claim a token; returns its username or null. */
  claimToken(tokenHash: string, nowMs: number): Promise<string | null>;
  upsertCredential(
    username: string,
    internalEmail: string,
    passwordHash: string,
    atMs: number,
  ): Promise<void>;
  recordAudit(event: {
    username: string;
    requesterHash: string;
    outcome: "success" | "failure" | "rate_limited" | "revoked";
    atMs: number;
  }): Promise<void>;
}

export class D1TeamSetupStore implements TeamSetupStore {
  constructor(private readonly db: D1Database) {}

  async invalidateUnusedTokens(username: string, atMs: number): Promise<void> {
    await this.db
      .prepare(
        "UPDATE internal_team_setup_tokens SET used_at_ms = ? WHERE username = ? AND used_at_ms IS NULL",
      )
      .bind(atMs, username)
      .run();
  }

  async createToken(
    username: string,
    tokenHash: string,
    expiresAtMs: number,
    atMs: number,
  ): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO internal_team_setup_tokens (token_hash, username, expires_at_ms, used_at_ms, created_at_ms) VALUES (?, ?, ?, NULL, ?)",
      )
      .bind(tokenHash, username, expiresAtMs, atMs)
      .run();
  }

  async claimToken(tokenHash: string, nowMs: number): Promise<string | null> {
    const row = await this.db
      .prepare(
        "UPDATE internal_team_setup_tokens SET used_at_ms = ? WHERE token_hash = ? AND used_at_ms IS NULL AND expires_at_ms > ? RETURNING username",
      )
      .bind(nowMs, tokenHash, nowMs)
      .first<{ username: string }>();
    return row?.username ?? null;
  }

  async upsertCredential(
    username: string,
    internalEmail: string,
    passwordHash: string,
    atMs: number,
  ): Promise<void> {
    await this.db
      .prepare(
        "INSERT INTO internal_team_credentials (username, internal_email, password_hash, revoked_at_ms, created_at_ms) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, revoked_at_ms = NULL",
      )
      .bind(username, internalEmail, passwordHash, atMs)
      .run();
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

/**
 * Preview-only hard gate shared by login, mint, and redeem: the login
 * config must exist, its only allowed origin must be the preview origin,
 * and its usernames must be a subset of the team. Anything else: closed.
 */
export function previewTeamConfig(env: WorkerEnv) {
  const config = teamLoginConfig(env);
  if (!config) return null;
  if (config.allowedOrigins.length !== 1 || config.allowedOrigins[0] !== PREVIEW_ORIGIN) {
    return null;
  }
  if (!config.usernames.every((u) => (TEAM_USERNAMES as readonly string[]).includes(u))) {
    return null;
  }
  return config;
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (declaredBodyTooLarge(request, MAX_BODY_BYTES)) return null;
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/** Operator-only: mint a one-time setup link for one team member. */
export async function handleTeamSetupMint(
  request: Request,
  env: WorkerEnv,
  store: TeamSetupStore,
  runtime: ResolvedRuntime,
): Promise<Response> {
  const config = previewTeamConfig(env);
  const adminSecret = env.INTERNAL_TEAM_ADMIN_SECRET?.trim();
  if (!config || !adminSecret) return jsonResponse({ error: "not_found" }, 404);
  if (request.method !== "POST") return jsonResponse({ error: "not_found" }, 404);

  const authorization = request.headers.get("authorization") ?? "";
  const presented = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!presented || !constantTimeEqual(presented, adminSecret)) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  const body = await readJson(request);
  const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
  if (!config.usernames.includes(username)) {
    return jsonResponse({ error: "invalid_username" }, 400);
  }

  const nowMs = runtime.now();
  const token = randomLinkToken();
  await store.invalidateUnusedTokens(username, nowMs);
  await store.createToken(username, await sha256Hex(token), nowMs + SETUP_TOKEN_TTL_MS, nowMs);
  const requesterHash = await hmacSha256Hex(
    config.auditSecret,
    "mesup-team-login-requester",
    request.headers.get("cf-connecting-ip") ?? "unknown",
  );
  await store
    .recordAudit({ username, requesterHash, outcome: "success", atMs: nowMs })
    .catch(() => {});
  // Fragment, not query: fragments never reach servers or access logs.
  return jsonResponse(
    {
      username,
      setup_url: `${PREVIEW_ORIGIN}/#team-setup=${token}`,
      expires_at_ms: nowMs + SETUP_TOKEN_TTL_MS,
    },
    200,
  );
}

/** Member-facing: redeem a setup token and choose a password. */
export async function handleTeamSetupRedeem(
  request: Request,
  env: WorkerEnv,
  store: TeamSetupStore,
  runtime: ResolvedRuntime,
): Promise<Response> {
  const config = previewTeamConfig(env);
  if (!config) return jsonResponse({ error: "not_found" }, 404);
  const origin = request.headers.get("origin");
  if (origin !== PREVIEW_ORIGIN) return jsonResponse({ error: "forbidden_origin" }, 403);
  const cors = { "access-control-allow-origin": PREVIEW_ORIGIN, vary: "Origin" };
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

  const body = await readJson(request);
  const token = typeof body?.token === "string" ? body.token : "";
  const password = typeof body?.password === "string" ? body.password : "";
  // One generic refusal: never say whether the token existed or expired.
  const refuse = () => jsonResponse({ error: "invalid_setup_link" }, 401, cors);
  if (!TOKEN_PATTERN.test(token) || password.length < 8 || password.length > 128) {
    return refuse();
  }

  const nowMs = runtime.now();
  const username = await store.claimToken(await sha256Hex(token), nowMs).catch(() => null);
  if (!username || !config.usernames.includes(username)) return refuse();

  await store.upsertCredential(
    username,
    `${username}@team.mesup.internal`,
    await hashTeamPassword(password),
    nowMs,
  );
  const requesterHash = await hmacSha256Hex(
    config.auditSecret,
    "mesup-team-login-requester",
    request.headers.get("cf-connecting-ip") ?? "unknown",
  );
  await store
    .recordAudit({ username, requesterHash, outcome: "success", atMs: nowMs })
    .catch(() => {});
  return jsonResponse({ ok: true, username }, 200, cors);
}

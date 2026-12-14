var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/env.ts
function resolveRuntime(dependencies = {}) {
  return {
    // Wrapped, never the bare global: calling an extracted fetch with a
    // foreign receiver throws in the Workers runtime.
    fetchFn: dependencies.fetchFn ?? ((input, init) => fetch(input, init)),
    now: dependencies.now ?? Date.now,
    log: dependencies.logSafeEvent ?? ((event) => {
      console.log(JSON.stringify({ event }));
    })
  };
}
__name(resolveRuntime, "resolveRuntime");
function jsonResponse(body, status, headers = {}) {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}
__name(jsonResponse, "jsonResponse");
function declaredBodyTooLarge(request, maxBytes) {
  const declared = Number(request.headers.get("content-length"));
  return Number.isFinite(declared) && declared > maxBytes;
}
__name(declaredBodyTooLarge, "declaredBodyTooLarge");

// src/crypto.ts
function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(hex, "hex");
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return hex(new Uint8Array(digest));
}
__name(sha256Hex, "sha256Hex");
async function hmacSha256Hex(key, domain, value) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(`${domain}:${value}`)
  );
  return hex(new Uint8Array(signature));
}
__name(hmacSha256Hex, "hmacSha256Hex");
function randomLinkToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
__name(randomLinkToken, "randomLinkToken");
function constantTimeEqual(left, right) {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  let difference = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}
__name(constantTimeEqual, "constantTimeEqual");

// src/internal-team-login.ts
var INTERNAL_TEAM_LOGIN_PATH = "/internal/team-login";
var MAX_BODY_BYTES = 1024;
var USERNAME_PATTERN = /^[a-z0-9_]{2,24}$/;
var FAILURE_WINDOW_MS = 15 * 60 * 1e3;
var MAX_FAILURES_PER_WINDOW = 5;
var PBKDF2_ITERATIONS = 21e4;
var D1TeamLoginStore = class {
  constructor(db) {
    this.db = db;
  }
  db;
  static {
    __name(this, "D1TeamLoginStore");
  }
  async findCredential(username) {
    const row = await this.db.prepare(
      "SELECT username, internal_email, password_hash, revoked_at_ms FROM internal_team_credentials WHERE username = ?"
    ).bind(username).first();
    if (!row) return null;
    return {
      username: row.username,
      internalEmail: row.internal_email,
      passwordHash: row.password_hash,
      revokedAtMs: row.revoked_at_ms
    };
  }
  async countRecentFailures(username, requesterHash, sinceMs) {
    const row = await this.db.prepare(
      "SELECT COUNT(*) AS n FROM internal_team_login_audit WHERE username = ? AND requester_hash = ? AND outcome = 'failure' AND at_ms >= ?"
    ).bind(username, requesterHash, sinceMs).first();
    return row?.n ?? 0;
  }
  async recordAudit(event) {
    await this.db.prepare(
      "INSERT INTO internal_team_login_audit (username, requester_hash, outcome, at_ms) VALUES (?, ?, ?, ?)"
    ).bind(event.username, event.requesterHash, event.outcome, event.atMs).run();
  }
};
function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
__name(base64Url, "base64Url");
function fromBase64Url(value) {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - padded.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
__name(fromBase64Url, "fromBase64Url");
async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return base64Url(new Uint8Array(bits));
}
__name(pbkdf2, "pbkdf2");
async function hashTeamPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${base64Url(salt)}$${hash}`;
}
__name(hashTeamPassword, "hashTeamPassword");
async function verifyTeamPassword(password, stored) {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1e5 || iterations > 2e6) {
    return false;
  }
  try {
    const candidate = await pbkdf2(password, fromBase64Url(parts[2] ?? ""), iterations);
    return constantTimeEqual(candidate, parts[3] ?? "");
  } catch {
    return false;
  }
}
__name(verifyTeamPassword, "verifyTeamPassword");
function csv(value) {
  return (value ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}
__name(csv, "csv");
function teamLoginConfig(env) {
  if (env.INTERNAL_TEAM_LOGIN_ENABLED !== "true") return null;
  const allowedOrigins = csv(env.INTERNAL_TEAM_ALLOWED_ORIGINS);
  const usernames = csv(env.INTERNAL_TEAM_USERNAMES);
  const supabaseUrl = env.SUPABASE_URL?.trim();
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const auditSecret = env.INTERNAL_TEAM_AUDIT_SECRET?.trim();
  if (allowedOrigins.length === 0 || usernames.length === 0 || !supabaseUrl || !serviceRoleKey || !auditSecret) {
    return null;
  }
  if (!allowedOrigins.every(
    (origin) => /^https:\/\/[a-z0-9-]+\.rayyan-mu\.workers\.dev$/.test(origin)
  )) {
    return null;
  }
  return { allowedOrigins, usernames, supabaseUrl, serviceRoleKey, auditSecret };
}
__name(teamLoginConfig, "teamLoginConfig");
async function handleInternalTeamLogin(request, env, store, runtime) {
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
        "cache-control": "no-store"
      }
    });
  }
  if (request.method !== "POST") return jsonResponse({ error: "not_found" }, 404, cors);
  const body = declaredBodyTooLarge(request, MAX_BODY_BYTES) ? new ArrayBuffer(MAX_BODY_BYTES + 1) : await request.arrayBuffer();
  let username = "";
  let password = "";
  if (body.byteLength <= MAX_BODY_BYTES) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed;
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
    requester
  );
  const audit = /* @__PURE__ */ __name((outcome) => store.recordAudit({ username: username || "invalid", requesterHash, outcome, atMs: nowMs }), "audit");
  const refuse = /* @__PURE__ */ __name(async (outcome) => {
    await audit(outcome).catch(() => {
    });
    return jsonResponse({ error: "invalid_credentials" }, 401, cors);
  }, "refuse");
  if (!USERNAME_PATTERN.test(username) || password.length < 8 || password.length > 128) {
    return refuse("failure");
  }
  const failures = await store.countRecentFailures(username, requesterHash, nowMs - FAILURE_WINDOW_MS).catch(() => MAX_FAILURES_PER_WINDOW);
  if (failures >= MAX_FAILURES_PER_WINDOW) {
    await audit("rate_limited").catch(() => {
    });
    return jsonResponse({ error: "rate_limited" }, 429, cors);
  }
  if (!config.usernames.includes(username)) return refuse("failure");
  const credential = await store.findCredential(username).catch(() => null);
  if (!credential) return refuse("failure");
  if (credential.revokedAtMs !== null) return refuse("revoked");
  if (!await verifyTeamPassword(password, credential.passwordHash)) return refuse("failure");
  let tokenHash = null;
  try {
    const response = await runtime.fetchFn(`${config.supabaseUrl}/auth/v1/admin/generate_link`, {
      method: "POST",
      headers: {
        apikey: config.serviceRoleKey,
        authorization: `Bearer ${config.serviceRoleKey}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ type: "magiclink", email: credential.internalEmail })
    });
    if (response.ok) {
      const payload = await response.json().catch(() => null);
      if (typeof payload === "object" && payload !== null) {
        const record = payload;
        const properties = typeof record.properties === "object" && record.properties !== null ? record.properties : {};
        const candidate = record.hashed_token ?? properties.hashed_token;
        if (typeof candidate === "string" && candidate.length > 0) tokenHash = candidate;
      }
    }
  } catch {
    tokenHash = null;
  }
  if (!tokenHash) {
    await audit("failure").catch(() => {
    });
    return jsonResponse({ error: "unavailable" }, 503, cors);
  }
  await audit("success").catch(() => {
  });
  return jsonResponse({ token_hash: tokenHash, type: "magiclink" }, 200, cors);
}
__name(handleInternalTeamLogin, "handleInternalTeamLogin");

// src/team-setup.ts
var TEAM_SETUP_MINT_PATH = "/internal/team-setup/mint";
var TEAM_SETUP_REDEEM_PATH = "/internal/team-setup";
var PREVIEW_ORIGIN = "https://mesup-preview.rayyan-mu.workers.dev";
var TEAM_USERNAMES = ["rayyan", "rasha", "salma"];
var MAX_BODY_BYTES2 = 1024;
var SETUP_TOKEN_TTL_MS = 24 * 60 * 60 * 1e3;
var TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
var D1TeamSetupStore = class {
  constructor(db) {
    this.db = db;
  }
  db;
  static {
    __name(this, "D1TeamSetupStore");
  }
  async invalidateUnusedTokens(username, atMs) {
    await this.db.prepare(
      "UPDATE internal_team_setup_tokens SET used_at_ms = ? WHERE username = ? AND used_at_ms IS NULL"
    ).bind(atMs, username).run();
  }
  async createToken(username, tokenHash, expiresAtMs, atMs) {
    await this.db.prepare(
      "INSERT INTO internal_team_setup_tokens (token_hash, username, expires_at_ms, used_at_ms, created_at_ms) VALUES (?, ?, ?, NULL, ?)"
    ).bind(tokenHash, username, expiresAtMs, atMs).run();
  }
  async claimToken(tokenHash, nowMs) {
    const row = await this.db.prepare(
      "UPDATE internal_team_setup_tokens SET used_at_ms = ? WHERE token_hash = ? AND used_at_ms IS NULL AND expires_at_ms > ? RETURNING username"
    ).bind(nowMs, tokenHash, nowMs).first();
    return row?.username ?? null;
  }
  async upsertCredential(username, internalEmail, passwordHash, atMs) {
    await this.db.prepare(
      "INSERT INTO internal_team_credentials (username, internal_email, password_hash, revoked_at_ms, created_at_ms) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(username) DO UPDATE SET password_hash = excluded.password_hash, revoked_at_ms = NULL"
    ).bind(username, internalEmail, passwordHash, atMs).run();
  }
  async recordAudit(event) {
    await this.db.prepare(
      "INSERT INTO internal_team_login_audit (username, requester_hash, outcome, at_ms) VALUES (?, ?, ?, ?)"
    ).bind(event.username, event.requesterHash, event.outcome, event.atMs).run();
  }
};
function previewTeamConfig(env) {
  const config = teamLoginConfig(env);
  if (!config) return null;
  if (config.allowedOrigins.length !== 1 || config.allowedOrigins[0] !== PREVIEW_ORIGIN) {
    return null;
  }
  if (!config.usernames.every((u) => TEAM_USERNAMES.includes(u))) {
    return null;
  }
  return config;
}
__name(previewTeamConfig, "previewTeamConfig");
async function readJson(request) {
  if (declaredBodyTooLarge(request, MAX_BODY_BYTES2)) return null;
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES2) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}
__name(readJson, "readJson");
async function handleTeamSetupMint(request, env, store, runtime) {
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
    request.headers.get("cf-connecting-ip") ?? "unknown"
  );
  await store.recordAudit({ username, requesterHash, outcome: "success", atMs: nowMs }).catch(() => {
  });
  return jsonResponse(
    {
      username,
      setup_url: `${PREVIEW_ORIGIN}/#team-setup=${token}`,
      expires_at_ms: nowMs + SETUP_TOKEN_TTL_MS
    },
    200
  );
}
__name(handleTeamSetupMint, "handleTeamSetupMint");
async function handleTeamSetupRedeem(request, env, store, runtime) {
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
        "cache-control": "no-store"
      }
    });
  }
  if (request.method !== "POST") return jsonResponse({ error: "not_found" }, 404, cors);
  const body = await readJson(request);
  const token = typeof body?.token === "string" ? body.token : "";
  const password = typeof body?.password === "string" ? body.password : "";
  const refuse = /* @__PURE__ */ __name(() => jsonResponse({ error: "invalid_setup_link" }, 401, cors), "refuse");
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
    nowMs
  );
  const requesterHash = await hmacSha256Hex(
    config.auditSecret,
    "mesup-team-login-requester",
    request.headers.get("cf-connecting-ip") ?? "unknown"
  );
  await store.recordAudit({ username, requesterHash, outcome: "success", atMs: nowMs }).catch(() => {
  });
  return jsonResponse({ ok: true, username }, 200, cors);
}
__name(handleTeamSetupRedeem, "handleTeamSetupRedeem");

// src/preview-team-login.ts
async function handlePreviewTeamRequest(request, env = {}, dependencies = {}) {
  const { pathname } = new URL(request.url);
  if (request.method === "GET" && pathname === "/health") {
    return jsonResponse({ service: "mesup-preview-team-login", status: "foundation" }, 200);
  }
  if (!env.DB || !previewTeamConfig(env)) {
    return jsonResponse({ error: "not_found" }, 404);
  }
  const runtime = resolveRuntime(dependencies);
  if (pathname === INTERNAL_TEAM_LOGIN_PATH) {
    return handleInternalTeamLogin(request, env, new D1TeamLoginStore(env.DB), runtime);
  }
  if (pathname === TEAM_SETUP_MINT_PATH) {
    return handleTeamSetupMint(request, env, new D1TeamSetupStore(env.DB), runtime);
  }
  if (pathname === TEAM_SETUP_REDEEM_PATH) {
    return handleTeamSetupRedeem(request, env, new D1TeamSetupStore(env.DB), runtime);
  }
  return jsonResponse({ error: "not_found" }, 404);
}
__name(handlePreviewTeamRequest, "handlePreviewTeamRequest");
var preview_team_login_default = {
  fetch: /* @__PURE__ */ __name((request, env) => handlePreviewTeamRequest(request, env), "fetch")
};
export {
  preview_team_login_default as default,
  handlePreviewTeamRequest
};
//# sourceMappingURL=preview-team-login.js.map

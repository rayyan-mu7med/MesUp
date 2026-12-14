import { jsonResponse, resolveRuntime, type RuntimeDependencies, type WorkerEnv } from "./env";
import {
  D1TeamLoginStore,
  handleInternalTeamLogin,
  INTERNAL_TEAM_LOGIN_PATH,
} from "./internal-team-login";
import {
  D1TeamSetupStore,
  handleTeamSetupMint,
  handleTeamSetupRedeem,
  previewTeamConfig,
  TEAM_SETUP_MINT_PATH,
  TEAM_SETUP_REDEEM_PATH,
} from "./team-setup";

/**
 * Separate preview-only Worker: mesup-preview-team-login.
 *
 * Rasha's decision (2026-12-14): internal team login lives in its own
 * Worker so the main auth backend (mesup-auth-spike-dev) is never
 * touched by it. This entrypoint serves only:
 * - GET /health
 * - POST /internal/team-login (preview origin, team allowlist)
 * - POST /internal/team-setup (redeem a one-time setup link)
 * - POST /internal/team-setup/mint (operator, admin secret)
 * Everything else is 404, and every route except /health stays 404
 * until the full preview gate is configured (enable flag, preview
 * origin only, team usernames, Supabase URL + service secret + audit
 * secret + D1). It has its own D1 database; the main Telegram-linking
 * database is not bound here at all.
 */
export async function handlePreviewTeamRequest(
  request: Request,
  env: WorkerEnv = {},
  dependencies: RuntimeDependencies = {},
): Promise<Response> {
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

export default {
  fetch: (request: Request, env: WorkerEnv) => handlePreviewTeamRequest(request, env),
} satisfies ExportedHandler<WorkerEnv>;

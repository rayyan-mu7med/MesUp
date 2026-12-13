import { APP_NAME } from "@mesup/shared";

function json(body: Record<string, string>, status: number): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/**
 * Phase 1 deliberately exposes no account, Telegram, or OTP routes.
 * The health response only proves that the narrow Worker builds and runs.
 */
export function handleRequest(request: Request): Response {
  const { pathname } = new URL(request.url);

  if (request.method === "GET" && pathname === "/health") {
    return json({ service: APP_NAME, status: "foundation" }, 200);
  }

  return json({ error: "not_found" }, 404);
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler;

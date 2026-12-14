import { createClient } from "@supabase/supabase-js";

/**
 * The one Supabase client for the tab.
 *
 * Auth, messaging RPCs, and Realtime all share this instance, so a tab
 * holds one session and one Realtime connection instead of one per feature
 * (docs/reliability-and-quotas.md, decision 2). The publishable key is not
 * a secret; row-level security is the boundary, and no service key, bot
 * token, or server secret exists in the web app.
 *
 * Session options are explicit, not inherited defaults:
 * - autoRefreshToken + persistSession: the library refreshes in the
 *   background (30s tick, 90s margin) and syncs sign-in / sign-out /
 *   token-refreshed across tabs over BroadcastChannel. The app layers its
 *   own earlier proactive refresh and transient retry on top
 *   (features/auth/session-keeper.ts); the library ticker stays as the
 *   floor, not the only line of defence.
 * - No custom storageKey: the default key is derived from the project ref,
 *   and changing it would orphan every existing stored session, signing
 *   everyone out on deploy.
 * - No custom `lock`: in supabase-js 2.120 that option is a deprecated
 *   legacy path wrapping every auth operation. The default lockless path
 *   already single-flights refreshes inside a tab, guards commits against
 *   storage changing under it, and relies on the Auth server returning the
 *   rotated token to a second tab that refreshed with the parent token.
 *   The gateway additionally serializes its own proactive refreshes across
 *   tabs with the Web Locks API where available.
 */
export function createMesUpSupabaseClient(supabase: { url: string; anonKey: string }) {
  return createClient(supabase.url, supabase.anonKey, {
    auth: {
      autoRefreshToken: true,
      persistSession: true,
    },
  });
}

export type MesUpSupabaseClient = ReturnType<typeof createMesUpSupabaseClient>;

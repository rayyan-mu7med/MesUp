const E164 = /^\+[1-9]\d{6,14}$/;

/**
 * Normalize a phone number the browser claims to E.164, or return null.
 * The web client is expected to send E.164 already; spaces, dashes, and
 * parentheses are tolerated, but a missing country code is not guessed.
 */
export function normalizeClaimedPhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.trim().replace(/[\s()-]/g, "");
  return E164.test(compact) ? compact : null;
}

/**
 * Normalize a phone number from a trusted provider payload (a Telegram
 * Contact, or Supabase's Hook `user.phone`). Both may send international
 * digits without the leading "+", so a bare digit string is treated as
 * international; anything else must already be E.164. Which exact shape
 * hosted Supabase sends is still to be confirmed in the spike, so both
 * shapes are accepted here and neither is guessed from a national number.
 */
export function normalizeProviderPhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.trim().replace(/[\s()-]/g, "");
  const candidate = /^\d+$/.test(compact) ? `+${compact}` : compact;
  return E164.test(candidate) ? candidate : null;
}

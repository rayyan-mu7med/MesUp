function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 hex. Used for link tokens, which are 256-bit random values. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return hex(new Uint8Array(digest));
}

/**
 * HMAC-SHA256 hex with a domain-separation prefix. Used for rate-limit
 * requester hashes so a database leak does not allow brute-forcing the
 * small IPv4 space the way a plain hash would.
 */
export async function hmacSha256Hex(key: string, domain: string, value: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(`${domain}:${value}`),
  );
  return hex(new Uint8Array(signature));
}

/**
 * A 256-bit random token, base64url without padding: 43 characters from
 * A-Z, a-z, 0-9, "_" and "-", which fits Telegram's /start parameter
 * limit of 64 characters in that alphabet.
 */
export function randomLinkToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Constant-time string comparison; length difference is folded in. */
export function constantTimeEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  let difference = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

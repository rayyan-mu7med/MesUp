const TOLERANCE_SECONDS = 5 * 60;

function base64Bytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  try {
    const binary = atob(value);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function secretBytes(secret: string): Uint8Array | null {
  const trimmed = secret.trim();
  const withoutVersion = trimmed.startsWith("v1,") ? trimmed.slice(3) : trimmed;
  const encoded = withoutVersion.startsWith("whsec_")
    ? withoutVersion.slice("whsec_".length)
    : withoutVersion;
  const bytes = base64Bytes(encoded);
  return bytes && bytes.length >= 16 ? bytes : null;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

/**
 * Verify a Standard Webhooks v1 HMAC-SHA256 signature over
 * `${webhook-id}.${webhook-timestamp}.${raw body}`.
 * Supabase may provide the full v1,whsec_ value, only its base64 portion,
 * or several base64 secrets separated by | during rotation.
 */
export async function verifyStandardWebhook(options: {
  headers: Headers;
  rawBody: string;
  secrets: string;
  nowSeconds: number;
}): Promise<boolean> {
  const id = options.headers.get("webhook-id");
  const timestamp = options.headers.get("webhook-timestamp");
  const signatureHeader = options.headers.get("webhook-signature");
  if (!id || !timestamp || !signatureHeader || !/^\d+$/.test(timestamp)) return false;

  const timestampSeconds = Number(timestamp);
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(options.nowSeconds - timestampSeconds) > TOLERANCE_SECONDS
  ) {
    return false;
  }

  const signatures = signatureHeader
    .split(" ")
    .filter((entry) => entry.startsWith("v1,"))
    .map((entry) => base64Bytes(entry.slice(3)))
    .filter((entry): entry is Uint8Array => entry !== null);
  if (signatures.length === 0) return false;

  const signed = new TextEncoder().encode(`${id}.${timestamp}.${options.rawBody}`);
  for (const secret of options.secrets.split("|")) {
    const keyBytes = secretBytes(secret);
    if (!keyBytes) continue;
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
    if (signatures.some((signature) => equalBytes(signature, expected))) return true;
  }
  return false;
}

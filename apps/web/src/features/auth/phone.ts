/**
 * Phone entry for the account flow. The browser turns a country choice and
 * a national number into E.164, because that is the only shape the Telegram
 * Worker accepts and the shape Supabase Phone OTP expects. This is shape
 * checking only: ownership is proven later by Telegram contact sharing,
 * never by anything typed here.
 */

export interface Country {
  /** Stable select value. */
  id: string;
  /** Arabic display name. */
  name: string;
  /** International calling code without the plus, e.g. "20". */
  code: string;
}

/** A short, honest list for the first beta, plus a manual code escape. */
export const COUNTRIES: readonly Country[] = [
  { id: "eg", name: "مصر", code: "20" },
  { id: "sa", name: "السعودية", code: "966" },
  { id: "ae", name: "الإمارات", code: "971" },
  { id: "kw", name: "الكويت", code: "965" },
  { id: "qa", name: "قطر", code: "974" },
  { id: "bh", name: "البحرين", code: "973" },
  { id: "om", name: "عُمان", code: "968" },
  { id: "jo", name: "الأردن", code: "962" },
  { id: "ps", name: "فلسطين", code: "970" },
  { id: "lb", name: "لبنان", code: "961" },
  { id: "sy", name: "سوريا", code: "963" },
  { id: "iq", name: "العراق", code: "964" },
  { id: "ye", name: "اليمن", code: "967" },
  { id: "sd", name: "السودان", code: "249" },
  { id: "ly", name: "ليبيا", code: "218" },
  { id: "tn", name: "تونس", code: "216" },
  { id: "dz", name: "الجزائر", code: "213" },
  { id: "ma", name: "المغرب", code: "212" },
  { id: "tr", name: "تركيا", code: "90" },
  { id: "de", name: "ألمانيا", code: "49" },
  { id: "gb", name: "بريطانيا", code: "44" },
  { id: "fr", name: "فرنسا", code: "33" },
  { id: "us", name: "أمريكا وكندا", code: "1" },
];

export const DEFAULT_COUNTRY_ID = "eg";
export const OTHER_COUNTRY_ID = "other";

const E164 = /^\+[1-9]\d{6,14}$/;

/** Arabic-Indic and Eastern Arabic-Indic digits become Latin digits. */
export function toLatinDigits(value: string): string {
  return value.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

/**
 * Build an E.164 number, or return null when the shape cannot be one.
 *
 * - A number typed in full international form ("+20..." or "0020...") wins
 *   over the country choice, because the person already said everything.
 * - Otherwise spaces, dashes, dots, and parentheses are ignored, one trunk
 *   zero is dropped ("010..." in Egypt), and the calling code is prefixed.
 * - A manual calling code may be typed with or without its plus.
 *
 * Carrier prefixes are deliberately not policed: they change, Telegram
 * contact proof is the real check, and a strict list would lock real
 * numbers out of a beta.
 */
export function toE164(callingCode: string, nationalNumber: string): string | null {
  const raw = toLatinDigits(nationalNumber)
    .trim()
    .replace(/[\s().-]/g, "");
  if (!raw) return null;

  if (raw.startsWith("+") || raw.startsWith("00")) {
    const international = raw.startsWith("+") ? raw : `+${raw.slice(2)}`;
    return E164.test(international) ? international : null;
  }
  if (!/^\d+$/.test(raw)) return null;

  const code = toLatinDigits(callingCode).trim().replace(/^\+/, "").replace(/^00/, "");
  if (!/^[1-9]\d{0,3}$/.test(code)) return null;

  const national = raw.startsWith("0") ? raw.slice(1) : raw;
  if (national.length < 6 || national.length > 12 || national.startsWith("0")) return null;

  const candidate = `+${code}${national}`;
  return E164.test(candidate) ? candidate : null;
}

/**
 * The number as shown back on later screens: enough for the owner to
 * recognize a typo, without putting the whole number on a screen that may
 * be shared or photographed during testing.
 */
export function maskPhone(phoneE164: string): string {
  if (phoneE164.length <= 7) return phoneE164;
  return `${phoneE164.slice(0, 4)}•••${phoneE164.slice(-3)}`;
}

/** Keep only the six digits of a login code, in Latin form. */
export function cleanOtpCode(value: string): string {
  return toLatinDigits(value).replace(/\D/g, "").slice(0, 6);
}

/**
 * Display formatting while typing, and nothing more: the stored value is
 * still read by toE164, which ignores spaces. Arabic-Indic digits become
 * Latin (one numeral system in the UI). Only the one shape we know well
 * is grouped — an Egyptian local number, 01x xxxx xxxx — because
 * regrouping a number we do not know, or one typed in full international
 * form, would fight the person's own editing.
 */
export function formatPhoneInput(countryId: string, value: string): string {
  const latin = toLatinDigits(value);
  if (countryId !== DEFAULT_COUNTRY_ID) return latin;
  const compact = latin.trim().replace(/[\s().-]/g, "");
  if (!/^0\d{0,10}$/.test(compact)) return latin;
  return [compact.slice(0, 3), compact.slice(3, 7), compact.slice(7, 11)].filter(Boolean).join(" ");
}

/** Exactly the shape match_phone_contacts accepts (Migration B). */
const CONTACT_E164 = /^\+[1-9]\d{7,14}$/;

/**
 * One number from the device contact picker, normalized on the device
 * or refused. A picker number carries no country choice, so only two
 * readings are safe and everything else is ambiguous:
 *
 * - Explicit international: "+..." or "00...", kept as written when it
 *   is a valid E.164 shape. The one correction is an Egyptian trunk
 *   zero after the code ("+20 01x..."), which has exactly one meaning.
 *   Other countries' trunk zeros are NOT touched: in Italy the leading
 *   zero is part of the number, and we cannot know where every calling
 *   code ends.
 * - Egyptian local: 01 plus nine digits, the MesUp home shape.
 *
 * Refused, never guessed: a bare national number of any other shape
 * (including an Egyptian number missing its trunk zero, and "20..."
 * with no plus), extensions, letters, and anything too short or long.
 * Carrier prefixes are not policed, same as sign-in. Nothing here is
 * stored or logged; the caller keeps results in memory for one screen.
 */
export function normalizeContactPhone(value: string): string | null {
  const raw = toLatinDigits(value)
    .trim()
    .replace(/[\s().-]/g, "");
  if (!raw) return null;
  if (raw.startsWith("+") || raw.startsWith("00")) {
    const international = raw.startsWith("+") ? raw : `+${raw.slice(2)}`;
    // +20 01x xxxx xxxx: drop the one trunk zero Egyptians often keep.
    const corrected = /^\+2001\d{9}$/.test(international)
      ? `+20${international.slice(4)}`
      : international;
    return CONTACT_E164.test(corrected) ? corrected : null;
  }
  if (/^01\d{9}$/.test(raw)) return `+20${raw.slice(1)}`;
  return null;
}

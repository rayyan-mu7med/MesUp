import { normalizeContactPhone } from "../features/auth/phone";

/**
 * Phone-contacts search, device half (Mohammed, 2026-12-13; Stage 1
 * matrix). The web cannot silently read an address book: the real route
 * is the Contact Picker API, mainly Android Chrome over HTTPS, where the
 * person picks contacts in a system sheet after a tap. iOS Safari and
 * desktop browsers generally do not support it, and the screen must say
 * so plainly instead of showing a button that does nothing. Full
 * contacts with an OS permission belong to the later Flutter apps.
 *
 * Privacy shape, kept in code: only the picked batch is ever sent, once,
 * to match_phone_contacts; names and numbers are never persisted (no
 * localStorage, no table) and never logged. Results live in memory for
 * the screen only. An unmatched contact says nothing about why — no
 * account, opted out, and blocked are indistinguishable on purpose.
 */

/** One batch, exactly Migration B's bound. */
export const CONTACT_BATCH_MAX = 50;

export interface PickedContact {
  name: string;
  /** As the picker returned them; normalized (or refused) below. */
  telephones: string[];
}

export type ContactPickResult =
  | { status: "picked"; contacts: PickedContact[] }
  | { status: "cancelled" }
  | { status: "unsupported" }
  | { status: "failed" };

/** A distinct, readable number and the caller's own name for it. */
export interface ContactBatchEntry {
  contactName: string;
  phoneE164: string;
}

export interface PreparedContactBatch {
  /** At most CONTACT_BATCH_MAX, distinct, first name wins. Send as-is:
   *  the server answers by 1-based position in this array. */
  entries: ContactBatchEntry[];
  /** Picked names whose numbers could not be read safely. Names only. */
  unreadableNames: string[];
  /** Distinct readable numbers before the cap, so the screen can say
   *  honestly that only the first 50 were checked. */
  distinctReadable: number;
  truncated: boolean;
}

/** The server's answer shape (chat-gateway ContactMatch satisfies it). */
export interface ContactMatchLike {
  /** 1-based position in the batch as sent. */
  matchedIndex: number;
  userId: string;
  username: string;
  displayName: string;
}

export interface MatchedContact {
  contactName: string;
  userId: string;
  username: string;
  displayName: string;
}

interface ContactsManagerLike {
  select(
    properties: string[],
    options: { multiple: boolean },
  ): Promise<Array<{ name?: string[]; tel?: string[] }>>;
}

export interface ContactPickerHost {
  contacts?: ContactsManagerLike | undefined;
  ContactsManager?: unknown;
}

function defaultHost(): ContactPickerHost {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  return {
    contacts: (nav as { contacts?: ContactsManagerLike } | undefined)?.contacts,
    ContactsManager: (globalThis as { ContactsManager?: unknown }).ContactsManager,
  };
}

/** Both halves of the API, as the spec's own feature test requires. */
export function contactPickerSupported(host: ContactPickerHost = defaultHost()): boolean {
  return typeof host.contacts?.select === "function" && typeof host.ContactsManager === "function";
}

/**
 * Open the system picker. Must be called from a user gesture. Name and
 * telephone only; cancel and an empty selection are calm states, and a
 * picker failure never carries provider text to the screen.
 */
export async function pickPhoneContacts(
  host: ContactPickerHost = defaultHost(),
): Promise<ContactPickResult> {
  if (!contactPickerSupported(host) || !host.contacts) return { status: "unsupported" };
  let selected: Array<{ name?: string[]; tel?: string[] }>;
  try {
    selected = await host.contacts.select(["name", "tel"], { multiple: true });
  } catch (caught) {
    if (caught instanceof Error && caught.name === "AbortError") return { status: "cancelled" };
    return { status: "failed" };
  }
  return {
    status: "picked",
    contacts: selected.map((contact) => ({
      name: (contact.name?.find((value) => value.trim()) ?? "").trim(),
      telephones: (contact.tel ?? []).filter((value) => typeof value === "string"),
    })),
  };
}

/**
 * Normalize a picked selection into one sendable batch. A contact with
 * several numbers contributes each distinct one; a contact with no
 * readable number is listed by name as unreadable. Over the cap, the
 * first 50 distinct numbers are the batch and `truncated` says so —
 * the screen labels it and the person can pick fewer next time; nothing
 * is silently sent in extra batches against the daily limit.
 */
export function prepareContactBatch(picked: PickedContact[]): PreparedContactBatch {
  const byNumber = new Map<string, ContactBatchEntry>();
  const unreadableNames: string[] = [];
  for (const contact of picked) {
    let readable = false;
    for (const telephone of contact.telephones) {
      const phoneE164 = normalizeContactPhone(telephone);
      if (!phoneE164) continue;
      readable = true;
      if (!byNumber.has(phoneE164))
        byNumber.set(phoneE164, { contactName: contact.name, phoneE164 });
    }
    if (!readable && contact.name) unreadableNames.push(contact.name);
  }
  const all = [...byNumber.values()];
  return {
    entries: all.slice(0, CONTACT_BATCH_MAX),
    unreadableNames,
    distinctReadable: all.length,
    truncated: all.length > CONTACT_BATCH_MAX,
  };
}

/**
 * Join the server's positions back to the caller's own names. Matched
 * rows carry no number; unmatched are names only, with no claim about
 * why. A position outside the batch, or a repeat, is dropped rather
 * than rendered.
 */
export function splitContactMatches(
  entries: ContactBatchEntry[],
  matches: ContactMatchLike[],
): { matched: MatchedContact[]; unmatchedNames: string[] } {
  const matched: MatchedContact[] = [];
  const seen = new Set<number>();
  for (const match of matches) {
    const entry = entries[match.matchedIndex - 1];
    if (!entry || seen.has(match.matchedIndex)) continue;
    seen.add(match.matchedIndex);
    matched.push({
      contactName: entry.contactName,
      userId: match.userId,
      username: match.username,
      displayName: match.displayName,
    });
  }
  return {
    matched,
    unmatchedNames: entries
      .filter((_, index) => !seen.has(index + 1))
      .map((entry) => entry.contactName)
      .filter(Boolean),
  };
}

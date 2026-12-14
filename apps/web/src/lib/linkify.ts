/**
 * Clickable links in message text, safely (Salma's item, Stage 1
 * matrix screen 7). http and https only — "www." without a scheme is a
 * Rasha decision not yet taken, so it stays plain text, and so does
 * every other scheme (javascript:, data:, file:, mailto:). The parser
 * returns plain segments; the component renders React text and anchors,
 * never raw HTML, so a message can never inject markup.
 *
 * A candidate must parse as a URL with a real host and no embedded
 * credentials (http://user:pass@host is a phishing shape, not a link
 * worth offering). Trailing sentence punctuation — Latin and Arabic —
 * is given back to the text, while a balanced closing parenthesis that
 * belongs to the URL (a Wikipedia path) stays in it.
 */

export type TextSegment =
  { kind: "text"; text: string } | { kind: "link"; text: string; href: string };

const CANDIDATE = /https?:\/\/[^\s<>"'`]+/gi;
/** Punctuation that ends a sentence, never a URL we should keep. */
const TRAILING = /[.,!?;:،؛؟…·»«›‹”’]+$/u;
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function trimCandidate(candidate: string): string {
  let value = candidate;
  for (;;) {
    const withoutPunctuation = value.replace(TRAILING, "");
    if (withoutPunctuation !== value) {
      value = withoutPunctuation;
      continue;
    }
    const last = value.at(-1) ?? "";
    const opener = CLOSERS[last];
    if (!opener) return value;
    const opens = value.split(opener).length - 1;
    const closes = value.split(last).length - 1;
    if (closes <= opens) return value;
    value = value.slice(0, -1);
  }
}

function safeHref(candidate: string): string | null {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password) return null;
  // A bare word host ("https://foo") is a typo, not an address; the one
  // dotless host worth linking is localhost, for the team's own tests.
  if (!url.hostname.includes(".") && url.hostname !== "localhost") return null;
  return url.href;
}

/** Split text into plain and link segments, losing no character. */
export function linkifyText(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(CANDIDATE)) {
    const start = match.index;
    const shown = trimCandidate(match[0]);
    const href = shown ? safeHref(shown) : null;
    if (!href) continue;
    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) });
    segments.push({ kind: "link", text: shown, href });
    cursor = start + shown.length;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments.length > 0 ? segments : [{ kind: "text", text }];
}

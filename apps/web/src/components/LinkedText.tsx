import { linkifyText } from "../lib/linkify";

/**
 * A message body with safe http/https links (see lib/linkify). Text is
 * React text, never HTML. Links open in a new tab with noopener, are
 * bidi-isolated inside Arabic, and stop their click from also triggering
 * the bubble's own handlers. Do NOT use inside a button (quotes, search
 * rows): an anchor inside a button is invalid — those surfaces keep
 * plain text, per the Stage 1 matrix.
 */
export function LinkedText({ text }: { text: string }) {
  return (
    <>
      {linkifyText(text).map((segment, index) =>
        segment.kind === "link" ? (
          <a
            // Segments are positional slices of one immutable string.
            // biome-ignore lint/suspicious/noArrayIndexKey: positional slices
            key={index}
            className="msg-link"
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => event.stopPropagation()}
          >
            {segment.text}
          </a>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: positional slices
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

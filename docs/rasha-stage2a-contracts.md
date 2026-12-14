# Rasha full design — Stage 2A contracts for Stage 2B (2026-12-13)

Local only. Nothing published, deployed, or applied remotely; Migrations
A/B still unapplied, signups still off, blockers exactly as the Stage 1
matrix. Stage 2A shipped the design system, the auth screens, and the
shared real logic; chat/search/settings screens are Stage 2B.

## Design system (`apps/web/src/styles/design-system.css`, `auth.css`)

- Tokens live only in design-system.css: `--ds-*` for new code, legacy
  `--bg`/`--chat-*` remapped so existing chat CSS already carries the
  identity. Rasha's colours both modes, radii (field 18, card 22,
  bubble 20/6 tail, FAB 20, pill), spacing, `--ds-target: 44px`,
  160-200ms motion, reduced-motion off switches.
- Alexandria app-wide (matrix recommendation), 500 bundled too; IBM
  Plex only as fallback. Latin digits in UI chrome.
- Contrast measured and locked by `design-system.test.ts`. Adjusted
  where the file failed 4.5:1: light muted #5b6b86 (not #64748f),
  dark primary fills #2563eb with text #7db8f5 (#3b82f6 decorative),
  primary text deep in light, `*-text` versions of green/amber/gold/
  cyan. Sender colours pass on the new bubbles, unchanged.
- Primitives ready: `.ds-card`, `.ds-field`, `.ds-chip(--on)`,
  `.ds-icon-btn`, `.ds-note(--warning/--success/--danger)`, `.ds-mark`,
  `.button--soft`, `.u-break`, `.u-sr-only`, `.msg-link`.
- 2B still owns: enlarging existing chat controls under 44px (list
  menu, chips, composer/reaction buttons), bubble radii/tails in
  global.css, wallpaper colours, and every screen layout. Long words
  already break on bubbles, lightbox caption, result bodies, group
  description, upload labels and notes; one-line quotes stay ellipsis.

## Shared logic

- `components/LinkedText` + `lib/linkify`: http/https only, no raw
  HTML, javascript:/data:/www/credentials refused, Arabic and Latin
  trailing punctuation returned, balanced parens kept, bidi-isolated,
  new tab noopener. Never inside a button (quotes, search rows).
  Highlighting a query and linking the same body is not combined yet.
- `lib/contacts` + `normalizeContactPhone` (features/auth/phone.ts):
  `contactPickerSupported()`, `pickPhoneContacts()` (picked/cancelled/
  unsupported/failed), `prepareContactBatch()` (distinct, cap 50,
  `truncated` + `distinctReadable` to label, unreadable by name),
  `splitContactMatches()` (matched named, unmatched names only).
  Egyptian 01x/+20/0020/trunk-kept and explicit international only;
  ambiguous refused. Nothing persisted or logged. 2B copy must say
  when only the first 50 were checked, and explain unsupported
  browsers with no dead button.

## Gateway (`chat-gateway.ts`, Realtime functions byte-identical)

Absence cached per session only on schema-absent answers (PGRST204
added to that class); network/rate errors throw fixed Arabic copy and
cache nothing. First `listConversationsPage()` is the A probe;
contacts absence is learned on first use. `ownProfile` never selects
`discoverable_by_phone`.

- `searchPeople(q)` -> `{mode:"v2"|"legacy-username", profiles}`.
  Query as typed; legacy mode means say Arabic search is not ready.
- `checkUsernameAvailable(name)` -> status or null (no A, no hint).
  Debounce ~400ms, pattern-valid only, drop stale answers.
- `listConversationsPage(cursor?)` -> `{rows, pinSupported,
  groupsSupported, nextCursor}`. Rows are server order, mixed
  direct/group: do NOT re-sort by activity or pinning breaks. Cursor
  is opaque; null nextCursor means no next page. Pin UI only when
  `pinSupported`. Filters/unread counts over loaded pages stay
  labelled as loaded, per the matrix.
- `setConversationPinned(id, pinned)` -> `{supported:true,pinnedAt}` |
  `{supported:false}`. Summaries gained `pinnedAt` (parsers always set
  it; null unpinned or pre-A).
- `searchMyConversations(q)` -> rows | null (no A: no tab claim).
- `searchMessagesWithContext(q, conv?)` / `listStarredWithContext()`
  -> `{context, results}`; `context:false` is the old RPC with null
  names (loaded-list naming only). Starred bound 30, no pagination.
- `listBlockedProfiles()` / `listSharedGroups(id)` -> rows | null.
- `matchPhoneContacts(phones)` -> position matches | null (no B, or
  no A). Validates 1-50 E.164 before anything leaves the device.
- `getDiscoverableByPhone(userId)` / `setDiscoverableByPhone(...)`
  -> boolean | null; null renders no toggle. Default and apply
  decisions stay with Mohammed/Rasha in the apply doc.

Rate limits are server-side (search 60/10min per surface, username
30/h, contacts 200 numbers/day): one debounced request per active
tab, stale answers dropped, calm copy already in `CHAT_MESSAGES`.

## Auth done in 2A

Phone field card with real Egyptian grouping and the two titled path
cards, no terms links; six OTP boxes (paste/autofill/backspace/arrows,
masked number, m:ss on the same real 60s UI cooldown, conditional
copy, no exact expiry); link steps, session and error states restyled.
Splash/welcome untouched, white bubble splash-only, welcome once per
device. Profile setup screen itself is 2B (username check ready above;
no photo button, invite decision still open).

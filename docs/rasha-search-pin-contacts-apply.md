# Applying Rasha search/pin + contacts matching (local preparation)

Prepared 2026-12-13, Stage 1. Two local migrations, **neither applied
remotely and nothing published**:

- A: `supabase/migrations/20261213211000_rasha_search_pin.sql` —
  Arabic/partial people search, username availability, per-user chat
  pin with `list_conversations_v3`, unified-search and starred
  context RPCs, blocked profiles, shared groups, one internal
  rate-limit table.
- B: `supabase/migrations/20261213211100_contacts_matching.sql` —
  opt-in `discoverable_by_phone` (default false in the file) and
  `match_phone_contacts` for one explicitly picked batch. Depends on
  A's rate limiter. Separable: A can land without B.

Local proof, and its limits: the full sequence in
`supabase/tests/rasha_search_pin_contacts_test.sql` ran on local
Postgres (PGlite 17.5) — harnesses, phase 3, message tools, direct
media and its test, small groups and its test, then A, B, the new
test, and the phase-3 and message-tools regressions — and passed,
ending at 14 public tables all with RLS, 15 public policies, and the
Realtime publication still `messages` + `user_inbox` only. That proves
SQL/RLS/RPC behaviour against a simulated auth schema. It does **not**
prove hosted auth-schema access, Realtime delivery, directory scale,
or anything about the current hosted data. No live account or row
count is recorded in this document; counts are taken at apply time
and compared before/after, never assumed.

## Decisions required before apply

1. **Display-name discoverability (A).** Fragment people search means
   any signed-in profile can find a person by part of their display
   name. Blocked people stay hidden both ways and no contact field is
   returned, but this is wider than username-prefix search and needs
   Rasha's explicit review.
2. **Contacts default (B).** The file defaults
   `discoverable_by_phone` to false: nobody is findable from contacts
   until they turn it on. Mohammed/Rasha must explicitly decide the
   default before B is applied. Changing the default later does not
   rewrite existing rows, and existing people must never be flipped
   silently.
3. **Provider logs (B).** The app stores and logs no number, and the
   rate table keeps only a count, but request/statement logging is the
   provider's setting. Check the hosted log configuration before any
   real number is sent; if statements or request bodies are logged in
   full, stop and decide first.
4. The Realtime live-fix and its non-member test are coordinated
   separately in the group. These migrations touch no Realtime,
   policy, or existing RPC, and applying them is not a substitute for
   that review.

## Binding limits

- The dev project only; if the dashboard shows anything else, stop.
- Do not open signups, touch auth settings, hooks, secrets, keys, or
  buckets, and do not copy or display any secret.
- Do not run any harness, test file, rollback, or teardown remotely.
- No query returns personal data: no numbers, emails, user ids, names,
  or message text. Structure and counts only.
- Any error or unexpected result: stop, report the error text, do not
  rerun, hand-fix, or delete anything.

## 1. Prechecks (read only)

```sql
select
  to_regprocedure('auth.uid()') is not null as auth_uid_fn,
  (select count(*) from pg_tables where schemaname = 'public') as tables,
  (select count(*) from pg_tables
   where schemaname = 'public' and rowsecurity) as rls_tables,
  (select count(*) from pg_policies where schemaname = 'public') as policies,
  (select count(*) from pg_publication_tables
   where pubname = 'supabase_realtime') as publication_tables,
  to_regclass('public.groups') is not null as groups_present,
  to_regclass('public.rpc_rate_events') as rate_table_should_be_null,
  to_regprocedure('public.search_profiles_v2(text)') as a_should_be_null,
  to_regprocedure('public.match_phone_contacts(text[])') as b_should_be_null,
  exists (select 1 from information_schema.columns
          where table_schema = 'public'
            and table_name = 'conversation_participants'
            and column_name = 'pinned_at') as pinned_should_be_false,
  exists (select 1 from information_schema.columns
          where table_schema = 'public' and table_name = 'profiles'
            and column_name = 'discoverable_by_phone')
    as discoverable_should_be_false;
```

Expected if the small-groups migration is the last one applied: auth
function present, 13 tables all RLS, 15 policies, 2 publication
tables, groups present, everything new absent. Anything else: stop —
these files assume that shape and must not be layered on a guess.

Counts to compare after (record the numbers the query returns at apply
time; they are not predicted here):

```sql
select
  (select count(*) from public.profiles) as profiles,
  (select count(*) from public.conversations) as conversations,
  (select count(*) from public.conversation_participants) as participants,
  (select count(*) from public.messages) as messages,
  (select count(*) from public.user_blocks) as blocks;
```

For B only, hosted auth access by the role that will run the migration
(the security-definer owner), without reading a single row:

```sql
select
  current_user,
  has_schema_privilege(current_user, 'auth', 'usage') as auth_usage,
  has_table_privilege(current_user, 'auth.users', 'select') as users_select,
  (select count(*) from information_schema.columns
   where table_schema = 'auth' and table_name = 'users'
     and column_name in ('id', 'phone', 'phone_confirmed_at', 'deleted_at'))
    as auth_columns;
```

B needs usage, select, and 4 columns. If any is missing, B is blocked
exactly there: do not grant anything on the auth schema by hand, do
not copy numbers into a product table, and do not ship fake matches.
The fallback design to review instead is a server-side service using
the auth admin API behind the same batch, rate, opt-in, and
position-only contract — a separate slice with its own secret handling
and Worker-budget review, because normal messaging must stay at zero
Worker requests and contacts would become the one bounded exception.

Also confirm in the dashboard, without changing anything: signups are
still off, and the log settings from decision 3.

## 2. Apply order

1. A, whole file, once. Postcheck A.
2. B, whole file, once, only if its decisions and prechecks passed.
   Postcheck B.
3. Only then the Stage 2 UI, which feature-detects anyway (below).

Existing RPC signatures are unchanged, so the current UI keeps working
between every step. No row is rewritten: `pinned_at` starts null,
`discoverable_by_phone` starts at the decided default, and the rate
table starts empty.

## 3. Postchecks (structure and counts only)

```sql
select
  (select count(*) from pg_tables where schemaname = 'public') as tables,
  (select count(*) from pg_tables
   where schemaname = 'public' and rowsecurity) as rls_tables,
  (select count(*) from pg_policies where schemaname = 'public') as policies,
  (select count(*) from pg_publication_tables
   where pubname = 'supabase_realtime') as publication_tables,
  exists (select 1 from information_schema.role_table_grants
          where grantee = 'anon' and table_schema = 'public')
    as anon_grants_should_be_false,
  exists (select 1 from information_schema.role_table_grants
          where grantee in ('anon', 'authenticated')
            and table_schema = 'public'
            and table_name = 'rpc_rate_events')
    as rate_grants_should_be_false,
  has_function_privilege('anon', 'public.search_profiles_v2(text)',
                         'execute') as anon_search_should_be_false,
  (select count(*) from public.conversation_participants
   where pinned_at is not null) as pins_should_be_zero;
```

After A: 14 tables all RLS, 15 policies, 2 publication tables, no anon
or rate-table grants, zero pins, and the section-1 counts unchanged.
After B additionally: the column exists, the count of opted-in
profiles matches the decided default (zero if false), anon cannot
execute `match_phone_contacts`, and the counts are still unchanged.

## 4. Feature detection contract for the UI

Following the existing groups/media pattern: cache absence per session
only on a schema-absent answer, never on network or rate errors.

- No A: `list_conversations_v2`, no pin UI, old username search with
  honest copy, old message/starred RPCs, no availability hint, no
  blocked/shared sections.
- A without B: all of A; no contacts entry or toggle, and the gateway
  must not select `discoverable_by_phone`.
- Probe v3 on the first list call with v2 fallback. Learn contacts
  absence on first use, not with a startup call that spends rate limit.

Exact RPC arguments, returns, errors, and limits are in the Stage 1
matrix and in the migration headers; the migrations are the contract.

## 5. Scale gate: substring search and pg_trgm

People and conversation fragment search normalize and scan profiles /
own chats per call, bounded by rate limits and a 20-row answer. That
is a dev-scale fact, not a scale claim. Before any public launch or a
directory large enough to measure:

1. Verify on the hosted project, read only, whether `pg_trgm` is
   available and which schema extensions live in
   (`pg_available_extensions`, `pg_extension`). Availability and
   schema are provider facts; this preparation does not assert them,
   and the migrations deliberately create no extension.
2. If available, a separate reviewed migration creates the extension
   in the provider's extensions schema and GIN trigram indexes on
   `private.normalize_search_text(display_name)` and the username
   expression, with the operator class schema-qualified.
3. The RPC predicate must change with it: `position(... ) > 0` cannot
   use a trigram index. Use `like '%' || escaped || '%'` with `%`,
   `_`, and the escape character itself escaped, and re-run the SQL
   tests plus `explain` on realistic local data. Two-character queries
   gain little from trigrams; decide then whether the minimum rises.
4. Message-body search stays exact substring over own chats until its
   own decision; indexing bodies is a size and privacy review, not a
   drive-by.

## 6. Live tests for Salma (after apply + UI, before any readiness claim)

- People: fragment from the middle of an Arabic display name, fragment
  of a username, hamza and teh-marbuta variants, tatweel, a blocked
  person absent both ways, member picker in Arabic, calm rate-limit
  copy if reached.
- Username: available, taken, invalid, and a race still refused on
  save. (Needs a profile-less test session the team controls; signups
  stay off.)
- Pin: pin the oldest chat and see it first after reload, unpin, pin a
  group and a direct chat, load-more across the pinned boundary with
  no repeat or gap, another account's list unchanged.
- Unified search: each tab, group and direct message context, jump to
  a loaded message, honest toast for an old one, recent searches
  cleared on sign-out.
- Starred: sender and chat named even for a chat outside the first
  list page, unstar from the card.
- Contacts, only if B landed and on a supported Android Chrome:
  opt-in off means absent, on means matched by picker name, blocked
  and self absent, unmatched indistinguishable, cancel and empty
  selection calm, unsupported browser shows the explanation and no
  dead button, nothing in local storage afterwards. Use only numbers
  the team owns and consents to test with.
- Regression: direct and group send/read, media, mute/archive/block,
  and the Realtime checks coordinated separately in the group.

## Rollback (a separate decision, not a step here)

There is no ready-to-run rollback file, deliberately. Reverting means
dropping the new RPCs, the rate table, `pinned_at`, and
`discoverable_by_phone`, which destroys pins and privacy choices
people made; the UI fallback must be in place first so no client calls
a missing RPC. Existing tables, policies, and RPCs were not changed,
so a reviewed rollback touches only what A and B added. It needs its
own explicit decision and its own local test.

-- MesUp: Rasha full-design backend, stage 1A (search + chat pin).
--
-- LOCAL ONLY, prepared 2026-12-13. NOT applied remotely, NOT published.
-- Apply only after Rasha's review, following docs/rasha-search-pin-contacts-apply.md
-- (prechecks first; stop on any unexpected result). Local Postgres tests
-- prove SQL/RLS/RPC behaviour only, never live Supabase/Realtime delivery.
--
-- What this adds, all additive and versioned (no existing RPC signature,
-- policy, grant, table row, or Realtime publication entry is changed):
--   * private.normalize_search_text: Arabic-aware search folding
--     (hamza forms, teh marbuta/heh, alef maksura/yeh, tatweel,
--     diacritics, Arabic-Indic digits, case, whitespace).
--   * public.search_profiles_v2: partial (anywhere) people search over
--     display name + username, blocked hidden both ways, limit 20,
--     server rate limit. The old prefix-only search_profiles stays for
--     the old UI. NOTE THE PRIVACY WIDENING: a display name becomes
--     discoverable by a fragment of it to any signed-in profile. That
--     is the requested search, and the apply doc makes it an explicit
--     review point; no phone or contact field is ever returned.
--   * public.check_username_available: exact-name check for profile
--     setup, rate limited. Enumeration honesty: an exact check
--     necessarily reveals whether that one name exists (the insert
--     conflict and prefix search already did); the rate limit and the
--     single-name shape bound it, they do not make it private.
--   * public.search_my_conversations / search_messages_v2 /
--     list_starred_messages_v2: the unified-search and starred tabs
--     with real context (kind, other person or group title, sender
--     name), active membership only. Message matching keeps the
--     existing exact case-insensitive substring rule on purpose:
--     folding Arabic inside every message body is a wider, heavier
--     decision (see the matrix), not smuggled in here.
--   * conversation_participants.pinned_at + set_conversation_pinned +
--     list_conversations_v3: a per-user chat pin (direct and group),
--     pinned first, with a cursor that carries the pinned flag so
--     pagination cannot skip or repeat rows at the boundary.
--     list_conversations_v2 is untouched for the old UI.
--   * public.list_blocked_profiles / list_shared_groups: small own-row
--     reads the design's privacy and profile screens need.
--
-- Reliability rules kept: browser -> Supabase RPC directly (zero Worker),
-- no polling, no new Realtime, every list bounded, cursor pagination,
-- server rate limits below. Substring people search is a sequential
-- scan of profiles today; that is fine at dev scale and is NOT a scale
-- claim. The apply doc carries the pg_trgm index plan and the gate
-- (extension availability/schema must be verified on the hosted
-- project first; this migration deliberately does not create an
-- extension). Rate-limit rows store a user, an action, a count and a
-- time only -- never a query, a name, or a number.
--
-- Errors: 42501 'auth_required' / 'conversation_unavailable',
-- 22023 'invalid_request', 54000 'rate_limited'. Short or invalid
-- searches return no rows, like the existing search RPCs.

-- ------------------------------------------------------------ rate limits
-- Internal only: RLS on, no policies, no client grants, like
-- group_action_events. user_id references auth.users (not profiles)
-- because username checking happens before a profile exists.
create table public.rpc_rate_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  action text not null check (action in
    ('people_search', 'username_check', 'conversation_search',
     'message_search', 'contacts_match')),
  units integer not null check (units between 1 and 50),
  created_at timestamptz not null default now()
);

create index rpc_rate_events_user_action_idx
  on public.rpc_rate_events (user_id, action, created_at desc);

comment on table public.rpc_rate_events is
  'Internal RPC rate-limit counters. No queries, names, or numbers. No client grants.';

alter table public.rpc_rate_events enable row level security;
revoke all on table public.rpc_rate_events from public, anon, authenticated;

-- One advisory lock per (user, action) serializes the count-then-insert,
-- so parallel calls cannot race past the limit. A refused call inserts
-- nothing, so the window slides. Old own rows are pruned opportunistically;
-- every window used here is at most a day, so two days is a safe horizon.
create or replace function private.consume_rpc_rate(
  p_user_id uuid,
  p_action text,
  p_units integer,
  p_limit integer,
  p_window interval
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_used bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':' || p_action, 0));
  delete from public.rpc_rate_events as e
   where e.user_id = p_user_id and e.action = p_action
     and e.created_at < now() - interval '2 days';
  select coalesce(sum(e.units), 0) into v_used
  from public.rpc_rate_events as e
  where e.user_id = p_user_id and e.action = p_action
    and e.created_at > now() - p_window;
  if v_used + p_units > p_limit then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;
  insert into public.rpc_rate_events (user_id, action, units)
  values (p_user_id, p_action, p_units);
end
$$;

revoke all on function private.consume_rpc_rate(uuid, text, integer, integer, interval)
  from public, anon, authenticated;

-- ------------------------------------------------------------- normalizing
-- Search folding only; stored names are never rewritten.
--   alef madda/hamza above/hamza below/wasla -> alef, waw hamza -> waw,
--   yeh hamza -> yeh, alef maksura -> yeh, teh marbuta -> heh,
--   Farsi yeh/keheh -> yeh/kaf, Arabic-Indic + Extended digits -> Latin,
--   standalone hamza, tatweel (U+0640), harakat (U+064B-U+065F),
--   superscript alef (U+0670) and Quranic marks (U+06D6-U+06DC,
--   U+06DF-U+06E4, U+06E7-U+06E8, U+06EA-U+06ED) removed, then
--   whitespace collapsed. Deliberately NOT folded: the definite article,
--   doubled letters, or Latin accents -- wider folding returns strangers.
create or replace function private.normalize_search_text(p_text text)
returns text
language plpgsql
immutable
strict
set search_path = ''
as $$
declare
  v text := lower(btrim(p_text));
begin
  v := translate(v, 'آأإٱؤئىةیک', 'ااااوييهيك');
  v := translate(v, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789');
  v := regexp_replace(v,
    '[' || chr(1569) || chr(1600)
        || chr(1611) || '-' || chr(1631)
        || chr(1648)
        || chr(1750) || '-' || chr(1756)
        || chr(1759) || '-' || chr(1764)
        || chr(1767) || '-' || chr(1768)
        || chr(1770) || '-' || chr(1773) || ']',
    '', 'g');
  return btrim(regexp_replace(v, '[[:space:]]+', ' ', 'g'));
end
$$;

revoke all on function private.normalize_search_text(text)
  from public, anon, authenticated;

-- ------------------------------------------------------------ people search
-- A profile is required to search people (the old RPC let any session
-- ask; the UI only searches signed in with a profile, and the narrower
-- rule is the safer default for fragment search). 60 searches per
-- 10 minutes: typing with a 300 ms debounce stays comfortable, bulk
-- harvesting of the directory does not.
create or replace function public.search_profiles_v2(p_query text)
returns table (user_id uuid, username text, display_name text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_raw text := btrim(coalesce(p_query, ''));
  v_query text;
begin
  if starts_with(v_raw, '@') then
    v_raw := btrim(substr(v_raw, 2));
  end if;
  v_query := private.normalize_search_text(v_raw);
  if v_me is null or char_length(v_query) not between 2 and 60
     or not exists (select 1 from public.profiles as mine
                   where mine.user_id = v_me) then
    return;
  end if;
  perform private.consume_rpc_rate(v_me, 'people_search', 1, 60,
                                   interval '10 minutes');
  return query
    with candidates as (
      select p.user_id, p.username, p.display_name,
             private.normalize_search_text(p.username) as n_username,
             private.normalize_search_text(p.display_name) as n_name
      from public.profiles as p
      where p.user_id <> v_me
        and not exists (
          select 1 from public.user_blocks as b
          where (b.blocker_id = v_me and b.blocked_id = p.user_id)
             or (b.blocker_id = p.user_id and b.blocked_id = v_me)
        )
    )
    select c.user_id, c.username, c.display_name
    from candidates as c
    where position(v_query in c.n_username) > 0
       or position(v_query in c.n_name) > 0
    order by
      case
        when c.n_username = v_query then 0
        when c.n_name = v_query then 1
        when starts_with(c.n_username, v_query) then 2
        when starts_with(c.n_name, v_query) then 3
        when position(v_query in c.n_username) > 0 then 4
        else 5
      end,
      c.display_name, c.username
    limit 20;
end
$$;

-- ------------------------------------------------------- username checking
-- 'available' | 'taken' | 'own' | 'invalid'. 30 checks per hour is far
-- more than choosing a name needs and far less than a dictionary sweep.
-- Availability is existence only: there is no reserved-name list in the
-- schema today, and inventing one here would be a product decision.
-- The unique constraint on insert stays the real arbiter of a race.
create or replace function public.check_username_available(p_username text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_username text := lower(btrim(coalesce(p_username, '')));
  v_owner uuid;
begin
  if v_me is null then
    raise exception using errcode = '42501', message = 'auth_required';
  end if;
  if v_username !~ '^[a-z0-9_]{3,24}$' then
    return 'invalid';
  end if;
  perform private.consume_rpc_rate(v_me, 'username_check', 1, 30,
                                   interval '1 hour');
  select p.user_id into v_owner
  from public.profiles as p where p.username = v_username;
  if v_owner is null then
    return 'available';
  elsif v_owner = v_me then
    return 'own';
  end if;
  return 'taken';
end
$$;

-- ---------------------------------------------------------------- chat pin
-- The caller's own participant state, like muted/archived, but written
-- only through the RPC below (no new table update grant). Null = not
-- pinned. No cap on how many chats a person pins: the rows are their
-- own, the list is one bounded page either way, and an arbitrary cap
-- would be a product rule nobody asked for.
alter table public.conversation_participants
  add column pinned_at timestamptz;

create index conversation_participants_user_pinned_idx
  on public.conversation_participants (user_id)
  where pinned_at is not null and left_at is null;

-- Returns the resulting pinned_at (null after unpinning). Idempotent:
-- pinning an already pinned chat keeps the original time. A chat the
-- caller is not an active participant of is one generic refusal.
create or replace function public.set_conversation_pinned(
  p_conversation_id uuid,
  p_pinned boolean
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_pinned_at timestamptz;
  v_found boolean;
begin
  if p_pinned is null or p_conversation_id is null then
    raise exception using errcode = '22023', message = 'invalid_request';
  end if;
  if v_me is null then
    raise exception using errcode = '42501', message = 'conversation_unavailable';
  end if;
  update public.conversation_participants as p
     set pinned_at = case when p_pinned
                          then coalesce(p.pinned_at, now()) end
   where p.conversation_id = p_conversation_id
     and p.user_id = v_me and p.left_at is null
  returning p.pinned_at into v_pinned_at;
  v_found := found;
  if not v_found then
    raise exception using errcode = '42501', message = 'conversation_unavailable';
  end if;
  return v_pinned_at;
end
$$;

-- list_conversations_v2 plus pinned_at, pinned first (activity order
-- inside each half). The cursor is the whole ordering key --
-- (pinned, last_activity_at, id), all descending -- so a page that ends
-- inside the pinned half resumes exactly, never skipping an unpinned
-- chat with newer activity. All three cursor parts, or none.
create or replace function public.list_conversations_v3(
  p_cursor_pinned boolean default null,
  p_cursor_activity timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 30
)
returns table (
  conversation_id uuid,
  kind text,
  other_user_id uuid,
  other_username text,
  other_display_name text,
  group_title text,
  group_description text,
  group_member_count integer,
  my_role text,
  muted boolean,
  archived boolean,
  pinned_at timestamptz,
  unread_count bigint,
  last_message_id uuid,
  last_message_sender_id uuid,
  last_message_sender_display_name text,
  last_message_body text,
  last_activity_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 30);
  v_cursor_parts integer :=
    (p_cursor_pinned is not null)::integer
    + (p_cursor_activity is not null)::integer
    + (p_cursor_id is not null)::integer;
begin
  if v_me is null or v_cursor_parts not in (0, 3) then
    return;
  end if;
  return query
    select c.id, c.kind,
           other.user_id, other.username, other.display_name,
           g.title, g.description,
           case when c.kind = 'group' then
             (select count(*)::integer
              from public.conversation_participants as p
              where p.conversation_id = c.id and p.left_at is null)
           end,
           case when c.kind = 'group' then mine.role end,
           mine.muted, mine.archived, mine.pinned_at,
           private.unread_count(c.id, v_me, mine.last_read_message_id),
           last_message.id, last_message.sender_id,
           last_sender.display_name,
           private.message_display_body(last_message.kind, last_message.body,
             last_attachment.original_name, last_message.deleted_at),
           c.last_activity_at
    from public.conversation_participants as mine
    join public.conversations as c on c.id = mine.conversation_id
    left join public.groups as g on g.conversation_id = c.id
    left join public.profiles as other
      on c.kind = 'direct'
     and other.user_id = case when c.direct_user_low = v_me
                              then c.direct_user_high
                              else c.direct_user_low end
    left join public.messages as last_message
      on last_message.id = c.last_message_id
    left join public.profiles as last_sender
      on last_sender.user_id = last_message.sender_id
    left join public.message_attachments as last_attachment
      on last_attachment.message_id = last_message.id
    where mine.user_id = v_me and mine.left_at is null
      and (v_cursor_parts = 0
           or ((mine.pinned_at is not null), c.last_activity_at, c.id)
              < (p_cursor_pinned, p_cursor_activity, p_cursor_id))
    order by (mine.pinned_at is not null) desc,
             c.last_activity_at desc, c.id desc
    limit v_limit;
end
$$;

-- ------------------------------------------------- unified search context
-- The conversations tab: my active chats by the other person's name or
-- username, or the group title/description, with the same Arabic
-- folding as people search. Archived chats are included and flagged,
-- like the list. 60 per 10 minutes, limit 20.
create or replace function public.search_my_conversations(p_query text)
returns table (
  conversation_id uuid,
  kind text,
  other_user_id uuid,
  other_username text,
  other_display_name text,
  group_title text,
  group_description text,
  group_member_count integer,
  my_role text,
  muted boolean,
  archived boolean,
  pinned_at timestamptz,
  unread_count bigint,
  last_activity_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_query text := private.normalize_search_text(btrim(coalesce(p_query, '')));
begin
  if v_me is null or char_length(v_query) not between 2 and 80 then
    return;
  end if;
  perform private.consume_rpc_rate(v_me, 'conversation_search', 1, 60,
                                   interval '10 minutes');
  return query
    select c.id, c.kind,
           other.user_id, other.username, other.display_name,
           g.title, g.description,
           case when c.kind = 'group' then
             (select count(*)::integer
              from public.conversation_participants as p
              where p.conversation_id = c.id and p.left_at is null)
           end,
           case when c.kind = 'group' then mine.role end,
           mine.muted, mine.archived, mine.pinned_at,
           private.unread_count(c.id, v_me, mine.last_read_message_id),
           c.last_activity_at
    from public.conversation_participants as mine
    join public.conversations as c on c.id = mine.conversation_id
    left join public.groups as g on g.conversation_id = c.id
    left join public.profiles as other
      on c.kind = 'direct'
     and other.user_id = case when c.direct_user_low = v_me
                              then c.direct_user_high
                              else c.direct_user_low end
    where mine.user_id = v_me and mine.left_at is null
      and (position(v_query in
             private.normalize_search_text(coalesce(other.display_name, ''))) > 0
           or position(v_query in
             private.normalize_search_text(coalesce(other.username, ''))) > 0
           or position(v_query in
             private.normalize_search_text(coalesce(g.title, ''))) > 0
           or position(v_query in
             private.normalize_search_text(coalesce(g.description, ''))) > 0)
    order by (mine.pinned_at is not null) desc,
             c.last_activity_at desc, c.id desc
    limit 20;
end
$$;

-- search_messages with the context the design prints on every result.
-- Matching is the existing rule verbatim (case-insensitive substring of
-- the body, the file name, or the media word; no Arabic folding inside
-- bodies yet), plus the rate limit the old RPC never had.
create or replace function public.search_messages_v2(
  p_query text,
  p_conversation_id uuid default null,
  p_limit integer default 20
)
returns table (
  conversation_id uuid,
  kind text,
  other_user_id uuid,
  other_username text,
  other_display_name text,
  group_title text,
  message_id uuid,
  sender_id uuid,
  sender_username text,
  sender_display_name text,
  body text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_query text := btrim(coalesce(p_query, ''));
begin
  if v_me is null or char_length(v_query) not between 2 and 100 then
    return;
  end if;
  perform private.consume_rpc_rate(v_me, 'message_search', 1, 60,
                                   interval '10 minutes');
  return query
    select m.conversation_id, c.kind,
           other.user_id, other.username, other.display_name, g.title,
           m.id, m.sender_id, sender.username, sender.display_name,
           private.message_display_body(m.kind, m.body, a.original_name,
                                        m.deleted_at),
           m.created_at
    from public.conversation_participants as mine
    join public.conversations as c on c.id = mine.conversation_id
    join public.messages as m on m.conversation_id = mine.conversation_id
    join public.profiles as sender on sender.user_id = m.sender_id
    left join public.groups as g on g.conversation_id = c.id
    left join public.profiles as other
      on c.kind = 'direct'
     and other.user_id = case when c.direct_user_low = v_me
                              then c.direct_user_high
                              else c.direct_user_low end
    left join public.message_attachments as a
      on a.message_id = m.id and a.state = 'ready'
    where mine.user_id = v_me and mine.left_at is null
      and (p_conversation_id is null
           or m.conversation_id = p_conversation_id)
      and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
      and (position(lower(v_query) in lower(m.body)) > 0
           or (a.original_name is not null
               and position(lower(v_query) in lower(a.original_name)) > 0)
           or position(lower(v_query) in case m.kind
                when 'image' then 'صورة'
                when 'voice' then 'رسالة صوتية'
                when 'document' then 'مستند'
                else '' end) > 0)
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 20);
end
$$;

-- list_starred_messages with the same context, so a starred card can
-- name its sender and chat even when that chat is not in the loaded
-- list page. Same bound and rules as the old RPC.
create or replace function public.list_starred_messages_v2(
  p_limit integer default 30
)
returns table (
  conversation_id uuid,
  kind text,
  other_user_id uuid,
  other_username text,
  other_display_name text,
  group_title text,
  message_id uuid,
  sender_id uuid,
  sender_username text,
  sender_display_name text,
  body text,
  created_at timestamptz,
  starred_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    return;
  end if;
  return query
    select s.conversation_id, c.kind,
           other.user_id, other.username, other.display_name, g.title,
           m.id, m.sender_id, sender.username, sender.display_name,
           private.message_display_body(m.kind, m.body, a.original_name,
                                        m.deleted_at),
           m.created_at, s.created_at
    from public.starred_messages as s
    join public.messages as m on m.id = s.message_id
    join public.conversations as c on c.id = s.conversation_id
    join public.profiles as sender on sender.user_id = m.sender_id
    join public.conversation_participants as mine
      on mine.conversation_id = s.conversation_id and mine.user_id = v_me
     and mine.left_at is null
    left join public.groups as g on g.conversation_id = c.id
    left join public.profiles as other
      on c.kind = 'direct'
     and other.user_id = case when c.direct_user_low = v_me
                              then c.direct_user_high
                              else c.direct_user_low end
    left join public.message_attachments as a
      on a.message_id = m.id and a.state = 'ready'
    where s.user_id = v_me and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
    order by s.created_at desc, s.message_id desc
    limit least(greatest(coalesce(p_limit, 30), 1), 30);
end
$$;

-- -------------------------------------------------------- small own reads
-- Who I blocked, with names (the table grant alone returns bare ids,
-- and people search hides blocked profiles on purpose). My rows only.
create or replace function public.list_blocked_profiles()
returns table (
  user_id uuid,
  username text,
  display_name text,
  blocked_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    return;
  end if;
  return query
    select p.user_id, p.username, p.display_name, b.created_at
    from public.user_blocks as b
    join public.profiles as p on p.user_id = b.blocked_id
    where b.blocker_id = v_me
    order by b.created_at desc, p.username
    limit 100;
end
$$;

-- Groups the caller and that person are both active members of. Only
-- ever the caller's own memberships, so it reveals nothing the caller
-- cannot already open.
create or replace function public.list_shared_groups(p_other_user_id uuid)
returns table (
  conversation_id uuid,
  title text,
  member_count integer
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or p_other_user_id is null or p_other_user_id = v_me then
    return;
  end if;
  return query
    select g.conversation_id, g.title,
           (select count(*)::integer
            from public.conversation_participants as p
            where p.conversation_id = g.conversation_id
              and p.left_at is null)
    from public.groups as g
    join public.conversation_participants as mine
      on mine.conversation_id = g.conversation_id and mine.user_id = v_me
     and mine.left_at is null
    join public.conversation_participants as theirs
      on theirs.conversation_id = g.conversation_id
     and theirs.user_id = p_other_user_id and theirs.left_at is null
    order by g.title, g.conversation_id
    limit 20;
end
$$;

-- ------------------------------------------------------------------- grants
revoke all on function public.search_profiles_v2(text) from public, anon;
revoke all on function public.check_username_available(text) from public, anon;
revoke all on function public.set_conversation_pinned(uuid, boolean)
  from public, anon;
revoke all on function public.list_conversations_v3(boolean, timestamptz, uuid, integer)
  from public, anon;
revoke all on function public.search_my_conversations(text) from public, anon;
revoke all on function public.search_messages_v2(text, uuid, integer)
  from public, anon;
revoke all on function public.list_starred_messages_v2(integer) from public, anon;
revoke all on function public.list_blocked_profiles() from public, anon;
revoke all on function public.list_shared_groups(uuid) from public, anon;

grant execute on function public.search_profiles_v2(text) to authenticated;
grant execute on function public.check_username_available(text) to authenticated;
grant execute on function public.set_conversation_pinned(uuid, boolean)
  to authenticated;
grant execute on function public.list_conversations_v3(boolean, timestamptz, uuid, integer)
  to authenticated;
grant execute on function public.search_my_conversations(text) to authenticated;
grant execute on function public.search_messages_v2(text, uuid, integer)
  to authenticated;
grant execute on function public.list_starred_messages_v2(integer) to authenticated;
grant execute on function public.list_blocked_profiles() to authenticated;
grant execute on function public.list_shared_groups(uuid) to authenticated;

-- Realtime is deliberately unchanged: no publication entry, no presence,
-- no new channel. A pin is the caller's own state and needs no signal;
-- search answers the request that asked.

-- MesUp Phase 3 migration: profiles and direct text chat.
--
-- Promoted 2026-12-13 after real local execution (PGlite: PostgreSQL 17.5
-- and 19.0) of local_harness.sql + this file + phase3_direct_chat_test.sql,
-- including RLS/RPC negative tests. NOT applied remotely yet. Apply only to
-- mesup-dev following docs/phase3-apply.md (prechecks first; stop if any
-- product table/function/private schema already exists unexpectedly).
-- Live Supabase Auth/Realtime delivery and two-device chat remain unproven
-- until tested after application; two consenting auth accounts exist and
-- signups are OFF (verified 2026-12-13 14:55 EET, count=2, no identifiers).
--
-- Architecture rules encoded here:
-- - Normal messaging goes browser -> Supabase RLS/RPC directly: zero Worker
--   requests, no polling. The Worker remains Telegram linking/OTP only.
-- - No phone number or Telegram identifier in any product table.
-- - Default deny: RLS on every table, no anon grants, no direct client
--   inserts into conversations/participants/messages/inbox.
-- - Writes that need atomic checks are small security-definer RPCs with a
--   fixed empty search_path, auth.uid() checks, bounded inputs and limits.
-- - Realtime is narrow: messages (client subscribes with one
--   conversation_id filter for the open chat) and user_inbox (client
--   subscribes with its own user_id filter). No global presence.
-- - No end-to-end encryption claim: message bodies are stored in Postgres.

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- ---------------------------------------------------------------- profiles
create table public.profiles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- Stored already-normalized: lowercase only, so uniqueness is exact.
  username text not null unique
    check (username ~ '^[a-z0-9_]{3,24}$'),
  display_name text not null
    check (char_length(btrim(display_name)) between 1 and 60),
  avatar_path text
    check (avatar_path is null or char_length(avatar_path) between 1 and 512),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index profiles_username_prefix_idx
  on public.profiles (username text_pattern_ops);

create table public.user_blocks (
  blocker_id uuid not null references public.profiles (user_id) on delete cascade,
  blocked_id uuid not null references public.profiles (user_id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);

create index user_blocks_blocked_idx
  on public.user_blocks (blocked_id, blocker_id);

-- ------------------------------------------------------------ conversations
-- Direct conversations only in this phase. Groups are a later phase with
-- their own membership, role, and quota review; do not widen this silently.
create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'direct' check (kind = 'direct'),
  direct_user_low uuid not null
    references public.profiles (user_id) on delete restrict,
  direct_user_high uuid not null
    references public.profiles (user_id) on delete restrict,
  last_message_id uuid,
  last_activity_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (direct_user_low < direct_user_high),
  unique (direct_user_low, direct_user_high)
);

create index conversations_activity_idx
  on public.conversations (last_activity_at desc, id desc);

create table public.conversation_participants (
  conversation_id uuid not null
    references public.conversations (id) on delete cascade,
  user_id uuid not null
    references public.profiles (user_id) on delete restrict,
  muted boolean not null default false,
  archived boolean not null default false,
  last_read_message_id uuid,
  last_read_at timestamptz,
  joined_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);

create index conversation_participants_user_idx
  on public.conversation_participants (user_id, conversation_id);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  sender_id uuid not null,
  client_message_id uuid not null,
  kind text not null default 'text' check (kind = 'text'),
  body text not null check (char_length(btrim(body)) between 1 and 4000),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  -- Membership is a database constraint above RLS and RPC checks.
  foreign key (conversation_id, sender_id)
    references public.conversation_participants (conversation_id, user_id)
    on delete cascade,
  -- Retry after a disconnect returns the same message, never a duplicate.
  constraint messages_sender_client_unique
    unique (sender_id, client_message_id),
  -- Lets read/last-message pointers prove the message is in that chat.
  unique (conversation_id, id)
);

create index messages_conversation_cursor_idx
  on public.messages (conversation_id, created_at desc, id desc);
create index messages_sender_recent_idx
  on public.messages (sender_id, created_at desc);

alter table public.conversations
  add constraint conversations_last_message_fk
  foreign key (id, last_message_id)
  references public.messages (conversation_id, id)
  on delete set null (last_message_id);

alter table public.conversation_participants
  add constraint participants_last_read_fk
  foreign key (conversation_id, last_read_message_id)
  references public.messages (conversation_id, id)
  on delete set null (last_read_message_id);

-- One coalesced inbox row per user. A new message or read receipt updates
-- the other participant's row; the client then refetches one bounded page.
-- This avoids subscribing to every conversation and avoids polling.
create table public.user_inbox (
  user_id uuid primary key references public.profiles (user_id) on delete cascade,
  conversation_id uuid references public.conversations (id) on delete cascade,
  event_kind text not null check (event_kind in ('message', 'read')),
  event_seq bigint not null default 1,
  updated_at timestamptz not null default now()
);

comment on table public.profiles is
  'MesUp profile. No phone number or Telegram identifier.';
comment on table public.messages is
  'Direct text messages. Written only through send_direct_message RPC.';
comment on table public.user_inbox is
  'One coalesced realtime inbox signal per user; not message history.';

-- ------------------------------------------------------------------- helpers
create or replace function private.is_participant(p_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.conversation_participants as p
    where p.conversation_id = p_conversation_id
      and p.user_id = auth.uid()
  )
$$;

revoke all on function private.is_participant(uuid) from public, anon;
grant execute on function private.is_participant(uuid) to authenticated;

create or replace function private.touch_inbox(
  p_user_id uuid,
  p_conversation_id uuid,
  p_event_kind text
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.user_inbox as inbox (user_id, conversation_id, event_kind)
  values (p_user_id, p_conversation_id, p_event_kind)
  on conflict (user_id) do update
    set conversation_id = excluded.conversation_id,
        event_kind = excluded.event_kind,
        event_seq = inbox.event_seq + 1,
        updated_at = now()
$$;

revoke all on function private.touch_inbox(uuid, uuid, text)
  from public, anon, authenticated;

create or replace function private.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end
$$;

revoke all on function private.set_updated_at()
  from public, anon, authenticated;

create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function private.set_updated_at();

-- --------------------------------------------------------------- RLS/grants
alter table public.profiles enable row level security;
alter table public.user_blocks enable row level security;
alter table public.conversations enable row level security;
alter table public.conversation_participants enable row level security;
alter table public.messages enable row level security;
alter table public.user_inbox enable row level security;

revoke all on table public.profiles from public, anon, authenticated;
revoke all on table public.user_blocks from public, anon, authenticated;
revoke all on table public.conversations from public, anon, authenticated;
revoke all on table public.conversation_participants from public, anon, authenticated;
revoke all on table public.messages from public, anon, authenticated;
revoke all on table public.user_inbox from public, anon, authenticated;

-- Profiles are not broadly listable: own row directly, other people only
-- through bounded search/conversation RPCs. Username is set once here;
-- changing it needs a product/abuse decision, so no client update grant.
grant select, insert on table public.profiles to authenticated;
grant update (display_name, avatar_path) on table public.profiles to authenticated;
grant select, insert, delete on table public.user_blocks to authenticated;
grant select on table public.conversations to authenticated;
grant select on table public.conversation_participants to authenticated;
grant update (muted, archived)
  on table public.conversation_participants to authenticated;
grant select on table public.messages to authenticated;
grant select on table public.user_inbox to authenticated;

create policy profiles_select_own on public.profiles
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy profiles_insert_own on public.profiles
  for insert to authenticated
  with check (user_id = (select auth.uid()));

create policy profiles_update_own on public.profiles
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy user_blocks_select_own on public.user_blocks
  for select to authenticated
  using (blocker_id = (select auth.uid()));

create policy user_blocks_insert_own on public.user_blocks
  for insert to authenticated
  with check (blocker_id = (select auth.uid()));

create policy user_blocks_delete_own on public.user_blocks
  for delete to authenticated
  using (blocker_id = (select auth.uid()));

create policy conversations_select_participant on public.conversations
  for select to authenticated
  using (private.is_participant(id));

-- Own participant row only: muted/archived state must not leak to the other
-- person. Counterpart read state is returned by a narrow RPC instead.
create policy participants_select_own on public.conversation_participants
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy participants_update_own on public.conversation_participants
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy messages_select_participant on public.messages
  for select to authenticated
  using (private.is_participant(conversation_id));

create policy user_inbox_select_own on public.user_inbox
  for select to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------- RPCs
create or replace function public.search_profiles(p_query text)
returns table (user_id uuid, username text, display_name text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_query text := lower(btrim(coalesce(p_query, '')));
begin
  if v_me is null or v_query !~ '^[a-z0-9_]{2,24}$' then
    return;
  end if;
  return query
    select p.user_id, p.username, p.display_name
    from public.profiles as p
    where p.user_id <> v_me
      and starts_with(p.username, v_query)
      and not exists (
        select 1 from public.user_blocks as b
        where (b.blocker_id = v_me and b.blocked_id = p.user_id)
           or (b.blocker_id = p.user_id and b.blocked_id = v_me)
      )
    order by p.username
    limit 20;
end
$$;

create or replace function public.create_direct_conversation(p_other_user_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_low uuid;
  v_high uuid;
  v_conversation uuid;
begin
  if v_me is null or p_other_user_id is null or p_other_user_id = v_me
     or not exists (select 1 from public.profiles where user_id = v_me)
     or not exists (select 1 from public.profiles where user_id = p_other_user_id)
     or exists (
       select 1 from public.user_blocks as b
       where (b.blocker_id = v_me and b.blocked_id = p_other_user_id)
          or (b.blocker_id = p_other_user_id and b.blocked_id = v_me)
     ) then
    raise exception using errcode = '42501', message = 'conversation_unavailable';
  end if;

  v_low := least(v_me, p_other_user_id);
  v_high := greatest(v_me, p_other_user_id);

  insert into public.conversations (direct_user_low, direct_user_high)
  values (v_low, v_high)
  on conflict (direct_user_low, direct_user_high) do nothing
  returning id into v_conversation;

  if v_conversation is null then
    select id into v_conversation
    from public.conversations
    where direct_user_low = v_low and direct_user_high = v_high;
  end if;

  insert into public.conversation_participants (conversation_id, user_id)
  values (v_conversation, v_me), (v_conversation, p_other_user_id)
  on conflict (conversation_id, user_id) do nothing;

  return v_conversation;
end
$$;

create or replace function public.send_direct_message(
  p_conversation_id uuid,
  p_client_message_id uuid,
  p_body text
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  client_message_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_other uuid;
  v_existing public.messages%rowtype;
  v_inserted public.messages%rowtype;
begin
  if v_me is null or p_conversation_id is null or p_client_message_id is null
     or char_length(btrim(coalesce(p_body, ''))) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'invalid_message';
  end if;

  -- Idempotent retry first, so a reconnect retry is not rate-limited.
  select * into v_existing
  from public.messages as m
  where m.sender_id = v_me and m.client_message_id = p_client_message_id;
  if found then
    if v_existing.conversation_id <> p_conversation_id then
      raise exception using errcode = '22023', message = 'invalid_message';
    end if;
    return query select v_existing.id, v_existing.conversation_id,
      v_existing.sender_id, v_existing.client_message_id,
      v_existing.body, v_existing.created_at;
    return;
  end if;

  select case when c.direct_user_low = v_me
              then c.direct_user_high else c.direct_user_low end
    into v_other
  from public.conversations as c
  join public.conversation_participants as p
    on p.conversation_id = c.id and p.user_id = v_me
  where c.id = p_conversation_id and c.kind = 'direct';

  if v_other is null or exists (
    select 1 from public.user_blocks as b
    where (b.blocker_id = v_me and b.blocked_id = v_other)
       or (b.blocker_id = v_other and b.blocked_id = v_me)
  ) then
    raise exception using errcode = '42501', message = 'conversation_unavailable';
  end if;

  -- Starting quota from docs/reliability-and-quotas.md; measure before launch.
  if (select count(*) from public.messages as m
      where m.sender_id = v_me
        and m.created_at > now() - interval '1 minute') >= 60 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;

  insert into public.messages
    (conversation_id, sender_id, client_message_id, body)
  values (p_conversation_id, v_me, p_client_message_id, btrim(p_body))
  -- Named constraint: (sender_id, ...) inference is ambiguous with this
  -- function's OUT parameters in PL/pgSQL (42702, found on real Postgres).
  on conflict on constraint messages_sender_client_unique do nothing
  returning * into v_inserted;

  if v_inserted.id is null then
    select * into v_inserted
    from public.messages as m
    where m.sender_id = v_me and m.client_message_id = p_client_message_id;
    return query select v_inserted.id, v_inserted.conversation_id,
      v_inserted.sender_id, v_inserted.client_message_id,
      v_inserted.body, v_inserted.created_at;
    return;
  end if;

  update public.conversations
     set last_message_id = v_inserted.id,
         last_activity_at = greatest(last_activity_at, v_inserted.created_at)
   where conversations.id = p_conversation_id;
  perform private.touch_inbox(v_other, p_conversation_id, 'message');

  return query select v_inserted.id, v_inserted.conversation_id,
    v_inserted.sender_id, v_inserted.client_message_id,
    v_inserted.body, v_inserted.created_at;
end
$$;

create or replace function public.mark_conversation_read(
  p_conversation_id uuid,
  p_message_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_other uuid;
  v_changed integer;
begin
  if v_me is null then
    return false;
  end if;

  update public.conversation_participants as p
     set last_read_message_id = p_message_id,
         last_read_at = now()
   where p.conversation_id = p_conversation_id
     and p.user_id = v_me
     and exists (
       select 1 from public.messages as target
       where target.conversation_id = p_conversation_id
         and target.id = p_message_id
         and (
           p.last_read_message_id is null
           or exists (
             select 1 from public.messages as current_read
             where current_read.id = p.last_read_message_id
               and (target.created_at, target.id)
                   > (current_read.created_at, current_read.id)
           )
         )
     );
  get diagnostics v_changed = row_count;
  if v_changed = 0 then
    return false;
  end if;

  select case when c.direct_user_low = v_me
              then c.direct_user_high else c.direct_user_low end
    into v_other
  from public.conversations as c where c.id = p_conversation_id;
  if v_other is not null then
    perform private.touch_inbox(v_other, p_conversation_id, 'read');
  end if;
  return true;
end
$$;

create or replace function public.list_direct_conversations(
  p_cursor_activity timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 30
)
returns table (
  conversation_id uuid,
  other_user_id uuid,
  other_username text,
  other_display_name text,
  muted boolean,
  archived boolean,
  unread_count bigint,
  last_message_id uuid,
  last_message_sender_id uuid,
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
begin
  if v_me is null
     or ((p_cursor_activity is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query
    select c.id,
           other.user_id, other.username, other.display_name,
           mine.muted, mine.archived,
           coalesce(unread.total, 0),
           last_message.id, last_message.sender_id, last_message.body,
           c.last_activity_at
    from public.conversation_participants as mine
    join public.conversations as c on c.id = mine.conversation_id
    join public.profiles as other
      on other.user_id = case when c.direct_user_low = v_me
                              then c.direct_user_high else c.direct_user_low end
    left join public.messages as last_message on last_message.id = c.last_message_id
    left join public.messages as read_message
      on read_message.id = mine.last_read_message_id
    left join lateral (
      select count(*) as total
      from public.messages as m
      where m.conversation_id = c.id
        and m.sender_id <> v_me
        and (read_message.id is null
             or (m.created_at, m.id) > (read_message.created_at, read_message.id))
    ) as unread on true
    where mine.user_id = v_me
      and (p_cursor_activity is null
           or (c.last_activity_at, c.id) < (p_cursor_activity, p_cursor_id))
    order by c.last_activity_at desc, c.id desc
    limit v_limit;
end
$$;

create or replace function public.get_direct_messages(
  p_conversation_id uuid,
  p_cursor_created timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 40
)
returns table (
  id uuid,
  sender_id uuid,
  client_message_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_participant(p_conversation_id)
     or ((p_cursor_created is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query
    select m.id, m.sender_id, m.client_message_id, m.body, m.created_at
    from public.messages as m
    where m.conversation_id = p_conversation_id
      and m.deleted_at is null
      and (p_cursor_created is null
           or (m.created_at, m.id) < (p_cursor_created, p_cursor_id))
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 40), 1), 40);
end
$$;

create or replace function public.get_conversation_read_state(p_conversation_id uuid)
returns table (other_last_read_message_id uuid, other_last_read_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_participant(p_conversation_id) then
    return;
  end if;
  return query
    select p.last_read_message_id, p.last_read_at
    from public.conversation_participants as p
    where p.conversation_id = p_conversation_id
      and p.user_id <> auth.uid();
end
$$;

revoke all on function public.search_profiles(text) from public, anon;
revoke all on function public.create_direct_conversation(uuid) from public, anon;
revoke all on function public.send_direct_message(uuid, uuid, text) from public, anon;
revoke all on function public.mark_conversation_read(uuid, uuid) from public, anon;
revoke all on function public.list_direct_conversations(timestamptz, uuid, integer)
  from public, anon;
revoke all on function public.get_direct_messages(uuid, timestamptz, uuid, integer)
  from public, anon;
revoke all on function public.get_conversation_read_state(uuid) from public, anon;

grant execute on function public.search_profiles(text) to authenticated;
grant execute on function public.create_direct_conversation(uuid) to authenticated;
grant execute on function public.send_direct_message(uuid, uuid, text) to authenticated;
grant execute on function public.mark_conversation_read(uuid, uuid) to authenticated;
grant execute on function public.list_direct_conversations(timestamptz, uuid, integer)
  to authenticated;
grant execute on function public.get_direct_messages(uuid, timestamptz, uuid, integer)
  to authenticated;
grant execute on function public.get_conversation_read_state(uuid) to authenticated;

-- Realtime: open-chat message INSERTs and the user's own coalesced inbox
-- signal only. No replica identity full, so deletes do not carry row bodies.
do $$
declare
  v_table text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    raise exception 'supabase_realtime publication is missing';
  end if;
  foreach v_table in array array['messages', 'user_inbox'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public' and tablename = v_table
    ) then
      execute format('alter publication supabase_realtime add table public.%I', v_table);
    end if;
  end loop;
end
$$;

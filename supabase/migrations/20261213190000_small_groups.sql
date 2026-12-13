-- MesUp Phase D, first slice: small groups (max 64 active members), text
-- only, on the existing conversations / participants / messages /
-- user_inbox model.
--
-- Local preparation only, 2026-12-13. NOT applied remotely. Apply only to
-- mesup-dev following docs/small-groups-apply.md, after Phase 3
-- (20261213145500), message tools (20261213160000) AND direct media
-- (20261213180000) -- this file replaces media-era versions of
-- search_messages / list_starred_messages / private.can_read_direct_media,
-- so applying it before direct media would lose the media display bodies.
-- Executed 2026-12-13 on real local Postgres via PGlite 17.5: both
-- harnesses + Phase 3 + message tools + direct media + direct media test
-- + this file + small_groups_test.sql + Phase 3 and message-tools tests
-- again as regression, all passed (13 product tables, all RLS, 15
-- policies, 52 public security-definer functions, no anon grants,
-- publication still messages + user_inbox). That proves SQL/RLS/RPC
-- behaviour, NOT live Supabase Auth/Realtime delivery, and a 64-member
-- load/quota test is still owed
-- before any readiness claim (docs/feature-parity-roadmap.md, Phase D).
--
-- The one schema fact that shapes everything: messages, reactions, stars,
-- hides, pins and attachments reference conversation_participants
-- ON DELETE CASCADE. Deleting a participant row would delete that person's
-- group history with it. So leaving/removal NEVER deletes the row; it sets
-- left_at, and private.is_participant() -- the function every RLS policy
-- and read RPC already goes through -- now means ACTIVE participant.
-- Direct rows always have left_at null, so direct behaviour is unchanged.
-- The few older reads that joined participants directly instead of using
-- is_participant (search, stars, mark-read, direct read state, media
-- read) are replaced below with the same signature plus the active check,
-- so a former member cannot reach group text through a side door.
--
-- Rules decided here (the UI must say the same, no more):
-- - 64 active members including the owner. No invite links, no discovery:
--   owner/admin add existing profiles found through search_profiles.
-- - Roles: owner (exactly one active, partial unique index), admin,
--   member. Only owner/admin add; owner removes admin/member, admin
--   removes member only; nobody removes the owner; only the owner sets
--   roles or transfers ownership; only owner/admin edit title/description
--   or pin. The owner must transfer before leaving while anyone else is
--   active; a sole owner may leave, leaving an inaccessible empty group
--   (no group delete in this slice).
-- - A current member sees the FULL history, including messages from
--   before they joined (unread starts at the join point). Whoever adds
--   someone is sharing that history; the UI should say so.
-- - Blocks: you cannot add someone you blocked or who blocked you, and
--   search_profiles already hides both directions. A block between two
--   other members does not veto an add and does not hide group messages
--   from co-members -- blocking stays a direct-contact control here,
--   plus leave / delete-for-me. No claim otherwise.
-- - Read state is one last_read pointer per participant, never a row per
--   message per member. Group mark-read sends NO inbox fan-out (quota);
--   get_group_read_summary derives a count when a screen asks.
-- - Reused message tools in groups, as group RPCs: quoted reply, edit own
--   (15 min), delete for everyone (sender 2 days; owner/admin any age as
--   moderation), delete for me, star, allowlisted reactions (summary +
--   my reaction, not 64 rows per message), one pin (owner/admin), and
--   search/starred lists now cover active groups too.
-- - Deferred, deliberately: group media (direct media stays direct-only;
--   its reserve/finalize/storage policies are pair-shaped and reusing them
--   here would weaken exactly the checks that make them safe), forward
--   into/out of groups, mentions, invite links, polls, system messages,
--   per-message receipts/ticks, group delete, disappearing messages.
-- - Realtime is unchanged: publication stays messages + user_inbox. One
--   connection per tab, own inbox row + the open conversation's
--   messages filter, no polling, zero Worker requests. A group message
--   updates up to 63 coalesced inbox rows in the same transaction --
--   that fan-out is the quota cost of groups and why the caps below exist
--   (docs/reliability-and-quotas.md: 100 Realtime messages/second free).
-- - No end-to-end encryption claim: bodies are stored in Postgres, and a
--   tombstone clears the live row, not backups or screenshots.
--
-- Limits (server-side, starting values to measure): 64 active members;
-- create 5/hour and 20/24h, 25 active owned groups, 100 active group
-- memberships per user; adds (initial members included) 120/hour and
-- 300/24h per actor, batch add 16; remove/role/transfer/info edits
-- 60/hour per actor; messages 20/minute per user per group, 60/minute
-- per group, and the existing 60/minute per user overall; reactions
-- 30/minute per user per group (row-based, see the RPC). Lists: 30
-- conversations, 40 messages, 64 members, unread counted to 1000.
--
-- Error contract: 42501 'group_unavailable' (no group / not an active
-- member / unknown or blocked target, no detail which), 42501
-- 'group_forbidden' (member, but the role does not allow it), 42501
-- 'message_unavailable', 22023 'invalid_group' / 'invalid_message' /
-- 'invalid_reaction' / 'group_full' / 'owner_must_transfer' /
-- 'edit_window_expired' / 'delete_window_expired', 54000 'rate_limited' /
-- 'group_limit_reached'.

-- -------------------------------------------------------- conversations shape
-- (The apply doc prechecks both auto-generated names and meanings.)
alter table public.conversations drop constraint conversations_kind_check;
alter table public.conversations drop constraint conversations_check;
alter table public.conversations
  alter column direct_user_low drop not null,
  alter column direct_user_high drop not null,
  add constraint conversations_kind_check check (kind in ('direct', 'group')),
  add constraint conversations_shape_check check (
    (kind = 'direct' and direct_user_low is not null
      and direct_user_high is not null
      and direct_user_low < direct_user_high)
    or (kind = 'group' and direct_user_low is null
      and direct_user_high is null)
  ),
  -- Lets public.groups prove by FK that its conversation is a group.
  -- The direct pair unique index needs no change: Postgres treats nulls
  -- as distinct, so group rows never collide there.
  add constraint conversations_id_kind_unique unique (id, kind);

alter table public.conversation_participants
  add column role text not null default 'member'
    check (role in ('owner', 'admin', 'member')),
  add column left_at timestamptz;

-- Exactly one ACTIVE owner per conversation, as a constraint above the
-- RPCs. Transfer demotes first, then promotes, in one transaction.
create unique index conversation_participants_one_active_owner
  on public.conversation_participants (conversation_id)
  where role = 'owner' and left_at is null;
create index conversation_participants_active_idx
  on public.conversation_participants (conversation_id, user_id)
  where left_at is null;

-- ------------------------------------------------------------------- tables
create table public.groups (
  conversation_id uuid primary key,
  kind text not null default 'group' check (kind = 'group'),
  title text not null
    check (title = btrim(title)
      and char_length(title) between 1 and 80
      and title !~ '[[:cntrl:]]'),
  description text not null default ''
    check (description = btrim(description)
      and char_length(description) <= 500),
  created_by uuid not null
    references public.profiles (user_id) on delete restrict,
  -- Double-tap / retry returns the same group, never a twin.
  client_request_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (conversation_id, kind)
    references public.conversations (id, kind) on delete cascade,
  constraint groups_creator_request_unique
    unique (created_by, client_request_id)
);

-- Internal audit + rate-limit source. Participant rows are reused on
-- rejoin, so they cannot count actions; this can. Never exposed to
-- clients (no system-message feed in this slice), no message content.
create table public.group_action_events (
  id bigint generated always as identity primary key,
  conversation_id uuid not null
    references public.conversations (id) on delete cascade,
  actor_id uuid not null
    references public.profiles (user_id) on delete cascade,
  target_id uuid references public.profiles (user_id) on delete cascade,
  action text not null check (action in
    ('create', 'add', 'remove', 'leave', 'role', 'transfer', 'update')),
  created_at timestamptz not null default now()
);

create index group_action_events_actor_recent_idx
  on public.group_action_events (actor_id, action, created_at desc);
create index group_action_events_conversation_idx
  on public.group_action_events (conversation_id, created_at desc);

comment on table public.groups is
  'Small group (max 64) title/description. RPC access only; no client grants.';
comment on table public.group_action_events is
  'Internal group audit/rate-limit events. No client grants, no content.';

create trigger groups_set_updated_at
  before update on public.groups
  for each row execute function private.set_updated_at();

-- --------------------------------------------------------------- RLS/grants
alter table public.groups enable row level security;
alter table public.group_action_events enable row level security;
revoke all on table public.groups from public, anon, authenticated;
revoke all on table public.group_action_events from public, anon, authenticated;
-- No policies on purpose, like message_attachments: default deny, the
-- security-definer RPCs below are the only way in.

-- Own participant row only, and now only while active: a former member
-- keeps no table-level window into the group. Direct rows are always
-- active, so direct muted/archived updates behave exactly as before.
alter policy participants_select_own on public.conversation_participants
  using (user_id = (select auth.uid()) and left_at is null);
alter policy participants_update_own on public.conversation_participants
  using (user_id = (select auth.uid()) and left_at is null)
  with check (user_id = (select auth.uid()) and left_at is null);

-- ------------------------------------------------------------------ helpers
-- ACTIVE participant from now on. Every existing RLS policy (conversations,
-- messages, reactions, pins) and read RPC inherits the group rule here.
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
      and p.left_at is null
  )
$$;

create or replace function private.direct_other_user(
  p_conversation_id uuid,
  p_user_id uuid
)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when c.direct_user_low = p_user_id
              then c.direct_user_high else c.direct_user_low end
  from public.conversations as c
  join public.conversation_participants as p
    on p.conversation_id = c.id and p.user_id = p_user_id
   and p.left_at is null
  where c.id = p_conversation_id and c.kind = 'direct'
$$;

-- Active group role, or null (no group / not a member / former member).
create or replace function private.group_role(
  p_conversation_id uuid,
  p_user_id uuid
)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select p.role
  from public.conversations as c
  join public.conversation_participants as p
    on p.conversation_id = c.id and p.user_id = p_user_id
   and p.left_at is null
  where c.id = p_conversation_id and c.kind = 'group'
$$;

-- One coalesced inbox update per other active member, kind 'message' --
-- the kind the deployed frontend already handles. Up to 63 rows; this
-- fan-out is the measured cost of a group change, not a polling loop.
create or replace function private.touch_group_members(
  p_conversation_id uuid,
  p_except_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member uuid;
begin
  for v_member in
    select p.user_id from public.conversation_participants as p
    where p.conversation_id = p_conversation_id
      and p.left_at is null
      and p.user_id is distinct from p_except_user_id
  loop
    perform private.touch_inbox(v_member, p_conversation_id, 'message');
  end loop;
end
$$;

create or replace function private.log_group_action(
  p_conversation_id uuid,
  p_actor_id uuid,
  p_target_id uuid,
  p_action text
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.group_action_events
    (conversation_id, actor_id, target_id, action)
  values (p_conversation_id, p_actor_id, p_target_id, p_action)
$$;

create or replace function private.count_group_actions(
  p_actor_id uuid,
  p_actions text[],
  p_since interval
)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select count(*) from public.group_action_events as e
  where e.actor_id = p_actor_id
    and e.action = any (p_actions)
    and e.created_at > now() - p_since
$$;

-- Distinct, non-null, bounded member id list or invalid_group.
create or replace function private.clean_group_member_ids(
  p_member_ids uuid[],
  p_max integer
)
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  if p_member_ids is null or cardinality(p_member_ids) > p_max
     or array_position(p_member_ids, null::uuid) is not null then
    raise exception using errcode = '22023', message = 'invalid_group';
  end if;
  select coalesce(array_agg(distinct id), '{}'::uuid[]) into v_ids
  from unnest(p_member_ids) as id;
  return v_ids;
end
$$;

-- Every target is an existing profile, none is blocked with the actor in
-- either direction, none is at the 100 active-group cap. All-or-nothing:
-- a batch never half-lands. Blocks between other members are not checked
-- (see the header).
create or replace function private.check_group_targets(
  p_me uuid,
  p_member_ids uuid[]
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if (select count(*) from public.profiles as p
      where p.user_id = any (p_member_ids)) <> cardinality(p_member_ids)
     or exists (
       select 1 from public.user_blocks as b
       where (b.blocker_id = p_me and b.blocked_id = any (p_member_ids))
          or (b.blocked_id = p_me and b.blocker_id = any (p_member_ids))
     ) then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  if exists (
    select 1
    from public.conversation_participants as p
    join public.conversations as c
      on c.id = p.conversation_id and c.kind = 'group'
    where p.user_id = any (p_member_ids) and p.left_at is null
    group by p.user_id
    having count(*) >= 100
  ) then
    raise exception using errcode = '54000', message = 'group_limit_reached';
  end if;
end
$$;

create or replace function private.check_group_add_rate(
  p_me uuid,
  p_adding integer
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if private.count_group_actions(p_me, array['add'], interval '1 hour')
       + p_adding > 120
     or private.count_group_actions(p_me, array['add'], interval '24 hours')
       + p_adding > 300 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;
end
$$;

create or replace function private.check_group_admin_rate(p_me uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if private.count_group_actions(p_me,
       array['remove', 'role', 'transfer', 'update'],
       interval '1 hour') >= 60 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;
end
$$;

-- Unread after my last_read pointer, counted to 1000 so a long-ignored
-- group never turns a list page into a history scan. Same semantics as
-- the direct list: other people's rows, tombstones included.
create or replace function private.unread_count(
  p_conversation_id uuid,
  p_me uuid,
  p_last_read_message_id uuid
)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select count(*) from (
    select 1
    from public.messages as m
    left join public.messages as read_message
      on read_message.id = p_last_read_message_id
    where m.conversation_id = p_conversation_id
      and m.sender_id <> p_me
      and (read_message.id is null
           or (m.created_at, m.id)
              > (read_message.created_at, read_message.id))
    limit 1000
  ) as bounded
$$;

revoke all on function private.group_role(uuid, uuid)
  from public, anon, authenticated;
revoke all on function private.touch_group_members(uuid, uuid)
  from public, anon, authenticated;
revoke all on function private.log_group_action(uuid, uuid, uuid, text)
  from public, anon, authenticated;
revoke all on function private.count_group_actions(uuid, text[], interval)
  from public, anon, authenticated;
revoke all on function private.clean_group_member_ids(uuid[], integer)
  from public, anon, authenticated;
revoke all on function private.check_group_targets(uuid, uuid[])
  from public, anon, authenticated;
revoke all on function private.check_group_add_rate(uuid, integer)
  from public, anon, authenticated;
revoke all on function private.check_group_admin_rate(uuid)
  from public, anon, authenticated;
revoke all on function private.unread_count(uuid, uuid, uuid)
  from public, anon, authenticated;

-- ---------------------------------------------------------- membership RPCs
-- Membership writes lock the conversation row first, so capacity, the
-- one-owner rule and role checks cannot race each other. Rate counts are
-- per actor across groups and, like the direct message limit, are exact
-- for sequential calls and approximate under parallel ones.

create or replace function public.create_group(
  p_title text,
  p_client_request_id uuid,
  p_description text default '',
  p_member_ids uuid[] default '{}'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_title text := btrim(coalesce(p_title, ''));
  v_description text := btrim(coalesce(p_description, ''));
  v_members uuid[];
  v_conversation uuid;
  v_member uuid;
begin
  if v_me is null or p_client_request_id is null
     or not exists (select 1 from public.profiles where user_id = v_me) then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;

  -- Idempotent retry first, before validation of the new payload and
  -- before rate limits: the same request id is the same group.
  select g.conversation_id into v_conversation
  from public.groups as g
  where g.created_by = v_me and g.client_request_id = p_client_request_id;
  if v_conversation is not null then
    return v_conversation;
  end if;

  if char_length(v_title) not between 1 and 80
     or v_title ~ '[[:cntrl:]]'
     or char_length(v_description) > 500 then
    raise exception using errcode = '22023', message = 'invalid_group';
  end if;
  v_members := private.clean_group_member_ids(p_member_ids, 63);
  if v_me = any (v_members) then
    raise exception using errcode = '22023', message = 'invalid_group';
  end if;
  perform private.check_group_targets(v_me, v_members);

  if private.count_group_actions(v_me, array['create'], interval '1 hour') >= 5
     or private.count_group_actions(v_me, array['create'],
          interval '24 hours') >= 20 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;
  perform private.check_group_add_rate(v_me, cardinality(v_members));
  if (select count(*)
      from public.conversation_participants as p
      join public.conversations as c
        on c.id = p.conversation_id and c.kind = 'group'
      where p.user_id = v_me and p.left_at is null
        and p.role = 'owner') >= 25
     or (select count(*)
      from public.conversation_participants as p
      join public.conversations as c
        on c.id = p.conversation_id and c.kind = 'group'
      where p.user_id = v_me and p.left_at is null) >= 100 then
    raise exception using errcode = '54000', message = 'group_limit_reached';
  end if;

  insert into public.conversations (kind) values ('group')
  returning id into v_conversation;
  insert into public.groups
    (conversation_id, title, description, created_by, client_request_id)
  values (v_conversation, v_title, v_description, v_me, p_client_request_id);
  insert into public.conversation_participants
    (conversation_id, user_id, role)
  values (v_conversation, v_me, 'owner');
  insert into public.conversation_participants
    (conversation_id, user_id, role)
  select v_conversation, id, 'member' from unnest(v_members) as id;

  perform private.log_group_action(v_conversation, v_me, null, 'create');
  foreach v_member in array v_members loop
    perform private.log_group_action(v_conversation, v_me, v_member, 'add');
    perform private.touch_inbox(v_member, v_conversation, 'message');
  end loop;
  return v_conversation;
end
$$;

create or replace function public.add_group_members(
  p_conversation_id uuid,
  p_member_ids uuid[]
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
  v_ids uuid[];
  v_new uuid[];
  v_last_message uuid;
  v_member uuid;
  v_exists boolean;
begin
  select c.last_message_id into v_last_message
  from public.conversations as c
  where c.id = p_conversation_id and c.kind = 'group'
  for update;
  v_exists := found;
  v_role := private.group_role(p_conversation_id, v_me);
  if v_me is null or not v_exists or v_role is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  if v_role = 'member' then
    raise exception using errcode = '42501', message = 'group_forbidden';
  end if;

  v_ids := private.clean_group_member_ids(p_member_ids, 16);
  if cardinality(v_ids) = 0 or v_me = any (v_ids) then
    raise exception using errcode = '22023', message = 'invalid_group';
  end if;
  perform private.check_group_targets(v_me, v_ids);

  -- Already-active ids are skipped, not an error: a retried add lands
  -- once. Former members reactivate as plain members.
  select coalesce(array_agg(id), '{}'::uuid[]) into v_new
  from unnest(v_ids) as id
  where not exists (
    select 1 from public.conversation_participants as p
    where p.conversation_id = p_conversation_id and p.user_id = id
      and p.left_at is null);
  if cardinality(v_new) = 0 then
    return 0;
  end if;
  if (select count(*) from public.conversation_participants as p
      where p.conversation_id = p_conversation_id and p.left_at is null)
       + cardinality(v_new) > 64 then
    raise exception using errcode = '22023', message = 'group_full';
  end if;
  perform private.check_group_add_rate(v_me, cardinality(v_new));

  -- Unread starts here: history is readable, not 400 unread badges.
  insert into public.conversation_participants
    (conversation_id, user_id, role, last_read_message_id, last_read_at)
  select p_conversation_id, id, 'member', v_last_message, now()
  from unnest(v_new) as id
  on conflict (conversation_id, user_id) do update
    set role = 'member', left_at = null, joined_at = now(),
        muted = false, archived = false,
        last_read_message_id = excluded.last_read_message_id,
        last_read_at = now();

  foreach v_member in array v_new loop
    perform private.log_group_action(
      p_conversation_id, v_me, v_member, 'add');
  end loop;
  perform private.touch_group_members(p_conversation_id, v_me);
  return cardinality(v_new);
end
$$;

create or replace function public.remove_group_member(
  p_conversation_id uuid,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
  v_target_role text;
begin
  perform 1 from public.conversations as c
  where c.id = p_conversation_id and c.kind = 'group' for update;
  v_role := private.group_role(p_conversation_id, v_me);
  if v_me is null or v_role is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  v_target_role := private.group_role(p_conversation_id, p_user_id);
  if v_target_role is null then
    return false;  -- not an active member; a retried remove is done
  end if;
  -- Owner removes admin/member; admin removes member only; the owner is
  -- never removed, and removing yourself is leave_group.
  if p_user_id = v_me or v_target_role = 'owner'
     or v_role = 'member'
     or (v_role = 'admin' and v_target_role = 'admin') then
    raise exception using errcode = '42501', message = 'group_forbidden';
  end if;
  perform private.check_group_admin_rate(v_me);

  -- Deactivate, never delete: the row carries their message history.
  update public.conversation_participants as p
     set left_at = now(), role = 'member'
   where p.conversation_id = p_conversation_id and p.user_id = p_user_id;
  perform private.log_group_action(p_conversation_id, v_me, p_user_id, 'remove');
  perform private.touch_group_members(p_conversation_id, v_me);
  -- The removed person's own signal, so their list drops the group.
  perform private.touch_inbox(p_user_id, p_conversation_id, 'message');
  return true;
end
$$;

create or replace function public.set_group_member_role(
  p_conversation_id uuid,
  p_user_id uuid,
  p_role text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
  v_target_role text;
  v_changed integer;
begin
  if p_role is null or p_role not in ('admin', 'member') then
    raise exception using errcode = '22023', message = 'invalid_group';
  end if;
  perform 1 from public.conversations as c
  where c.id = p_conversation_id and c.kind = 'group' for update;
  v_role := private.group_role(p_conversation_id, v_me);
  if v_me is null or v_role is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  if v_role <> 'owner' then
    raise exception using errcode = '42501', message = 'group_forbidden';
  end if;
  v_target_role := private.group_role(p_conversation_id, p_user_id);
  if v_target_role is null or v_target_role = 'owner' then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  perform private.check_group_admin_rate(v_me);

  update public.conversation_participants as p
     set role = p_role
   where p.conversation_id = p_conversation_id and p.user_id = p_user_id
     and p.role <> p_role;
  get diagnostics v_changed = row_count;
  if v_changed = 0 then
    return false;
  end if;
  perform private.log_group_action(p_conversation_id, v_me, p_user_id, 'role');
  perform private.touch_group_members(p_conversation_id, v_me);
  return true;
end
$$;

create or replace function public.transfer_group_ownership(
  p_conversation_id uuid,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
begin
  perform 1 from public.conversations as c
  where c.id = p_conversation_id and c.kind = 'group' for update;
  v_role := private.group_role(p_conversation_id, v_me);
  if v_me is null or v_role is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  if v_role <> 'owner' then
    raise exception using errcode = '42501', message = 'group_forbidden';
  end if;
  if p_user_id = v_me
     or private.group_role(p_conversation_id, p_user_id) is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  perform private.check_group_admin_rate(v_me);

  -- Demote first so the one-active-owner index holds at every statement.
  update public.conversation_participants as p set role = 'admin'
   where p.conversation_id = p_conversation_id and p.user_id = v_me;
  update public.conversation_participants as p set role = 'owner'
   where p.conversation_id = p_conversation_id and p.user_id = p_user_id;
  perform private.log_group_action(
    p_conversation_id, v_me, p_user_id, 'transfer');
  perform private.touch_group_members(p_conversation_id, v_me);
  return true;
end
$$;

create or replace function public.leave_group(p_conversation_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_role text;
begin
  perform 1 from public.conversations as c
  where c.id = p_conversation_id and c.kind = 'group' for update;
  v_role := private.group_role(p_conversation_id, v_me);
  if v_me is null or v_role is null then
    return false;  -- already out; leave is idempotent
  end if;
  if v_role = 'owner'
     and (select count(*) from public.conversation_participants as p
          where p.conversation_id = p_conversation_id
            and p.left_at is null) > 1 then
    raise exception using errcode = '22023', message = 'owner_must_transfer';
  end if;

  update public.conversation_participants as p
     set left_at = now(), role = 'member'
   where p.conversation_id = p_conversation_id and p.user_id = v_me;
  perform private.log_group_action(p_conversation_id, v_me, v_me, 'leave');
  perform private.touch_group_members(p_conversation_id, v_me);
  return true;
end
$$;

create or replace function public.update_group(
  p_conversation_id uuid,
  p_title text,
  p_description text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.group_role(p_conversation_id, auth.uid());
  v_title text := btrim(coalesce(p_title, ''));
  v_description text := btrim(coalesce(p_description, ''));
  v_updated_at timestamptz;
begin
  if v_me is null or v_role is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  if v_role = 'member' then
    raise exception using errcode = '42501', message = 'group_forbidden';
  end if;
  if char_length(v_title) not between 1 and 80
     or v_title ~ '[[:cntrl:]]'
     or char_length(v_description) > 500 then
    raise exception using errcode = '22023', message = 'invalid_group';
  end if;
  perform private.check_group_admin_rate(v_me);

  update public.groups as g
     set title = v_title, description = v_description
   where g.conversation_id = p_conversation_id
  returning g.updated_at into v_updated_at;
  perform private.log_group_action(p_conversation_id, v_me, null, 'update');
  perform private.touch_group_members(p_conversation_id, v_me);
  return v_updated_at;
end
$$;

-- Mute/archive are the caller's own participant state; null keeps the
-- current value. (The direct table update grant still works too; this is
-- the one contract the group UI needs.)
create or replace function public.set_group_preferences(
  p_conversation_id uuid,
  p_muted boolean default null,
  p_archived boolean default null
)
returns table (muted boolean, archived boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null
     or private.group_role(p_conversation_id, v_me) is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  return query
    update public.conversation_participants as p
       set muted = coalesce(p_muted, p.muted),
           archived = coalesce(p_archived, p.archived)
     where p.conversation_id = p_conversation_id and p.user_id = v_me
    returning p.muted, p.archived;
end
$$;

-- ---------------------------------------------------------------- group reads
create or replace function public.get_group(p_conversation_id uuid)
returns table (
  conversation_id uuid,
  title text,
  description text,
  created_by uuid,
  created_at timestamptz,
  updated_at timestamptz,
  member_count integer,
  member_limit integer,
  my_role text,
  muted boolean,
  archived boolean,
  unread_count bigint,
  last_message_id uuid,
  last_activity_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or private.group_role(p_conversation_id, v_me) is null then
    return;
  end if;
  return query
    select c.id, g.title, g.description, g.created_by, g.created_at,
           g.updated_at,
           (select count(*)::integer
            from public.conversation_participants as p
            where p.conversation_id = c.id and p.left_at is null),
           64, mine.role, mine.muted, mine.archived,
           private.unread_count(c.id, v_me, mine.last_read_message_id),
           c.last_message_id, c.last_activity_at
    from public.conversations as c
    join public.groups as g on g.conversation_id = c.id
    join public.conversation_participants as mine
      on mine.conversation_id = c.id and mine.user_id = v_me
     and mine.left_at is null
    where c.id = p_conversation_id and c.kind = 'group';
end
$$;

-- At most 64 active members, so one bounded page is the whole list.
-- No other member's muted/archived/last_read, no former members.
create or replace function public.list_group_members(p_conversation_id uuid)
returns table (
  user_id uuid,
  username text,
  display_name text,
  role text,
  joined_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or private.group_role(p_conversation_id, auth.uid()) is null then
    return;
  end if;
  return query
    select p.user_id, profile.username, profile.display_name, p.role,
           p.joined_at
    from public.conversation_participants as p
    join public.profiles as profile on profile.user_id = p.user_id
    where p.conversation_id = p_conversation_id and p.left_at is null
    order by case p.role when 'owner' then 0 when 'admin' then 1 else 2 end,
             profile.display_name, profile.username
    limit 64;
end
$$;

-- The unified inbox the new UI lists: direct and group rows in one
-- cursor page, so pagination never merges two lists client-side.
-- list_direct_conversations is untouched and still cannot return a group
-- (its other-profile join needs the direct pair). Direct rows carry
-- other_* and null group fields; group rows the reverse. Media last
-- messages keep their display body; unread is counted to 1000.
create or replace function public.list_conversations_v2(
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
begin
  if v_me is null
     or ((p_cursor_activity is null) <> (p_cursor_id is null)) then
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
           mine.muted, mine.archived,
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
      and (p_cursor_activity is null
           or (c.last_activity_at, c.id) < (p_cursor_activity, p_cursor_id))
    order by c.last_activity_at desc, c.id desc
    limit v_limit;
end
$$;

-- Text only in this slice. Same cursor and 40-row bound as direct, plus
-- the sender's profile (a former member's history keeps its name, with
-- sender_is_member false), tombstones, the quoted live body, my star,
-- and reactions as an at-most-8 summary plus my own -- never 64 reaction
-- rows per message. Messages I hid are absent.
create or replace function public.get_group_messages(
  p_conversation_id uuid,
  p_cursor_created timestamptz default null,
  p_cursor_id uuid default null,
  p_limit integer default 40
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  sender_username text,
  sender_display_name text,
  sender_is_member boolean,
  client_message_id uuid,
  body text,
  created_at timestamptz,
  edited_at timestamptz,
  deleted_at timestamptz,
  reply_to_message_id uuid,
  reply_sender_id uuid,
  reply_sender_display_name text,
  reply_body text,
  starred boolean,
  reaction_summary jsonb,
  my_reaction text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or private.group_role(p_conversation_id, v_me) is null
     or ((p_cursor_created is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query
    select m.id, m.conversation_id, m.sender_id,
           sender.username, sender.display_name,
           exists (select 1 from public.conversation_participants as p
                   where p.conversation_id = m.conversation_id
                     and p.user_id = m.sender_id and p.left_at is null),
           m.client_message_id, m.body, m.created_at, m.edited_at,
           m.deleted_at, m.reply_to_message_id, quoted.sender_id,
           quoted_sender.display_name,
           case when quoted.deleted_at is null then quoted.body end,
           exists (select 1 from public.starred_messages as s
                   where s.user_id = v_me and s.message_id = m.id),
           coalesce(reaction.items, '[]'::jsonb),
           (select r.emoji from public.message_reactions as r
            where r.message_id = m.id and r.user_id = v_me)
    from public.messages as m
    join public.profiles as sender on sender.user_id = m.sender_id
    left join public.messages as quoted on quoted.id = m.reply_to_message_id
    left join public.profiles as quoted_sender
      on quoted_sender.user_id = quoted.sender_id
    left join lateral (
      select jsonb_agg(jsonb_build_object(
               'emoji', counts.emoji, 'count', counts.total)
             order by counts.total desc, counts.emoji) as items
      from (
        select r.emoji, count(*) as total
        from public.message_reactions as r
        where r.message_id = m.id
        group by r.emoji
      ) as counts
    ) as reaction on true
    where m.conversation_id = p_conversation_id
      and m.kind = 'text'
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
      and (p_cursor_created is null
           or (m.created_at, m.id) < (p_cursor_created, p_cursor_id))
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 40), 1), 40);
end
$$;

-- Derived from participant last_read pointers when asked; there is no
-- per-message receipt row and mark-read fans nothing out. read_by_count
-- is active members other than the last sender whose pointer reached
-- the last message; reader_total is that denominator. Counts only --
-- never who read what.
create or replace function public.get_group_read_summary(
  p_conversation_id uuid
)
returns table (
  conversation_id uuid,
  member_count integer,
  last_message_id uuid,
  last_message_sender_id uuid,
  read_by_count integer,
  reader_total integer,
  my_last_read_message_id uuid,
  unread_count bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or private.group_role(p_conversation_id, v_me) is null then
    return;
  end if;
  return query
    select c.id,
           (select count(*)::integer
            from public.conversation_participants as p
            where p.conversation_id = c.id and p.left_at is null),
           last_message.id, last_message.sender_id,
           case when last_message.id is null then 0 else
             (select count(*)::integer
              from public.conversation_participants as p
              join public.messages as read_message
                on read_message.id = p.last_read_message_id
              where p.conversation_id = c.id and p.left_at is null
                and p.user_id <> last_message.sender_id
                and (read_message.created_at, read_message.id)
                    >= (last_message.created_at, last_message.id))
           end,
           case when last_message.id is null then 0 else
             (select count(*)::integer
              from public.conversation_participants as p
              where p.conversation_id = c.id and p.left_at is null
                and p.user_id <> last_message.sender_id)
           end,
           mine.last_read_message_id,
           private.unread_count(c.id, v_me, mine.last_read_message_id)
    from public.conversations as c
    join public.conversation_participants as mine
      on mine.conversation_id = c.id and mine.user_id = v_me
     and mine.left_at is null
    left join public.messages as last_message
      on last_message.id = c.last_message_id
    where c.id = p_conversation_id and c.kind = 'group';
end
$$;

create or replace function public.get_group_pinned_message(
  p_conversation_id uuid
)
returns table (
  message_id uuid,
  sender_id uuid,
  sender_display_name text,
  body text,
  created_at timestamptz,
  pinned_by uuid,
  pinned_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or private.group_role(p_conversation_id, auth.uid()) is null then
    return;
  end if;
  return query
    select m.id, m.sender_id, sender.display_name, m.body, m.created_at,
           p.pinned_by, p.pinned_at
    from public.pinned_messages as p
    join public.messages as m on m.id = p.message_id
    join public.profiles as sender on sender.user_id = m.sender_id
    where p.conversation_id = p_conversation_id
      and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = auth.uid() and h.message_id = m.id);
end
$$;

-- ------------------------------------------------------------- message RPCs
create or replace function public.send_group_message(
  p_conversation_id uuid,
  p_client_message_id uuid,
  p_body text,
  p_reply_to_message_id uuid default null
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  client_message_id uuid,
  body text,
  created_at timestamptz,
  reply_to_message_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_existing public.messages%rowtype;
  v_inserted public.messages%rowtype;
begin
  if v_me is null or p_conversation_id is null or p_client_message_id is null
     or char_length(btrim(coalesce(p_body, ''))) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'invalid_message';
  end if;
  -- Active member before the idempotent return: a former member's retry
  -- must not hand the body back.
  if private.group_role(p_conversation_id, v_me) is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;

  select * into v_existing
  from public.messages as m
  where m.sender_id = v_me and m.client_message_id = p_client_message_id;
  if found then
    if v_existing.conversation_id <> p_conversation_id
       or v_existing.reply_to_message_id
            is distinct from p_reply_to_message_id then
      raise exception using errcode = '22023', message = 'invalid_message';
    end if;
    return query select v_existing.id, v_existing.conversation_id,
      v_existing.sender_id, v_existing.client_message_id,
      v_existing.body, v_existing.created_at,
      v_existing.reply_to_message_id;
    return;
  end if;

  if p_reply_to_message_id is not null and not exists (
    select 1 from public.messages as target
    where target.conversation_id = p_conversation_id
      and target.id = p_reply_to_message_id
      and target.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = target.id)
  ) then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;

  -- Fan-out caps: one group message is up to 63 inbox deliveries.
  if (select count(*) from public.messages as m
      where m.sender_id = v_me
        and m.created_at > now() - interval '1 minute') >= 60
     or (select count(*) from public.messages as m
      where m.conversation_id = p_conversation_id and m.sender_id = v_me
        and m.created_at > now() - interval '1 minute') >= 20
     or (select count(*) from public.messages as m
      where m.conversation_id = p_conversation_id
        and m.created_at > now() - interval '1 minute') >= 60 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;

  insert into public.messages
    (conversation_id, sender_id, client_message_id, body,
     reply_to_message_id)
  values (p_conversation_id, v_me, p_client_message_id, btrim(p_body),
          p_reply_to_message_id)
  on conflict on constraint messages_sender_client_unique do nothing
  returning * into v_inserted;

  if v_inserted.id is null then
    select * into v_inserted
    from public.messages as m
    where m.sender_id = v_me and m.client_message_id = p_client_message_id;
    return query select v_inserted.id, v_inserted.conversation_id,
      v_inserted.sender_id, v_inserted.client_message_id,
      v_inserted.body, v_inserted.created_at,
      v_inserted.reply_to_message_id;
    return;
  end if;

  update public.conversations
     set last_message_id = v_inserted.id,
         last_activity_at = greatest(last_activity_at, v_inserted.created_at)
   where conversations.id = p_conversation_id;
  perform private.touch_group_members(p_conversation_id, v_me);

  return query select v_inserted.id, v_inserted.conversation_id,
    v_inserted.sender_id, v_inserted.client_message_id,
    v_inserted.body, v_inserted.created_at, v_inserted.reply_to_message_id;
end
$$;

create or replace function public.edit_group_message(
  p_conversation_id uuid,
  p_message_id uuid,
  p_body text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_message public.messages%rowtype;
  v_edited_at timestamptz;
begin
  if char_length(btrim(coalesce(p_body, ''))) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'invalid_message';
  end if;
  select * into v_message from public.messages as m
  where m.conversation_id = p_conversation_id and m.id = p_message_id;
  -- Own live text only; admins moderate by deleting, never by rewriting.
  if v_me is null
     or private.group_role(p_conversation_id, v_me) is null
     or v_message.id is null or v_message.sender_id <> v_me
     or v_message.deleted_at is not null or v_message.kind <> 'text' then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if v_message.created_at <= now() - interval '15 minutes' then
    raise exception using errcode = '22023', message = 'edit_window_expired';
  end if;

  update public.messages as m
     set body = btrim(p_body), edited_at = now()
   where m.id = p_message_id
  returning m.edited_at into v_edited_at;
  perform private.touch_group_members(p_conversation_id, v_me);
  return v_edited_at;
end
$$;

create or replace function public.delete_group_message_for_everyone(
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
  v_role text := private.group_role(p_conversation_id, auth.uid());
  v_message public.messages%rowtype;
begin
  select * into v_message from public.messages as m
  where m.conversation_id = p_conversation_id and m.id = p_message_id;
  if v_me is null or v_role is null or v_message.id is null
     or (v_message.sender_id <> v_me and v_role = 'member') then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if v_message.deleted_at is not null then
    return true;  -- idempotent retry of a tombstone you may make
  end if;
  -- Sender window 2 days; owner/admin moderation has no window.
  if v_role = 'member'
     and v_message.created_at <= now() - interval '2 days' then
    raise exception using errcode = '22023', message = 'delete_window_expired';
  end if;

  update public.messages as m
     set body = '', deleted_at = now(), reply_to_message_id = null
   where m.id = p_message_id;
  delete from public.message_reactions as r where r.message_id = p_message_id;
  delete from public.starred_messages as s where s.message_id = p_message_id;
  delete from public.pinned_messages as p
   where p.conversation_id = p_conversation_id and p.message_id = p_message_id;
  perform private.touch_group_members(p_conversation_id, v_me);
  return true;
end
$$;

create or replace function public.delete_group_message_for_me(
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
begin
  if v_me is null or private.group_role(p_conversation_id, v_me) is null
     or not exists (
       select 1 from public.messages as m
       where m.conversation_id = p_conversation_id and m.id = p_message_id) then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  insert into public.hidden_messages (user_id, conversation_id, message_id)
  values (v_me, p_conversation_id, p_message_id)
  on conflict (user_id, message_id) do nothing;
  return true;
end
$$;

-- Same fixed allowlist as direct. The minute cap counts my reaction rows
-- touched in this group; a remove/re-add toggle can undercount it, which
-- is stated rather than hidden -- each change still fans out at most 63
-- coalesced inbox rows, and a hard toggle-proof cap needs an event row
-- per reaction, a measured decision if abuse shows up.
create or replace function public.set_group_message_reaction(
  p_conversation_id uuid,
  p_message_id uuid,
  p_emoji text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if p_emoji is null or p_emoji not in
       ('👍', '❤️', '😂', '😮', '😢', '😡', '🙏', '🔥') then
    raise exception using errcode = '22023', message = 'invalid_reaction';
  end if;
  if v_me is null or private.group_role(p_conversation_id, v_me) is null
     or not exists (
       select 1 from public.messages as m
       where m.conversation_id = p_conversation_id
         and m.id = p_message_id and m.deleted_at is null
         and not exists (
           select 1 from public.hidden_messages as h
           where h.user_id = v_me and h.message_id = m.id)) then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if (select count(*) from public.message_reactions as r
      where r.conversation_id = p_conversation_id and r.user_id = v_me
        and r.updated_at > now() - interval '1 minute') >= 30 then
    raise exception using errcode = '54000', message = 'rate_limited';
  end if;

  insert into public.message_reactions
    (conversation_id, message_id, user_id, emoji)
  values (p_conversation_id, p_message_id, v_me, p_emoji)
  on conflict (message_id, user_id) do update
    set emoji = excluded.emoji, updated_at = now()
    where public.message_reactions.emoji <> excluded.emoji;
  if found then
    perform private.touch_group_members(p_conversation_id, v_me);
  end if;
  return true;
end
$$;

create or replace function public.remove_group_message_reaction(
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
  v_changed integer;
begin
  if v_me is null or private.group_role(p_conversation_id, v_me) is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  delete from public.message_reactions as r
   where r.conversation_id = p_conversation_id
     and r.message_id = p_message_id and r.user_id = v_me;
  get diagnostics v_changed = row_count;
  if v_changed > 0 then
    perform private.touch_group_members(p_conversation_id, v_me);
  end if;
  return v_changed > 0;
end
$$;

create or replace function public.set_group_message_starred(
  p_conversation_id uuid,
  p_message_id uuid,
  p_starred boolean
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or p_starred is null
     or private.group_role(p_conversation_id, v_me) is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if p_starred then
    if not exists (
      select 1 from public.messages as m
      where m.conversation_id = p_conversation_id
        and m.id = p_message_id and m.deleted_at is null) then
      raise exception using errcode = '42501', message = 'message_unavailable';
    end if;
    insert into public.starred_messages (user_id, conversation_id, message_id)
    values (v_me, p_conversation_id, p_message_id)
    on conflict (user_id, message_id) do nothing;
  else
    delete from public.starred_messages as s
     where s.user_id = v_me and s.message_id = p_message_id;
  end if;
  return p_starred;
end
$$;

-- One pin per group, owner/admin only (a member pin war is a fan-out
-- button). Unpin likewise.
create or replace function public.pin_group_message(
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
  v_role text := private.group_role(p_conversation_id, auth.uid());
begin
  if v_me is null or v_role is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  if v_role = 'member' then
    raise exception using errcode = '42501', message = 'group_forbidden';
  end if;
  if not exists (
    select 1 from public.messages as m
    where m.conversation_id = p_conversation_id
      and m.id = p_message_id and m.deleted_at is null) then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  insert into public.pinned_messages (conversation_id, message_id, pinned_by)
  values (p_conversation_id, p_message_id, v_me)
  on conflict (conversation_id) do update
    set message_id = excluded.message_id,
        pinned_by = excluded.pinned_by, pinned_at = now();
  perform private.touch_group_members(p_conversation_id, v_me);
  return true;
end
$$;

create or replace function public.unpin_group_message(p_conversation_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_role text := private.group_role(p_conversation_id, auth.uid());
  v_changed integer;
begin
  if v_me is null or v_role is null then
    raise exception using errcode = '42501', message = 'group_unavailable';
  end if;
  if v_role = 'member' then
    raise exception using errcode = '42501', message = 'group_forbidden';
  end if;
  delete from public.pinned_messages as p
   where p.conversation_id = p_conversation_id;
  get diagnostics v_changed = row_count;
  if v_changed > 0 then
    perform private.touch_group_members(p_conversation_id, v_me);
  end if;
  return v_changed > 0;
end
$$;

-- ------------------------------------------- older reads, active-only now
-- Same signatures and return types as the media-era versions; the only
-- changes are the active-participant check and, for mark-read, that a
-- group read fans nothing out. Search and stars now cover active groups
-- as a consequence, which is the wanted behaviour, stated.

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
     and p.left_at is null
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

  -- Direct keeps its one read signal; a group read signals nobody.
  select case when c.direct_user_low = v_me
              then c.direct_user_high else c.direct_user_low end
    into v_other
  from public.conversations as c
  where c.id = p_conversation_id and c.kind = 'direct';
  if v_other is not null then
    perform private.touch_inbox(v_other, p_conversation_id, 'read');
  end if;
  return true;
end
$$;

-- Direct only: group read state is the count summary above, never a list
-- of other members' pointers.
create or replace function public.get_conversation_read_state(p_conversation_id uuid)
returns table (other_last_read_message_id uuid, other_last_read_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not private.is_participant(p_conversation_id)
     or not exists (
       select 1 from public.conversations as c
       where c.id = p_conversation_id and c.kind = 'direct') then
    return;
  end if;
  return query
    select p.last_read_message_id, p.last_read_at
    from public.conversation_participants as p
    where p.conversation_id = p_conversation_id
      and p.user_id <> auth.uid()
      and p.left_at is null;
end
$$;

create or replace function public.list_starred_messages(
  p_limit integer default 30
)
returns table (
  conversation_id uuid,
  message_id uuid,
  sender_id uuid,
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
    select s.conversation_id, m.id, m.sender_id,
           private.message_display_body(m.kind, m.body, a.original_name,
                                        m.deleted_at),
           m.created_at, s.created_at
    from public.starred_messages as s
    join public.messages as m on m.id = s.message_id
    join public.conversation_participants as mine
      on mine.conversation_id = s.conversation_id and mine.user_id = v_me
     and mine.left_at is null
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

create or replace function public.search_messages(
  p_query text,
  p_conversation_id uuid default null,
  p_limit integer default 20
)
returns table (
  conversation_id uuid,
  message_id uuid,
  sender_id uuid,
  body text,
  created_at timestamptz
)
language plpgsql
stable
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
  return query
    select m.conversation_id, m.id, m.sender_id,
           private.message_display_body(m.kind, m.body, a.original_name,
                                        m.deleted_at),
           m.created_at
    from public.conversation_participants as mine
    join public.messages as m on m.conversation_id = mine.conversation_id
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

-- Direct media stays direct-only; the participant half is active-only as
-- defence in depth (direct rows never leave, groups have no attachments).
create or replace function private.can_read_direct_media(
  p_bucket_id text,
  p_name text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_bucket_id = 'mesup-direct-media' and exists (
    select 1 from public.message_attachments as a
    where p_name in (a.object_path, a.thumbnail_path)
      and (
        (a.state = 'ready'
         and exists (
           select 1 from public.messages as m
           where m.id = a.message_id and m.deleted_at is null)
         and exists (
           select 1 from public.conversation_participants as p
           where p.conversation_id = a.conversation_id
             and p.user_id = auth.uid()
             and p.left_at is null)
         and not exists (
           select 1 from public.hidden_messages as h
           where h.user_id = auth.uid() and h.message_id = a.message_id))
        or (a.uploader_id = auth.uid()
            and a.state in ('pending', 'cancelled', 'deleted'))
      )
  )
$$;

-- -------------------------------------------------------------------- grants
-- Replaced functions keep their existing grants; only the new RPCs need
-- these. Note a member calling an old direct read on their own group can
-- see their own group text through is_participant -- no leak, but the UI
-- contract is the group RPCs; list_direct_conversations never returns a
-- group, and every direct WRITE stays pair-checked and group-proof.
revoke all on function public.create_group(text, uuid, text, uuid[])
  from public, anon;
revoke all on function public.add_group_members(uuid, uuid[]) from public, anon;
revoke all on function public.remove_group_member(uuid, uuid) from public, anon;
revoke all on function public.set_group_member_role(uuid, uuid, text)
  from public, anon;
revoke all on function public.transfer_group_ownership(uuid, uuid)
  from public, anon;
revoke all on function public.leave_group(uuid) from public, anon;
revoke all on function public.update_group(uuid, text, text) from public, anon;
revoke all on function public.set_group_preferences(uuid, boolean, boolean)
  from public, anon;
revoke all on function public.get_group(uuid) from public, anon;
revoke all on function public.list_group_members(uuid) from public, anon;
revoke all on function public.list_conversations_v2(timestamptz, uuid, integer)
  from public, anon;
revoke all on function public.get_group_messages(uuid, timestamptz, uuid, integer)
  from public, anon;
revoke all on function public.get_group_read_summary(uuid) from public, anon;
revoke all on function public.get_group_pinned_message(uuid) from public, anon;
revoke all on function public.send_group_message(uuid, uuid, text, uuid)
  from public, anon;
revoke all on function public.edit_group_message(uuid, uuid, text)
  from public, anon;
revoke all on function public.delete_group_message_for_everyone(uuid, uuid)
  from public, anon;
revoke all on function public.delete_group_message_for_me(uuid, uuid)
  from public, anon;
revoke all on function public.set_group_message_reaction(uuid, uuid, text)
  from public, anon;
revoke all on function public.remove_group_message_reaction(uuid, uuid)
  from public, anon;
revoke all on function public.set_group_message_starred(uuid, uuid, boolean)
  from public, anon;
revoke all on function public.pin_group_message(uuid, uuid) from public, anon;
revoke all on function public.unpin_group_message(uuid) from public, anon;

grant execute on function public.create_group(text, uuid, text, uuid[])
  to authenticated;
grant execute on function public.add_group_members(uuid, uuid[])
  to authenticated;
grant execute on function public.remove_group_member(uuid, uuid)
  to authenticated;
grant execute on function public.set_group_member_role(uuid, uuid, text)
  to authenticated;
grant execute on function public.transfer_group_ownership(uuid, uuid)
  to authenticated;
grant execute on function public.leave_group(uuid) to authenticated;
grant execute on function public.update_group(uuid, text, text)
  to authenticated;
grant execute on function public.set_group_preferences(uuid, boolean, boolean)
  to authenticated;
grant execute on function public.get_group(uuid) to authenticated;
grant execute on function public.list_group_members(uuid) to authenticated;
grant execute on function public.list_conversations_v2(timestamptz, uuid, integer)
  to authenticated;
grant execute on function public.get_group_messages(uuid, timestamptz, uuid, integer)
  to authenticated;
grant execute on function public.get_group_read_summary(uuid) to authenticated;
grant execute on function public.get_group_pinned_message(uuid) to authenticated;
grant execute on function public.send_group_message(uuid, uuid, text, uuid)
  to authenticated;
grant execute on function public.edit_group_message(uuid, uuid, text)
  to authenticated;
grant execute on function public.delete_group_message_for_everyone(uuid, uuid)
  to authenticated;
grant execute on function public.delete_group_message_for_me(uuid, uuid)
  to authenticated;
grant execute on function public.set_group_message_reaction(uuid, uuid, text)
  to authenticated;
grant execute on function public.remove_group_message_reaction(uuid, uuid)
  to authenticated;
grant execute on function public.set_group_message_starred(uuid, uuid, boolean)
  to authenticated;
grant execute on function public.pin_group_message(uuid, uuid) to authenticated;
grant execute on function public.unpin_group_message(uuid) to authenticated;

-- No Realtime publication change on purpose: a group message is a
-- messages INSERT (open-chat filter) plus coalesced user_inbox rows.
-- groups, group_action_events and participants are never published, so
-- membership changes reach clients as an inbox signal + one bounded
-- refetch. Typing stays an open-conversation Broadcast, at most one
-- event per two seconds, and in a 64-member group the client should
-- show it only for the open chat -- never presence for the roster.

-- MesUp message tools: quoted reply, reactions, edit, delete for
-- everyone / for me, stars, one pin per direct conversation, forward to
-- an existing direct conversation, and bounded message search.
--
-- Executed 2026-12-13 on real local Postgres via PGlite (17.5 and 19.0):
-- local_harness + Phase 3 + this file + message_tools_test.sql +
-- phase3_direct_chat_test.sql, all passed (10 product tables, all RLS,
-- 15 policies, publication still messages + user_inbox only). That proves
-- SQL/RLS/RPC behaviour, NOT live Supabase Auth/Realtime delivery.
-- NOT applied remotely. Apply only to mesup-dev following
-- docs/message-tools-apply.md, after the Phase 3 migration
-- (20261213145500_phase3_direct_chat.sql) and its prechecks.
--
-- Compatibility, deliberately:
-- - No existing function is replaced, dropped, or given new parameters.
--   The deployed frontend keeps calling send_direct_message /
--   get_direct_messages / list_direct_conversations exactly as before.
--   Reply and forward are NEW functions that delegate to
--   send_direct_message, so membership, block, rate-limit and idempotent
--   retry rules stay in one place. (Replacing a Postgres function to add
--   parameters or OUT columns can create an overload PostgREST resolves
--   ambiguously, or fail outright when the return type changes.)
-- - Old get_direct_messages already filters deleted_at, so a tombstone
--   (body = '') never reaches the old parser, which requires a non-empty
--   body; list_direct_conversations may return last_message_body = '',
--   which the old gateway already maps to null. Old code simply does not
--   see replies/reactions/stars/pins/hidden state; the new UI must read
--   get_direct_messages_v2 before offering any of these tools.
--
-- Architecture rules carried over from Phase 3:
-- - Browser -> Supabase RLS/RPC directly: zero Worker requests, no polling.
-- - Default deny: RLS on every new table, no anon grants, no direct client
--   writes; writes are small security-definer RPCs with a fixed empty
--   search_path, auth.uid() checks, participant/block checks, bounded
--   inputs and limits.
-- - Realtime: new tables are NOT added to the publication. Supabase
--   Realtime cannot apply RLS to DELETE payloads the way it can to
--   INSERT/UPDATE (a delete carries only the replica-identity columns),
--   and UPDATE payloads on messages would invite trusting row bodies from
--   the wire. Instead every shared change (edit, delete, reaction, pin)
--   touches the other participant's existing coalesced user_inbox row with
--   event_kind = 'message' -- a kind the deployed frontend already handles
--   -- and the client refetches one bounded page. Private changes (star,
--   hide for me) touch nothing.
-- - No end-to-end encryption claim: bodies are stored in Postgres, and a
--   delete-for-everyone clears the live row, not backups or the other
--   person's screenshots.

-- ---------------------------------------------------------- message columns
alter table public.messages
  add column reply_to_message_id uuid,
  add column edited_at timestamptz,
  add column forwarded boolean not null default false;

-- Composite FK: a reply can only point at a message in the SAME
-- conversation, as a database constraint above the RPC check.
alter table public.messages
  add constraint messages_reply_same_conversation_fk
  foreign key (conversation_id, reply_to_message_id)
  references public.messages (conversation_id, id)
  on delete set null (reply_to_message_id);

alter table public.messages
  add constraint messages_reply_not_self
    check (reply_to_message_id is null or reply_to_message_id <> id),
  add constraint messages_edited_after_created
    check (edited_at is null or edited_at >= created_at);

-- Phase 3 required 1..4000 non-blank characters always. A tombstone must
-- be able to clear the body, so swap that one check for: live rows keep
-- the exact Phase 3 bound, deleted rows must have an empty body.
-- (The apply doc prechecks that the auto-generated name really is
-- messages_body_check and stops otherwise.)
alter table public.messages drop constraint messages_body_check;
alter table public.messages
  add constraint messages_body_check check (
    (deleted_at is null and char_length(btrim(body)) between 1 and 4000)
    or (deleted_at is not null and body = '')
  );

create index messages_reply_to_idx
  on public.messages (reply_to_message_id)
  where reply_to_message_id is not null;

-- ------------------------------------------------------------------- tables
-- One reaction per user per message; changing your mind updates the row.
-- The emoji set is a fixed allowlist, so a reaction can never smuggle
-- arbitrary text. Composite FKs prove same-conversation membership.
create table public.message_reactions (
  conversation_id uuid not null,
  message_id uuid not null,
  user_id uuid not null,
  emoji text not null check (emoji in
    ('👍', '❤️', '😂', '😮', '😢', '😡', '🙏', '🔥')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (message_id, user_id),
  foreign key (conversation_id, message_id)
    references public.messages (conversation_id, id) on delete cascade,
  foreign key (conversation_id, user_id)
    references public.conversation_participants (conversation_id, user_id)
    on delete cascade
);

create index message_reactions_conversation_idx
  on public.message_reactions (conversation_id, message_id);

create table public.starred_messages (
  user_id uuid not null,
  conversation_id uuid not null,
  message_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (user_id, message_id),
  foreign key (conversation_id, message_id)
    references public.messages (conversation_id, id) on delete cascade,
  foreign key (conversation_id, user_id)
    references public.conversation_participants (conversation_id, user_id)
    on delete cascade
);

create index starred_messages_user_recent_idx
  on public.starred_messages (user_id, created_at desc, message_id desc);

-- "Delete for me": a private hide, never visible to the other person.
create table public.hidden_messages (
  user_id uuid not null,
  conversation_id uuid not null,
  message_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (user_id, message_id),
  foreign key (conversation_id, message_id)
    references public.messages (conversation_id, id) on delete cascade,
  foreign key (conversation_id, user_id)
    references public.conversation_participants (conversation_id, user_id)
    on delete cascade
);

-- At most one pinned message per direct conversation (the primary key).
create table public.pinned_messages (
  conversation_id uuid primary key,
  message_id uuid not null,
  pinned_by uuid not null,
  pinned_at timestamptz not null default now(),
  foreign key (conversation_id, message_id)
    references public.messages (conversation_id, id) on delete cascade,
  foreign key (conversation_id, pinned_by)
    references public.conversation_participants (conversation_id, user_id)
    on delete cascade
);

comment on table public.message_reactions is
  'One allowlisted reaction per user per message. RPC writes only.';
comment on table public.starred_messages is
  'Private stars. RPC writes only; never signalled to the other person.';
comment on table public.hidden_messages is
  'Private delete-for-me hides. RPC writes only.';
comment on table public.pinned_messages is
  'At most one pinned message per direct conversation. RPC writes only.';

-- ------------------------------------------------------------------ helpers
-- The other direct participant, or null when the caller is not one.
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
  where c.id = p_conversation_id and c.kind = 'direct'
$$;

create or replace function private.pair_blocked(p_a uuid, p_b uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_blocks as b
    where (b.blocker_id = p_a and b.blocked_id = p_b)
       or (b.blocker_id = p_b and b.blocked_id = p_a)
  )
$$;

revoke all on function private.direct_other_user(uuid, uuid)
  from public, anon, authenticated;
revoke all on function private.pair_blocked(uuid, uuid)
  from public, anon, authenticated;

-- --------------------------------------------------------------- RLS/grants
alter table public.message_reactions enable row level security;
alter table public.starred_messages enable row level security;
alter table public.hidden_messages enable row level security;
alter table public.pinned_messages enable row level security;

revoke all on table public.message_reactions from public, anon, authenticated;
revoke all on table public.starred_messages from public, anon, authenticated;
revoke all on table public.hidden_messages from public, anon, authenticated;
revoke all on table public.pinned_messages from public, anon, authenticated;

-- Select only, and only what the RPC reads already expose. All writes go
-- through the RPCs below, so there is no insert/update/delete grant.
grant select on table public.message_reactions to authenticated;
grant select on table public.starred_messages to authenticated;
grant select on table public.hidden_messages to authenticated;
grant select on table public.pinned_messages to authenticated;

create policy message_reactions_select_participant
  on public.message_reactions
  for select to authenticated
  using (private.is_participant(conversation_id));

create policy starred_messages_select_own on public.starred_messages
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy hidden_messages_select_own on public.hidden_messages
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy pinned_messages_select_participant on public.pinned_messages
  for select to authenticated
  using (private.is_participant(conversation_id));

-- ---------------------------------------------------------------------- RPCs
-- Shared error contract: 42501 'message_unavailable' covers not a
-- participant / no such message / blocked pair, with no detail about
-- which; 22023 covers malformed input and expired windows (the message
-- text names the window, which is the caller's own message anyway).

create or replace function public.send_direct_reply(
  p_conversation_id uuid,
  p_client_message_id uuid,
  p_body text,
  p_reply_to_message_id uuid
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
  v_sent record;
  v_changed integer;
begin
  if v_me is null or p_reply_to_message_id is null
     or private.direct_other_user(p_conversation_id, v_me) is null
     or not exists (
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

  -- Membership, block, rate limit, idempotency, summary and inbox signal
  -- all stay in the Phase 3 function.
  select * into v_sent from public.send_direct_message(
    p_conversation_id, p_client_message_id, p_body);

  update public.messages as m
     set reply_to_message_id = p_reply_to_message_id
   where m.id = v_sent.id
     and (m.reply_to_message_id is null
          or m.reply_to_message_id = p_reply_to_message_id);
  get diagnostics v_changed = row_count;
  if v_changed = 0 then
    -- Same client_message_id already used for a different reply.
    raise exception using errcode = '22023', message = 'invalid_message';
  end if;

  return query select v_sent.id, v_sent.conversation_id, v_sent.sender_id,
    v_sent.client_message_id, v_sent.body, v_sent.created_at,
    p_reply_to_message_id;
end
$$;

create or replace function public.forward_direct_message(
  p_source_conversation_id uuid,
  p_source_message_id uuid,
  p_target_conversation_id uuid,
  p_client_message_id uuid
)
returns table (
  id uuid,
  conversation_id uuid,
  sender_id uuid,
  client_message_id uuid,
  body text,
  created_at timestamptz,
  forwarded boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_body text;
  v_sent record;
begin
  -- Source must be a live message in a conversation the caller is in and
  -- has not hidden. Only its text travels: no original sender, no source
  -- conversation id, no reply pointer is stored on the copy.
  if v_me is null
     or private.direct_other_user(p_source_conversation_id, v_me) is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  select m.body into v_body
  from public.messages as m
  where m.conversation_id = p_source_conversation_id
    and m.id = p_source_message_id
    and m.deleted_at is null
    and not exists (
      select 1 from public.hidden_messages as h
      where h.user_id = v_me and h.message_id = m.id);
  if v_body is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;

  -- The target must already exist; send_direct_message enforces target
  -- membership, blocks, rate limit and idempotent retry.
  select * into v_sent from public.send_direct_message(
    p_target_conversation_id, p_client_message_id, v_body);
  update public.messages as m set forwarded = true where m.id = v_sent.id;

  return query select v_sent.id, v_sent.conversation_id, v_sent.sender_id,
    v_sent.client_message_id, v_sent.body, v_sent.created_at, true;
end
$$;

create or replace function public.edit_direct_message(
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
  v_other uuid;
  v_message public.messages%rowtype;
  v_edited_at timestamptz;
begin
  if char_length(btrim(coalesce(p_body, ''))) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'invalid_message';
  end if;
  v_other := private.direct_other_user(p_conversation_id, v_me);
  select * into v_message from public.messages as m
  where m.conversation_id = p_conversation_id and m.id = p_message_id;
  -- Own, live messages only. A block does not stop fixing or removing
  -- your own words; it stops new contact (send/reply/forward/reaction).
  if v_me is null or v_other is null or v_message.id is null
     or v_message.sender_id <> v_me or v_message.deleted_at is not null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if v_message.created_at <= now() - interval '15 minutes' then
    raise exception using errcode = '22023', message = 'edit_window_expired';
  end if;

  update public.messages as m
     set body = btrim(p_body), edited_at = now()
   where m.id = p_message_id
  returning m.edited_at into v_edited_at;
  perform private.touch_inbox(v_other, p_conversation_id, 'message');
  return v_edited_at;
end
$$;

create or replace function public.delete_message_for_everyone(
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
  v_message public.messages%rowtype;
begin
  v_other := private.direct_other_user(p_conversation_id, v_me);
  select * into v_message from public.messages as m
  where m.conversation_id = p_conversation_id and m.id = p_message_id;
  if v_me is null or v_other is null or v_message.id is null
     or v_message.sender_id <> v_me then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  if v_message.deleted_at is not null then
    return true;  -- idempotent retry of your own tombstone
  end if;
  if v_message.created_at <= now() - interval '2 days' then
    raise exception using errcode = '22023', message = 'delete_window_expired';
  end if;

  -- Tombstone, not a row delete: cursors, read pointers and reply
  -- pointers stay valid, the body is gone from the live table.
  update public.messages as m
     set body = '', deleted_at = now(), reply_to_message_id = null
   where m.id = p_message_id;
  delete from public.message_reactions as r where r.message_id = p_message_id;
  delete from public.starred_messages as s where s.message_id = p_message_id;
  delete from public.pinned_messages as p
   where p.conversation_id = p_conversation_id and p.message_id = p_message_id;
  perform private.touch_inbox(v_other, p_conversation_id, 'message');
  return true;
end
$$;

create or replace function public.delete_message_for_me(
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
  if v_me is null
     or private.direct_other_user(p_conversation_id, v_me) is null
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

create or replace function public.set_message_reaction(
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
  v_other uuid;
begin
  if p_emoji is null or p_emoji not in
       ('👍', '❤️', '😂', '😮', '😢', '😡', '🙏', '🔥') then
    raise exception using errcode = '22023', message = 'invalid_reaction';
  end if;
  v_other := private.direct_other_user(p_conversation_id, v_me);
  if v_me is null or v_other is null
     or private.pair_blocked(v_me, v_other)
     or not exists (
       select 1 from public.messages as m
       where m.conversation_id = p_conversation_id
         and m.id = p_message_id and m.deleted_at is null
         and not exists (
           select 1 from public.hidden_messages as h
           where h.user_id = v_me and h.message_id = m.id)) then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;

  insert into public.message_reactions
    (conversation_id, message_id, user_id, emoji)
  values (p_conversation_id, p_message_id, v_me, p_emoji)
  on conflict (message_id, user_id) do update
    set emoji = excluded.emoji, updated_at = now()
    where public.message_reactions.emoji <> excluded.emoji;
  if found then
    perform private.touch_inbox(v_other, p_conversation_id, 'message');
  end if;
  return true;
end
$$;

create or replace function public.remove_message_reaction(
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
  v_other := private.direct_other_user(p_conversation_id, v_me);
  if v_me is null or v_other is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  delete from public.message_reactions as r
   where r.conversation_id = p_conversation_id
     and r.message_id = p_message_id and r.user_id = v_me;
  get diagnostics v_changed = row_count;
  if v_changed > 0 then
    perform private.touch_inbox(v_other, p_conversation_id, 'message');
  end if;
  return v_changed > 0;
end
$$;

create or replace function public.set_message_starred(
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
     or private.direct_other_user(p_conversation_id, v_me) is null then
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

create or replace function public.pin_direct_message(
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
begin
  v_other := private.direct_other_user(p_conversation_id, v_me);
  if v_me is null or v_other is null
     or private.pair_blocked(v_me, v_other)
     or not exists (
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
  perform private.touch_inbox(v_other, p_conversation_id, 'message');
  return true;
end
$$;

create or replace function public.unpin_direct_message(p_conversation_id uuid)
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
  v_other := private.direct_other_user(p_conversation_id, v_me);
  if v_me is null or v_other is null then
    raise exception using errcode = '42501', message = 'message_unavailable';
  end if;
  delete from public.pinned_messages as p
   where p.conversation_id = p_conversation_id;
  get diagnostics v_changed = row_count;
  if v_changed > 0 then
    perform private.touch_inbox(v_other, p_conversation_id, 'message');
  end if;
  return v_changed > 0;
end
$$;

create or replace function public.get_pinned_direct_message(p_conversation_id uuid)
returns table (
  message_id uuid,
  sender_id uuid,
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
  if auth.uid() is null or not private.is_participant(p_conversation_id) then
    return;
  end if;
  return query
    select m.id, m.sender_id, m.body, m.created_at, p.pinned_by, p.pinned_at
    from public.pinned_messages as p
    join public.messages as m on m.id = p.message_id
    where p.conversation_id = p_conversation_id
      and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = auth.uid() and h.message_id = m.id);
end
$$;

-- The read the new UI uses. Same cursor and 40-row bound as Phase 3, plus
-- tombstones (body = '', deleted_at set), the quoted message's sender and
-- a body only while that message is live, the caller's star, and the at
-- most two reactions of a direct chat as one jsonb array -- one request,
-- no N+1. Messages the caller hid are absent.
create or replace function public.get_direct_messages_v2(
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
  created_at timestamptz,
  edited_at timestamptz,
  deleted_at timestamptz,
  forwarded boolean,
  reply_to_message_id uuid,
  reply_sender_id uuid,
  reply_body text,
  starred boolean,
  reactions jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null or not private.is_participant(p_conversation_id)
     or ((p_cursor_created is null) <> (p_cursor_id is null)) then
    return;
  end if;
  return query
    select m.id, m.sender_id, m.client_message_id, m.body, m.created_at,
           m.edited_at, m.deleted_at, m.forwarded, m.reply_to_message_id,
           quoted.sender_id,
           case when quoted.deleted_at is null then quoted.body end,
           exists (select 1 from public.starred_messages as s
                   where s.user_id = v_me and s.message_id = m.id),
           coalesce(reaction.items, '[]'::jsonb)
    from public.messages as m
    left join public.messages as quoted on quoted.id = m.reply_to_message_id
    left join lateral (
      select jsonb_agg(jsonb_build_object(
               'user_id', r.user_id, 'emoji', r.emoji)
             order by r.created_at, r.user_id) as items
      from public.message_reactions as r
      where r.message_id = m.id
    ) as reaction on true
    where m.conversation_id = p_conversation_id
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
      and (p_cursor_created is null
           or (m.created_at, m.id) < (p_cursor_created, p_cursor_id))
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 40), 1), 40);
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
    select s.conversation_id, m.id, m.sender_id, m.body, m.created_at,
           s.created_at
    from public.starred_messages as s
    join public.messages as m on m.id = s.message_id
    where s.user_id = v_me and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
    order by s.created_at desc, s.message_id desc
    limit least(greatest(coalesce(p_limit, 30), 1), 30);
end
$$;

-- Substring search over the caller's own conversations only, optionally
-- one conversation. position() instead of LIKE, so % and _ in the query
-- are literal text, never pattern. No trigram/full-text index yet: at
-- closed-beta volume the participant join bounds this, and an index is a
-- measured decision later, not a guess now. The client debounces and
-- never asks under two characters (docs/reliability-and-quotas.md); the
-- RPC enforces the same bound regardless.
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
    select m.conversation_id, m.id, m.sender_id, m.body, m.created_at
    from public.conversation_participants as mine
    join public.messages as m on m.conversation_id = mine.conversation_id
    where mine.user_id = v_me
      and (p_conversation_id is null
           or m.conversation_id = p_conversation_id)
      and m.deleted_at is null
      and not exists (
        select 1 from public.hidden_messages as h
        where h.user_id = v_me and h.message_id = m.id)
      and position(lower(v_query) in lower(m.body)) > 0
    order by m.created_at desc, m.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 20);
end
$$;

revoke all on function public.send_direct_reply(uuid, uuid, text, uuid)
  from public, anon;
revoke all on function public.forward_direct_message(uuid, uuid, uuid, uuid)
  from public, anon;
revoke all on function public.edit_direct_message(uuid, uuid, text)
  from public, anon;
revoke all on function public.delete_message_for_everyone(uuid, uuid)
  from public, anon;
revoke all on function public.delete_message_for_me(uuid, uuid)
  from public, anon;
revoke all on function public.set_message_reaction(uuid, uuid, text)
  from public, anon;
revoke all on function public.remove_message_reaction(uuid, uuid)
  from public, anon;
revoke all on function public.set_message_starred(uuid, uuid, boolean)
  from public, anon;
revoke all on function public.pin_direct_message(uuid, uuid) from public, anon;
revoke all on function public.unpin_direct_message(uuid) from public, anon;
revoke all on function public.get_pinned_direct_message(uuid) from public, anon;
revoke all on function public.get_direct_messages_v2(uuid, timestamptz, uuid, integer)
  from public, anon;
revoke all on function public.list_starred_messages(integer) from public, anon;
revoke all on function public.search_messages(text, uuid, integer)
  from public, anon;

grant execute on function public.send_direct_reply(uuid, uuid, text, uuid)
  to authenticated;
grant execute on function public.forward_direct_message(uuid, uuid, uuid, uuid)
  to authenticated;
grant execute on function public.edit_direct_message(uuid, uuid, text)
  to authenticated;
grant execute on function public.delete_message_for_everyone(uuid, uuid)
  to authenticated;
grant execute on function public.delete_message_for_me(uuid, uuid)
  to authenticated;
grant execute on function public.set_message_reaction(uuid, uuid, text)
  to authenticated;
grant execute on function public.remove_message_reaction(uuid, uuid)
  to authenticated;
grant execute on function public.set_message_starred(uuid, uuid, boolean)
  to authenticated;
grant execute on function public.pin_direct_message(uuid, uuid) to authenticated;
grant execute on function public.unpin_direct_message(uuid) to authenticated;
grant execute on function public.get_pinned_direct_message(uuid) to authenticated;
grant execute on function public.get_direct_messages_v2(uuid, timestamptz, uuid, integer)
  to authenticated;
grant execute on function public.list_starred_messages(integer) to authenticated;
grant execute on function public.search_messages(text, uuid, integer)
  to authenticated;

-- No publication change on purpose (see the header): shared changes ride
-- the existing user_inbox signal, and the client refetches a bounded page.

-- Phase 3 direct-chat SQL tests with fabricated users only.
--
-- EXECUTED 2026-12-13 on real Postgres via PGlite (PostgreSQL 17.5 and
-- 19.0, WASM, ephemeral /tmp tooling): local_harness.sql +
-- supabase/migrations/20261213145500_phase3_direct_chat.sql + this file,
-- all passed; also passed alongside the auth-spike migration+tests on 17.5.
-- That proves SQL/RLS/RPC behaviour on plain Postgres with a narrow
-- auth.uid() harness, NOT live Supabase Auth/Realtime delivery.
-- Never run local_harness.sql on Supabase. One transaction, rolls back.

begin;

insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222'),
  ('33333333-3333-4333-8333-333333333333');

insert into public.profiles (user_id, username, display_name) values
  ('11111111-1111-4111-8111-111111111111', 'alpha', 'Alpha'),
  ('22222222-2222-4222-8222-222222222222', 'beta', 'Beta'),
  ('33333333-3333-4333-8333-333333333333', 'gamma', 'Gamma');

create temp table phase3_state (conversation_id uuid, message_id uuid);
grant select, insert, update on phase3_state to authenticated;

-- A creates the direct chat and sends one idempotent message.
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_conversation uuid;
  v_again uuid;
  v_message uuid;
  v_retry uuid;
begin
  if (select count(*) from public.profiles) <> 1 then
    raise exception 'profiles must not be broadly listable';
  end if;
  if (select count(*) from public.search_profiles('be')) <> 1 then
    raise exception 'bounded username search should find beta';
  end if;
  if (select count(*) from public.search_profiles('b')) <> 0 then
    raise exception 'one-character search must return nothing';
  end if;

  v_conversation := public.create_direct_conversation(
    '22222222-2222-4222-8222-222222222222');
  v_again := public.create_direct_conversation(
    '22222222-2222-4222-8222-222222222222');
  if v_conversation <> v_again then
    raise exception 'direct conversation creation must be idempotent';
  end if;

  select id into v_message from public.send_direct_message(
    v_conversation, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ' hello ');
  select id into v_retry from public.send_direct_message(
    v_conversation, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ' hello ');
  if v_message <> v_retry
     or (select count(*) from public.messages) <> 1 then
    raise exception 'message retry duplicated a row';
  end if;

  begin
    insert into public.messages
      (conversation_id, sender_id, client_message_id, body)
    values (v_conversation, '11111111-1111-4111-8111-111111111111',
            'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'direct insert');
    raise exception 'direct client message insert was allowed';
  exception when insufficient_privilege then null;
  end;

  update public.profiles set display_name = 'Alpha Two'
   where user_id = '11111111-1111-4111-8111-111111111111';
  if (select display_name from public.profiles) <> 'Alpha Two' then
    raise exception 'own profile update should work';
  end if;
  update public.profiles set display_name = 'Hijack'
   where user_id = '22222222-2222-4222-8222-222222222222';
  if found then
    raise exception 'profile update leaked to another user';
  end if;
  if (select count(*) from public.user_inbox) <> 0 then
    raise exception 'sender must not see the other inbox row';
  end if;

  insert into phase3_state values (v_conversation, v_message);
end
$$;

-- B sees one unread, reads it once, and replies.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
declare
  v_conversation uuid;
  v_message uuid;
begin
  select conversation_id, message_id into v_conversation, v_message
  from phase3_state;
  if (select unread_count from public.list_direct_conversations()) <> 1 then
    raise exception 'B should have one unread message';
  end if;
  if (select count(*) from public.get_direct_messages(v_conversation)) <> 1 then
    raise exception 'B should read the direct message';
  end if;
  if not public.mark_conversation_read(v_conversation, v_message) then
    raise exception 'first read marker should change state';
  end if;
  if public.mark_conversation_read(v_conversation, v_message) then
    raise exception 'read marker must only move forward';
  end if;
  if (select event_kind from public.user_inbox) <> 'message' then
    raise exception 'B inbox should carry the message signal';
  end if;
  perform * from public.send_direct_message(
    v_conversation, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'reply');
  if (select other_last_read_message_id
      from public.get_conversation_read_state(v_conversation)) is not null then
    raise exception 'A has not read anything yet';
  end if;
end
$$;

-- C is a stranger even when given the conversation id.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';

do $$
declare
  v_conversation uuid;
begin
  select conversation_id into v_conversation from phase3_state;
  if (select count(*) from public.conversations) <> 0
     or (select count(*) from public.messages) <> 0
     or (select count(*) from public.get_direct_messages(v_conversation)) <> 0
     or (select count(*) from public.user_inbox) <> 0 then
    raise exception 'stranger can see a direct conversation';
  end if;
  begin
    perform * from public.send_direct_message(
      v_conversation, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'stranger');
    raise exception 'stranger send was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- A block stops later sends in either direction.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
insert into public.user_blocks (blocker_id, blocked_id) values
  ('22222222-2222-4222-8222-222222222222',
   '11111111-1111-4111-8111-111111111111');

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_conversation uuid;
begin
  select conversation_id into v_conversation from phase3_state;
  begin
    perform * from public.send_direct_message(
      v_conversation, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'blocked');
    raise exception 'blocked send was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- anon has no table access at all.
reset role;
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

do $$
begin
  begin
    perform * from public.messages;
    raise exception 'anon message read was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.search_profiles('be');
    raise exception 'anon search RPC was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

rollback;

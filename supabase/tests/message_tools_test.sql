-- Message-tools SQL tests with fabricated users only.
--
-- Run on plain local Postgres, in this order (see local_pglite_runner.mjs):
--   supabase/tests/local_harness.sql
--   supabase/migrations/20261213145500_phase3_direct_chat.sql
--   supabase/migrations/20261213160000_message_tools.sql
--   supabase/tests/message_tools_test.sql
-- That proves SQL/RLS/RPC behaviour with a narrow auth.uid() harness, NOT
-- live Supabase Auth/Realtime delivery. Never run local_harness.sql on
-- Supabase. One transaction, rolls back. now() is the transaction clock,
-- so window tests backdate created_at as the local superuser.

begin;

insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222'),
  ('33333333-3333-4333-8333-333333333333');

insert into public.profiles (user_id, username, display_name) values
  ('11111111-1111-4111-8111-111111111111', 'alpha', 'Alpha'),
  ('22222222-2222-4222-8222-222222222222', 'beta', 'Beta'),
  ('33333333-3333-4333-8333-333333333333', 'gamma', 'Gamma');

create temp table tools_state (k text primary key, v uuid);
grant select, insert, update on tools_state to authenticated;

-- A: two conversations, one message each, plus two to age later.
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid; v_ac uuid; v_m uuid;
begin
  v_ab := public.create_direct_conversation('22222222-2222-4222-8222-222222222222');
  v_ac := public.create_direct_conversation('33333333-3333-4333-8333-333333333333');
  insert into tools_state values ('ab', v_ab), ('ac', v_ac);
  select id into v_m from public.send_direct_message(
    v_ab, 'a0000000-0000-4000-8000-000000000001', 'alpha needle one');
  insert into tools_state values ('m1', v_m);
  select id into v_m from public.send_direct_message(
    v_ac, 'a0000000-0000-4000-8000-000000000002', 'secret quarry');
  insert into tools_state values ('m_ac', v_m);
  select id into v_m from public.send_direct_message(
    v_ab, 'a0000000-0000-4000-8000-000000000003', 'soon old');
  insert into tools_state values ('m_old', v_m);
  select id into v_m from public.send_direct_message(
    v_ab, 'a0000000-0000-4000-8000-000000000004', 'ancient words');
  insert into tools_state values ('m_ancient', v_m);

  -- A reply may not quote a message from another conversation, even one
  -- the caller is in.
  begin
    perform * from public.send_direct_reply(v_ab,
      'a0000000-0000-4000-8000-000000000005', 'cross',
      (select v from tools_state where k = 'm_ac'));
    raise exception 'cross-conversation reply was allowed';
  exception when insufficient_privilege then null;
  end;

  -- Forward copies text only, into an existing conversation, flagged.
  select id into v_m from public.forward_direct_message(v_ab,
    (select v from tools_state where k = 'm1'), v_ac,
    'a0000000-0000-4000-8000-000000000006');
  if not exists (select 1 from public.get_direct_messages_v2(v_ac)
                 where id = v_m and forwarded and body = 'alpha needle one'
                   and reply_to_message_id is null) then
    raise exception 'forward did not land as a flagged copy';
  end if;
  -- Forwarding into a conversation that does not exist fails in send.
  begin
    perform * from public.forward_direct_message(v_ab,
      (select v from tools_state where k = 'm1'),
      '99999999-9999-4999-8999-999999999999',
      'a0000000-0000-4000-8000-000000000007');
    raise exception 'forward to a missing conversation was allowed';
  exception when insufficient_privilege then null;
  end;
  if (select count(*) from public.search_messages('quarry')) <> 1
     or (select count(*) from public.search_messages('q')) <> 0
     or (select count(*) from public.search_messages('%_')) <> 0 then
    raise exception 'own search / bounds / literal pattern wrong';
  end if;
end
$$;

-- B: reply, reaction uniqueness, star, pin, edit own, search isolation.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from tools_state where k = 'ab');
  v_m1 uuid := (select v from tools_state where k = 'm1');
  v_reply uuid; v_retry uuid; v_edited timestamptz;
begin
  select id into v_reply from public.send_direct_reply(v_ab,
    'b0000000-0000-4000-8000-000000000001', 'quoted answer', v_m1);
  select id into v_retry from public.send_direct_reply(v_ab,
    'b0000000-0000-4000-8000-000000000001', 'quoted answer', v_m1);
  if v_reply <> v_retry then
    raise exception 'reply retry duplicated a row';
  end if;
  insert into tools_state values ('reply', v_reply);
  if not exists (select 1 from public.get_direct_messages_v2(v_ab)
                 where id = v_reply and reply_to_message_id = v_m1
                   and reply_body = 'alpha needle one'
                   and reply_sender_id = '11111111-1111-4111-8111-111111111111') then
    raise exception 'v2 read missing the quoted message';
  end if;

  perform public.set_message_reaction(v_ab, v_m1, '👍');
  perform public.set_message_reaction(v_ab, v_m1, '❤️');
  if (select count(*) from public.message_reactions) <> 1
     or (select emoji from public.message_reactions) <> '❤️' then
    raise exception 'reaction must be one per user per message';
  end if;
  begin
    perform public.set_message_reaction(v_ab, v_m1, 'not an emoji');
    raise exception 'free-text reaction was allowed';
  exception when invalid_parameter_value then null;
  end;
  begin
    insert into public.message_reactions
      (conversation_id, message_id, user_id, emoji)
    values (v_ab, v_m1, '22222222-2222-4222-8222-222222222222', '🔥');
    raise exception 'direct client reaction insert was allowed';
  exception when insufficient_privilege then null;
  end;

  perform public.set_message_starred(v_ab, v_m1, true);
  perform public.pin_direct_message(v_ab, v_m1);
  if (select message_id from public.get_pinned_direct_message(v_ab)) <> v_m1
     or (select count(*) from public.list_starred_messages()) <> 1 then
    raise exception 'pin or star read wrong';
  end if;

  v_edited := public.edit_direct_message(v_ab, v_reply, 'quoted answer, fixed');
  if v_edited is null
     or not exists (select 1 from public.get_direct_messages_v2(v_ab)
                    where id = v_reply and edited_at is not null
                      and body = 'quoted answer, fixed') then
    raise exception 'own edit inside the window failed';
  end if;
  begin
    perform public.edit_direct_message(v_ab, v_m1, 'hijack');
    raise exception 'editing the other person''s message was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.delete_message_for_everyone(v_ab, v_m1);
    raise exception 'deleting the other person''s message was allowed';
  exception when insufficient_privilege then null;
  end;

  -- B is in no conversation containing "quarry"; the copy A forwarded to
  -- C is equally invisible, so "needle" is exactly the AB original.
  if (select count(*) from public.search_messages('quarry')) <> 0
     or (select count(*) from public.search_messages('needle')) <> 1
     or (select count(*) from public.search_messages('needle', v_ab)) <> 1 then
    raise exception 'search leaked across conversations';
  end if;
end
$$;

-- C is a stranger to AB even when handed its ids.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from tools_state where k = 'ab');
  v_m1 uuid := (select v from tools_state where k = 'm1');
begin
  if (select count(*) from public.get_direct_messages_v2(v_ab)) <> 0
     or (select count(*) from public.get_pinned_direct_message(v_ab)) <> 0
     or (select count(*) from public.message_reactions) <> 0
     or (select count(*) from public.pinned_messages) <> 0
     or (select count(*) from public.search_messages('quoted')) <> 0 then
    raise exception 'stranger can see message tools of a direct chat';
  end if;
  begin
    perform public.set_message_reaction(v_ab, v_m1, '👍');
    raise exception 'stranger reaction was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.set_message_starred(v_ab, v_m1, true);
    raise exception 'stranger star was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.pin_direct_message(v_ab, v_m1);
    raise exception 'stranger pin was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.forward_direct_message(v_ab, v_m1,
      (select v from tools_state where k = 'ac'),
      'c0000000-0000-4000-8000-000000000001');
    raise exception 'stranger forward was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- Age two messages past the edit and delete windows.
reset role;
update public.messages set created_at = now() - interval '16 minutes'
 where id = (select v from tools_state where k = 'm_old');
update public.messages set created_at = now() - interval '3 days'
 where id = (select v from tools_state where k = 'm_ancient');

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from tools_state where k = 'ab');
  v_m1 uuid := (select v from tools_state where k = 'm1');
  v_old uuid := (select v from tools_state where k = 'm_old');
  v_ancient uuid := (select v from tools_state where k = 'm_ancient');
begin
  begin
    perform public.edit_direct_message(v_ab, v_old, 'too late');
    raise exception 'edit past 15 minutes was allowed';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.delete_message_for_everyone(v_ab, v_ancient);
    raise exception 'delete for everyone past 2 days was allowed';
  exception when invalid_parameter_value then null;
  end;
  -- 16 minutes old is still inside the 2-day delete window.
  perform public.delete_message_for_everyone(v_ab, v_old);
  if not public.delete_message_for_everyone(v_ab, v_old) then
    raise exception 'tombstone or its idempotent retry failed';
  end if;

  -- Deleting m1 clears body, reactions, star and pin, and the reply to
  -- it keeps its pointer but loses the quoted body.
  perform public.delete_message_for_everyone(v_ab, v_m1);
  if not exists (select 1 from public.get_direct_messages_v2(v_ab)
                 where id = v_m1 and body = '' and deleted_at is not null
                   and reactions = '[]'::jsonb and not starred)
     or (select count(*) from public.get_pinned_direct_message(v_ab)) <> 0
     or not exists (select 1 from public.get_direct_messages_v2(v_ab)
                    where id = (select v from tools_state where k = 'reply')
                      and reply_to_message_id = v_m1 and reply_body is null)
     or (select count(*) from public.search_messages('needle', v_ab)) <> 0 then
    raise exception 'tombstone did not clear body/tools/search';
  end if;

  -- The deployed Phase 3 contract still works untouched: tombstones are
  -- absent from the old read, and the old send still sends.
  if exists (select 1 from public.get_direct_messages(v_ab)
             where id in (v_m1, v_old)) then
    raise exception 'old get_direct_messages must not see tombstones';
  end if;
  perform * from public.send_direct_message(v_ab,
    'a0000000-0000-4000-8000-000000000008', 'old contract still sends');
end
$$;

-- B: delete-for-me is private; a block stops new contact, not cleanup.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from tools_state where k = 'ab');
  v_ancient uuid := (select v from tools_state where k = 'm_ancient');
begin
  if (select count(*) from public.list_starred_messages()) <> 0 then
    raise exception 'star of a tombstone survived';
  end if;
  perform public.delete_message_for_me(v_ab, v_ancient);
  perform public.delete_message_for_me(v_ab, v_ancient);  -- idempotent
  if exists (select 1 from public.get_direct_messages_v2(v_ab)
             where id = v_ancient)
     or (select count(*) from public.search_messages('ancient')) <> 0 then
    raise exception 'delete for me did not hide the message';
  end if;
end
$$;

insert into public.user_blocks (blocker_id, blocked_id) values
  ('22222222-2222-4222-8222-222222222222',
   '11111111-1111-4111-8111-111111111111');

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_ab uuid := (select v from tools_state where k = 'ab');
  v_reply uuid := (select v from tools_state where k = 'reply');
begin
  -- A still sees what B hid only for B.
  if not exists (select 1 from public.get_direct_messages_v2(v_ab)
                 where id = (select v from tools_state where k = 'm_ancient')) then
    raise exception 'delete for me leaked to the other person';
  end if;
  begin
    perform public.set_message_reaction(v_ab, v_reply, '👍');
    raise exception 'reaction across a block was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.send_direct_reply(v_ab,
      'a0000000-0000-4000-8000-000000000009', 'blocked reply', v_reply);
    raise exception 'reply across a block was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.pin_direct_message(v_ab, v_reply);
    raise exception 'pin across a block was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- anon has no table or RPC access at all.
reset role;
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

do $$
begin
  begin
    perform * from public.message_reactions;
    raise exception 'anon reaction read was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.search_messages('needle');
    raise exception 'anon search RPC was allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform * from public.get_direct_messages_v2(
      '99999999-9999-4999-8999-999999999999');
    raise exception 'anon v2 read was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

rollback;

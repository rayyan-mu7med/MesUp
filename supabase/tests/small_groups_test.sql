-- Small-groups SQL tests with fabricated users only.
--
-- Run on plain local Postgres, in this order (see local_pglite_runner.mjs):
--   supabase/tests/local_harness.sql
--   supabase/tests/local_storage_harness.sql
--   supabase/migrations/20261213145500_phase3_direct_chat.sql
--   supabase/migrations/20261213160000_message_tools.sql
--   supabase/migrations/20261213180000_direct_media.sql
--   (direct_media_test.sql here: its 11-table structure assert is
--    phase-scoped and groups make it 13, so it cannot run after)
--   supabase/migrations/20261213190000_small_groups.sql
--   supabase/tests/small_groups_test.sql
--   supabase/tests/phase3_direct_chat_test.sql   (regression)
--   supabase/tests/message_tools_test.sql        (regression)
-- Proves SQL/RLS/RPC behaviour, NOT live Supabase Auth/Realtime delivery
-- or 64-member quota load. Never run either harness on Supabase. One
-- transaction, rolls back. now() is the transaction clock, so ordering /
-- window / rate tests backdate rows as the local superuser.
--
-- Cast: A owner, B admin then owner, C member, D stranger, E blocked by
-- A, F blocked A, G added/removed/rejoined, plus 70 fillers for capacity.

begin;

do $$
begin
  if (select count(*) from pg_tables
      where schemaname = 'public' and rowsecurity) <> 13
     or (select count(*) from pg_tables where schemaname = 'public') <> 13
     or (select count(*) from pg_policies where schemaname = 'public') <> 15
     or (select count(*) from pg_publication_tables
         where pubname = 'supabase_realtime') <> 2
     or exists (select 1 from information_schema.role_table_grants
                where grantee in ('anon', 'authenticated')
                  and table_schema = 'public'
                  and table_name in ('groups', 'group_action_events'))
     or exists (select 1 from information_schema.role_table_grants
                where grantee = 'anon' and table_schema = 'public') then
    raise exception 'tables / RLS / policies / grants / publication wrong';
  end if;
end
$$;

insert into auth.users (id) values
  ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222'),
  ('33333333-3333-4333-8333-333333333333'),
  ('44444444-4444-4444-8444-444444444444'),
  ('55555555-5555-4555-8555-555555555555'),
  ('66666666-6666-4666-8666-666666666666'),
  ('77777777-7777-4777-8777-777777777777');
insert into auth.users (id)
select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid
from generate_series(1, 70) as i;

insert into public.profiles (user_id, username, display_name) values
  ('11111111-1111-4111-8111-111111111111', 'alpha', 'Alpha'),
  ('22222222-2222-4222-8222-222222222222', 'beta', 'Beta'),
  ('33333333-3333-4333-8333-333333333333', 'gamma', 'Gamma'),
  ('44444444-4444-4444-8444-444444444444', 'delta', 'Delta'),
  ('55555555-5555-4555-8555-555555555555', 'epsilon', 'Epsilon'),
  ('66666666-6666-4666-8666-666666666666', 'zeta', 'Zeta'),
  ('77777777-7777-4777-8777-777777777777', 'eta', 'Eta');
insert into public.profiles (user_id, username, display_name)
select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
       'filler_' || i, 'Filler ' || i
from generate_series(1, 70) as i;

-- A blocked E; F blocked A.
insert into public.user_blocks (blocker_id, blocked_id) values
  ('11111111-1111-4111-8111-111111111111',
   '55555555-5555-4555-8555-555555555555'),
  ('66666666-6666-4666-8666-666666666666',
   '11111111-1111-4111-8111-111111111111');

create temp table group_state (k text primary key, v uuid);
grant select, insert, update on group_state to authenticated;

-- ------------------------------------------------------------ A: create
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_group uuid;
  v_message uuid;
  v_retry uuid;
begin
  v_group := public.create_group('  Team  ',
    'a0000000-0000-4000-8000-000000000001', ' ours ',
    array['22222222-2222-4222-8222-222222222222',
          '33333333-3333-4333-8333-333333333333',
          '22222222-2222-4222-8222-222222222222']::uuid[]);
  -- Same request id, different payload: same group, no twin.
  if public.create_group('Other',
       'a0000000-0000-4000-8000-000000000001') <> v_group
     or (select title || '/' || description || '/' || member_count
              || '/' || my_role || '/' || member_limit
         from public.get_group(v_group)) <> 'Team/ours/3/owner/64'
     or (select count(*) from public.list_group_members(v_group)) <> 3
     or (select role from public.list_group_members(v_group) limit 1)
          <> 'owner' then
    raise exception 'create / idempotent retry / roster wrong';
  end if;

  begin
    perform public.create_group('   ',
      'a0000000-0000-4000-8000-000000000002');
    raise exception 'blank title allowed';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.create_group('Blocked',
      'a0000000-0000-4000-8000-000000000003', '',
      array['55555555-5555-4555-8555-555555555555']::uuid[]);
    raise exception 'blocked initial member allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.create_group('Ghost',
      'a0000000-0000-4000-8000-000000000004', '',
      array['99999999-9999-4999-8999-999999999999']::uuid[]);
    raise exception 'unknown profile allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.create_group('Self',
      'a0000000-0000-4000-8000-000000000005', '',
      array['11111111-1111-4111-8111-111111111111']::uuid[]);
    raise exception 'self as member allowed';
  exception when sqlstate '22023' then null;
  end;
  begin
    insert into public.groups (conversation_id, title, created_by,
                               client_request_id)
    values (v_group, 'Direct', '11111111-1111-4111-8111-111111111111',
            'a0000000-0000-4000-8000-000000000006');
    raise exception 'direct groups insert allowed';
  exception when insufficient_privilege then null;
  end;

  select id into v_message from public.send_group_message(v_group,
    'b0000000-0000-4000-8000-000000000001', ' hello group ');
  select id into v_retry from public.send_group_message(v_group,
    'b0000000-0000-4000-8000-000000000001', ' hello group ');
  if v_message <> v_retry
     or (select count(*) from public.get_group_messages(v_group)) <> 1 then
    raise exception 'idempotent group send duplicated';
  end if;
  begin
    perform public.send_group_message(v_group,
      'b0000000-0000-4000-8000-000000000001', 'hello group',
      '99999999-9999-4999-8999-999999999999');
    raise exception 'retry with different reply allowed';
  exception when sqlstate '22023' then null;
  end;
  insert into group_state values ('g', v_group), ('m1', v_message);
end
$$;

reset role;
update public.messages set created_at = now() - interval '10 minutes'
 where id = (select v from group_state where k = 'm1');

-- ------------------------------------------------- B: read, reply, tools
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m1 uuid := (select v from group_state where k = 'm1');
  v_m2 uuid;
begin
  if (select unread_count from public.get_group(v_group)) <> 1
     or (select sender_display_name || '/' || body
         from public.get_group_messages(v_group)) <> 'Alpha/hello group'
     or (select count(*) from public.user_inbox) <> 1 then
    raise exception 'member read / unread / inbox signal wrong';
  end if;
  -- Sequential on purpose: OR evaluation order is not guaranteed.
  if not public.mark_conversation_read(v_group, v_m1) then
    raise exception 'group mark-read failed';
  end if;
  if public.mark_conversation_read(v_group, v_m1) then
    raise exception 'group mark-read not monotonic/idempotent';
  end if;
  if (select read_by_count || '/' || reader_total || '/' || unread_count
      from public.get_group_read_summary(v_group)) <> '1/2/0' then
    raise exception 'read summary wrong';
  end if;
  select id into v_m2 from public.send_group_message(v_group,
    'b0000000-0000-4000-8000-000000000002', 'reply here', v_m1);
  perform public.set_group_message_reaction(v_group, v_m1, '👍');
  perform public.set_group_message_starred(v_group, v_m1, true);
  begin
    perform public.set_group_message_reaction(v_group, v_m1, 'not-emoji');
    raise exception 'reaction allowlist bypassed';
  exception when sqlstate '22023' then null;
  end;
  if (select reply_body from public.get_group_messages(v_group)
      where id = v_m2) <> 'hello group'
     or (select my_reaction from public.get_group_messages(v_group)
         where id = v_m1) <> '👍'
     or (select reaction_summary -> 0 ->> 'count'
         from public.get_group_messages(v_group) where id = v_m1) <> '1'
     or not (select starred from public.get_group_messages(v_group)
             where id = v_m1) then
    raise exception 'reply / reaction summary / star wrong';
  end if;
  insert into group_state values ('m2', v_m2);
end
$$;

reset role;
update public.messages set created_at = now() - interval '9 minutes'
 where id = (select v from group_state where k = 'm2');

-- --------------------------------------------- C: member role negatives
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';

do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m1 uuid := (select v from group_state where k = 'm1');
  v_m3 uuid;
begin
  begin
    perform public.add_group_members(v_group,
      array['77777777-7777-4777-8777-777777777777']::uuid[]);
    raise exception 'member add allowed';
  exception when sqlstate '42501' then
    if sqlerrm <> 'group_forbidden' then raise; end if;
  end;
  begin
    perform public.update_group(v_group, 'Hijack', '');
    raise exception 'member info edit allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.pin_group_message(v_group, v_m1);
    raise exception 'member pin allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.remove_group_member(v_group,
      '22222222-2222-4222-8222-222222222222');
    raise exception 'member remove allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.set_group_member_role(v_group,
      '33333333-3333-4333-8333-333333333333', 'admin');
    raise exception 'member self-promotion allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.edit_group_message(v_group, v_m1, 'rewritten');
    raise exception 'editing another member allowed';
  exception when sqlstate '42501' then null;
  end;
  select id into v_m3 from public.send_group_message(v_group,
    'b0000000-0000-4000-8000-000000000003', 'gamma message');
  insert into group_state values ('m3', v_m3);
end
$$;

reset role;
update public.messages set created_at = now() - interval '8 minutes'
 where id = (select v from group_state where k = 'm3');

-- ------------------------------------------------------- D: stranger
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}';

do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m1 uuid := (select v from group_state where k = 'm1');
begin
  if (select count(*) from public.get_group(v_group)) <> 0
     or (select count(*) from public.list_group_members(v_group)) <> 0
     or (select count(*) from public.get_group_messages(v_group)) <> 0
     or (select count(*) from public.get_group_read_summary(v_group)) <> 0
     or (select count(*) from public.messages) <> 0
     or (select count(*) from public.conversations) <> 0
     or (select count(*) from public.conversation_participants) <> 0
     or (select count(*) from public.search_messages('hello group')) <> 0
     or (select count(*) from public.list_conversations_v2()) <> 0
     or public.mark_conversation_read(v_group, v_m1)
     or public.leave_group(v_group) then
    raise exception 'stranger can see or touch the group';
  end if;
  begin
    perform public.send_group_message(v_group,
      'b0000000-0000-4000-8000-0000000000d1', 'intruder');
    raise exception 'stranger send allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.add_group_members(v_group,
      array['44444444-4444-4444-8444-444444444444']::uuid[]);
    raise exception 'stranger self-add allowed';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.set_group_message_reaction(v_group, v_m1, '🔥');
    raise exception 'stranger reaction allowed';
  exception when sqlstate '42501' then null;
  end;
end
$$;

-- ------------------------------------------- roles: admins, add, pin
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
do $$
declare v_group uuid := (select v from group_state where k = 'g');
begin
  if not public.set_group_member_role(v_group,
       '22222222-2222-4222-8222-222222222222', 'admin') then
    raise exception 'owner role changes wrong';
  end if;
  if not public.set_group_member_role(v_group,
       '33333333-3333-4333-8333-333333333333', 'admin') then
    raise exception 'owner role changes wrong';
  end if;
  if public.set_group_member_role(v_group,
       '22222222-2222-4222-8222-222222222222', 'admin') then
    raise exception 'unchanged role reported a change';
  end if;
  begin
    perform public.set_group_member_role(v_group,
      '22222222-2222-4222-8222-222222222222', 'owner');
    raise exception 'role RPC can mint an owner';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.remove_group_member(v_group,
      '11111111-1111-4111-8111-111111111111');
    raise exception 'owner removal allowed';
  exception when sqlstate '42501' then null;
  end;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m1 uuid := (select v from group_state where k = 'm1');
begin
  begin
    perform public.remove_group_member(v_group,
      '11111111-1111-4111-8111-111111111111');
    raise exception 'admin removed the owner';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.remove_group_member(v_group,
      '33333333-3333-4333-8333-333333333333');
    raise exception 'admin removed another admin';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.transfer_group_ownership(v_group,
      '22222222-2222-4222-8222-222222222222');
    raise exception 'admin transferred ownership';
  exception when sqlstate '42501' then null;
  end;
  perform public.update_group(v_group, 'Team Two', 'still ours');
  if public.add_group_members(v_group,
       array['77777777-7777-4777-8777-777777777777',
             '33333333-3333-4333-8333-333333333333']::uuid[]) <> 1 then
    raise exception 'admin add / already-active skip wrong';
  end if;
  if public.add_group_members(v_group,
       array['77777777-7777-4777-8777-777777777777']::uuid[]) <> 0 then
    raise exception 'retried add not skipped';
  end if;
  if not public.pin_group_message(v_group, v_m1) then
    raise exception 'admin pin wrong';
  end if;
  if (select body from public.get_group_pinned_message(v_group))
       <> 'hello group' then
    raise exception 'pinned read wrong';
  end if;
end
$$;

-- G joins: full history, no unread debt, own preferences.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m1 uuid := (select v from group_state where k = 'm1');
  v_m4 uuid;
  v_m5 uuid;
begin
  if (select count(*) from public.get_group_messages(v_group)) <> 3
     or (select unread_count from public.get_group(v_group)) <> 0
     or (select title from public.get_group(v_group)) <> 'Team Two' then
    raise exception 'join history / unread start wrong';
  end if;
  if (select muted::text || '/' || archived::text
      from public.set_group_preferences(v_group, true, null))
       <> 'true/false' then
    raise exception 'mute preference wrong';
  end if;
  select id into v_m4 from public.send_group_message(v_group,
    'b0000000-0000-4000-8000-000000000004', 'eta searchable hello');
  select id into v_m5 from public.send_group_message(v_group,
    'b0000000-0000-4000-8000-000000000005', 'to be moderated');
  perform public.set_group_message_starred(v_group, v_m1, true);
  insert into group_state values ('m4', v_m4), ('m5', v_m5);
end
$$;

reset role;
update public.messages set created_at = now() - interval '7 minutes'
 where id = (select v from group_state where k = 'm4');
update public.messages set created_at = now() - interval '6 minutes'
 where id = (select v from group_state where k = 'm5');

-- C demoted; hide-for-me; admin moderation delete.
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
do $$
declare v_group uuid := (select v from group_state where k = 'g');
begin
  perform public.set_group_member_role(v_group,
    '33333333-3333-4333-8333-333333333333', 'member');
  begin
    perform public.leave_group(v_group);
    raise exception 'owner left others behind';
  exception when sqlstate '22023' then
    if sqlerrm <> 'owner_must_transfer' then raise; end if;
  end;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m4 uuid := (select v from group_state where k = 'm4');
begin
  begin
    perform public.delete_group_message_for_everyone(v_group, v_m4);
    raise exception 'member deleted another message for everyone';
  exception when sqlstate '42501' then null;
  end;
  perform public.delete_group_message_for_me(v_group, v_m4);
  if (select count(*) from public.search_messages('searchable')) <> 0
     or exists (select 1 from public.get_group_messages(v_group)
                where id = v_m4) then
    raise exception 'delete-for-me / group search wrong';
  end if;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m5 uuid := (select v from group_state where k = 'm5');
begin
  if (select count(*) from public.search_messages('searchable')) <> 1 then
    raise exception 'active group search missing';
  end if;
  if not public.delete_group_message_for_everyone(v_group, v_m5) then
    raise exception 'admin moderation delete failed';
  end if;
  if (select body from public.get_group_messages(v_group)
      where id = v_m5) <> '' then
    raise exception 'admin moderation tombstone wrong';
  end if;
end
$$;

-- -------------------------------------- transfer, removal, former member
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
do $$
declare v_group uuid := (select v from group_state where k = 'g');
begin
  if not public.transfer_group_ownership(v_group,
       '22222222-2222-4222-8222-222222222222') then
    raise exception 'ownership transfer failed';
  end if;
  if (select my_role from public.get_group(v_group)) <> 'admin'
     or (select count(*) from public.list_group_members(v_group)
         where role = 'owner') <> 1 then
    raise exception 'ownership transfer wrong';
  end if;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
do $$
declare v_group uuid := (select v from group_state where k = 'g');
begin
  if not public.remove_group_member(v_group,
       '77777777-7777-4777-8777-777777777777') then
    raise exception 'owner remove wrong';
  end if;
  if public.remove_group_member(v_group,
       '77777777-7777-4777-8777-777777777777') then
    raise exception 'retried remove reported a change';
  end if;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m4 uuid := (select v from group_state where k = 'm4');
begin
  -- Every side door: RPCs, tables, search, stars, list, mark-read.
  if (select count(*) from public.get_group(v_group)) <> 0
     or (select count(*) from public.get_group_messages(v_group)) <> 0
     or (select count(*) from public.list_group_members(v_group)) <> 0
     or (select count(*) from public.messages) <> 0
     or (select count(*) from public.conversations) <> 0
     or (select count(*) from public.conversation_participants) <> 0
     or (select count(*) from public.message_reactions) <> 0
     or (select count(*) from public.pinned_messages) <> 0
     or (select count(*) from public.search_messages('searchable')) <> 0
     or (select count(*) from public.list_starred_messages()) <> 0
     or (select count(*) from public.list_conversations_v2()) <> 0
     or public.mark_conversation_read(v_group, v_m4) then
    raise exception 'former member still has a window';
  end if;
  begin
    perform public.send_group_message(v_group,
      'b0000000-0000-4000-8000-000000000004', 'eta searchable hello');
    raise exception 'former member idempotent retry handed body back';
  exception when sqlstate '42501' then null;
  end;
end
$$;

-- History survived removal (no cascade); blocked adds; rejoin; leave.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m4 uuid := (select v from group_state where k = 'm4');
begin
  if (select sender_display_name || '/' || sender_is_member::text
      from public.get_group_messages(v_group) where id = v_m4)
       <> 'Eta/false' then
    raise exception 'removed member history lost or mislabelled';
  end if;
  begin
    perform public.add_group_members(v_group,
      array['55555555-5555-4555-8555-555555555555']::uuid[]);
    raise exception 'added someone I blocked';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.add_group_members(v_group,
      array['66666666-6666-4666-8666-666666666666']::uuid[]);
    raise exception 'added someone who blocked me';
  exception when sqlstate '42501' then null;
  end;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
do $$
declare v_group uuid := (select v from group_state where k = 'g');
begin
  -- A block between other members is not a veto (header rule).
  if public.add_group_members(v_group,
       array['55555555-5555-4555-8555-555555555555']::uuid[]) <> 1 then
    raise exception 'other-member block vetoed an add';
  end if;
  if not public.remove_group_member(v_group,
       '55555555-5555-4555-8555-555555555555') then
    raise exception 'remove after block test wrong';
  end if;
  if public.add_group_members(v_group,
       array['77777777-7777-4777-8777-777777777777']::uuid[]) <> 1 then
    raise exception 'rejoin wrong';
  end if;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated"}';
do $$
declare v_group uuid := (select v from group_state where k = 'g');
begin
  if (select my_role || '/' || muted::text from public.get_group(v_group))
       <> 'member/false' then
    raise exception 'rejoin state wrong';
  end if;
  if not public.leave_group(v_group) then
    raise exception 'leave wrong';
  end if;
  if public.leave_group(v_group) then
    raise exception 'retried leave reported a change';
  end if;
end
$$;

-- ------------------------------------------------ edit/delete windows
reset role;
update public.messages set created_at = now() - interval '3 days'
 where id = (select v from group_state where k = 'm3');
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m3 uuid := (select v from group_state where k = 'm3');
begin
  begin
    perform public.edit_group_message(v_group, v_m3, 'too late');
    raise exception 'edit window bypassed';
  exception when sqlstate '22023' then
    if sqlerrm <> 'edit_window_expired' then raise; end if;
  end;
  begin
    perform public.delete_group_message_for_everyone(v_group, v_m3);
    raise exception 'delete window bypassed';
  exception when sqlstate '22023' then
    if sqlerrm <> 'delete_window_expired' then raise; end if;
  end;
end
$$;

reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_m3 uuid := (select v from group_state where k = 'm3');
begin
  if not public.delete_group_message_for_everyone(v_group, v_m3) then
    raise exception 'owner moderation of an old message failed';
  end if;
end
$$;

-- --------------------------------- direct regression, cross-kind proof
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from group_state where k = 'g');
  v_direct uuid;
begin
  v_direct := public.create_direct_conversation(
    '22222222-2222-4222-8222-222222222222');
  perform public.send_direct_message(v_direct,
    'b0000000-0000-4000-8000-0000000000a1', 'direct hi');
  begin
    perform public.send_direct_message(v_group,
      'b0000000-0000-4000-8000-0000000000a2', 'wrong kind');
    raise exception 'direct send accepted a group';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.send_group_message(v_direct,
      'b0000000-0000-4000-8000-0000000000a3', 'wrong kind');
    raise exception 'group send accepted a direct chat';
  exception when sqlstate '42501' then null;
  end;
  begin
    perform public.reserve_direct_media_upload(v_group,
      'b0000000-0000-4000-8000-0000000000a4', 'image', 'image/webp',
      1000, 'image/webp', 500, null, 100, 100);
    raise exception 'direct media accepted a group';
  exception when sqlstate '42501' then null;
  end;
  if (select count(*) from public.get_conversation_read_state(v_group)) <> 0
     or (select count(*) from public.get_conversation_read_state(v_direct)) <> 1
     or (select count(*) from public.list_direct_conversations()) <> 1
     or (select count(*) from public.list_conversations_v2()) <> 2
     or (select count(distinct kind) from public.list_conversations_v2()) <> 2
     or (select group_title from public.list_conversations_v2()
         where kind = 'group') <> 'Team Two'
     or (select other_username from public.list_conversations_v2()
         where kind = 'direct') <> 'beta'
     or (select count(*) from public.list_conversations_v2(null, null, 1)) <> 1
  then
    raise exception 'unified list / direct regression wrong';
  end if;
  insert into group_state values ('direct', v_direct);
end
$$;

-- ------------------------------------------ capacity, fan-out, rates
do $$
declare
  v_group uuid;
  v_fillers uuid[];
  i integer;
  v_page1 uuid[];
  v_cursor_created timestamptz;
  v_cursor_id uuid;
begin
  select array_agg(('00000000-0000-4000-8000-'
    || lpad(n::text, 12, '0'))::uuid) into v_fillers
  from generate_series(1, 63) as n;
  v_group := public.create_group('Full',
    'a0000000-0000-4000-8000-000000000010', '', v_fillers);
  if (select member_count from public.get_group(v_group)) <> 64
     or (select count(*) from public.list_group_members(v_group)) <> 64 then
    raise exception '64-member group wrong';
  end if;
  begin
    perform public.add_group_members(v_group,
      array['00000000-0000-4000-8000-000000000064']::uuid[]);
    raise exception '65th member allowed';
  exception when sqlstate '22023' then
    if sqlerrm <> 'group_full' then raise; end if;
  end;
  begin
    perform public.add_group_members(v_group,
      (select array_agg(('00000000-0000-4000-8000-'
         || lpad(n::text, 12, '0'))::uuid)
       from generate_series(1, 17) as n));
    raise exception 'batch over 16 allowed';
  exception when sqlstate '22023' then null;
  end;

  for i in 1..20 loop
    perform public.send_group_message(v_group,
      ('c0000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
      'burst ' || i);
  end loop;
  begin
    perform public.send_group_message(v_group,
      'c0000000-0000-4000-8000-000000000021', 'one too many');
    raise exception 'per-user group message rate bypassed';
  exception when sqlstate '54000' then null;
  end;

  select array_agg(id) into v_page1
  from (select id from public.get_group_messages(v_group, null, null, 5)) s;
  select created_at, id into v_cursor_created, v_cursor_id
  from public.get_group_messages(v_group, null, null, 5)
  order by created_at, id limit 1;
  if cardinality(v_page1) <> 5
     or (select count(*) from public.get_group_messages(
           v_group, v_cursor_created, v_cursor_id, 5)) <> 5
     or exists (select 1 from public.get_group_messages(
                  v_group, v_cursor_created, v_cursor_id, 5)
                where id = any (v_page1))
     or (select count(*) from public.get_group_messages(
           v_group, null, null, 500)) <> 20 then
    raise exception 'message cursor pagination wrong';
  end if;
  insert into group_state values ('full', v_group);
end
$$;

reset role;
do $$
begin
  -- One coalesced inbox row per other member, sender excluded.
  if (select count(*) from public.user_inbox
      where conversation_id = (select v from group_state where k = 'full'))
       <> 63
     or exists (select 1 from public.user_inbox
                where conversation_id =
                        (select v from group_state where k = 'full')
                  and user_id = '11111111-1111-4111-8111-111111111111') then
    raise exception 'inbox fan-out wrong';
  end if;
  -- Seed B at the hourly add cap; the RPC itself must refuse.
  insert into public.group_action_events (conversation_id, actor_id, action)
  select (select v from group_state where k = 'g'),
         '22222222-2222-4222-8222-222222222222', 'add'
  from generate_series(1, 120);
end
$$;

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';
do $$
declare v_group uuid := (select v from group_state where k = 'g');
begin
  begin
    perform public.add_group_members(v_group,
      array['44444444-4444-4444-8444-444444444444']::uuid[]);
    raise exception 'add rate limit bypassed';
  exception when sqlstate '54000' then null;
  end;
end
$$;

-- Create rate and the sole-owner exit.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
do $$
declare
  v_solo uuid;
  i integer;
begin
  v_solo := public.create_group('Solo',
    'a0000000-0000-4000-8000-000000000020');
  for i in 21..22 loop
    perform public.create_group('Extra ' || i,
      ('a0000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid);
  end loop;
  begin
    perform public.create_group('Sixth this hour',
      'a0000000-0000-4000-8000-000000000023');
    raise exception 'create rate limit bypassed';
  exception when sqlstate '54000' then null;
  end;
  if not public.leave_group(v_solo) then
    raise exception 'sole owner leave wrong';
  end if;
  if (select count(*) from public.get_group(v_solo)) <> 0 then
    raise exception 'empty group still accessible';
  end if;
end
$$;

-- --------------------------------------------------------------- anon
reset role;
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';
do $$
begin
  begin
    perform (select count(*) from public.groups);
    raise exception 'anon groups read allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.create_group('Anon',
      'a0000000-0000-4000-8000-000000000099');
    raise exception 'anon create RPC allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform (select count(*) from public.list_conversations_v2());
    raise exception 'anon list RPC allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    perform (select count(*) from public.group_action_events);
    raise exception 'anon events read allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

rollback;

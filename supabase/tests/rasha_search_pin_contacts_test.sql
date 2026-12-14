-- Rasha search/pin + contacts SQL tests, fabricated users only.
-- The phone-shaped strings below are in the reserved fictional
-- 555-01xx range; no real number, code, or account appears here.
--
-- Run on plain local Postgres (see local_pglite_runner.mjs), in order:
--   supabase/tests/local_harness.sql
--   supabase/tests/local_storage_harness.sql
--   supabase/tests/local_auth_phone_harness.sql
--   supabase/migrations/20261213145500_phase3_direct_chat.sql
--   supabase/migrations/20261213160000_message_tools.sql
--   supabase/migrations/20261213180000_direct_media.sql
--   (direct_media_test.sql here: its 11-table assert is phase-scoped)
--   supabase/migrations/20261213190000_small_groups.sql
--   (small_groups_test.sql here: its 13-table assert is phase-scoped,
--    so it cannot run after the rate-limit table lands)
--   supabase/migrations/20261213211000_rasha_search_pin.sql
--   supabase/migrations/20261213211100_contacts_matching.sql
--   supabase/tests/rasha_search_pin_contacts_test.sql
--   supabase/tests/phase3_direct_chat_test.sql   (regression)
--   supabase/tests/message_tools_test.sql        (regression)
-- Proves SQL/RLS/RPC behaviour against a simulated auth schema, NOT
-- hosted auth access, Realtime delivery, or directory scale. Never
-- run any harness on Supabase. One transaction, rolls back; now() is
-- the transaction clock, so ordering tests backdate rows as owner.
--
-- Cast: A caller, B/C/D findable people, E blocked by A, F blocked A,
-- G unconfirmed phone, H session without a profile, J exact username,
-- K plus-stored phone, plus 25 fillers for the search limit.

begin;

do $$
begin
  if (select count(*) from pg_tables where schemaname = 'public') <> 14
     or (select count(*) from pg_tables
         where schemaname = 'public' and rowsecurity) <> 14
     or (select count(*) from pg_policies where schemaname = 'public') <> 15
     or (select count(*) from pg_publication_tables
         where pubname = 'supabase_realtime') <> 2
     or exists (select 1 from information_schema.role_table_grants
                where grantee in ('anon', 'authenticated')
                  and table_schema = 'public'
                  and table_name = 'rpc_rate_events')
     or exists (select 1 from information_schema.role_table_grants
                where grantee = 'anon' and table_schema = 'public')
     or has_function_privilege('anon',
          'public.search_profiles_v2(text)', 'execute')
     or has_function_privilege('anon',
          'public.match_phone_contacts(text[])', 'execute')
     or has_function_privilege('authenticated',
          'private.consume_rpc_rate(uuid,text,integer,integer,interval)',
          'execute')
     or (select pg_get_function_result(p.oid) from pg_proc as p
         join pg_namespace as n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname = 'match_phone_contacts')
        ilike '%phone%' then
    raise exception 'tables / RLS / policies / grants / publication wrong';
  end if;
end
$$;

insert into auth.users (id, phone, phone_confirmed_at) values
  ('11111111-1111-4111-8111-111111111111', '12025550120', now()),
  ('22222222-2222-4222-8222-222222222222', '12025550121', now()),
  ('33333333-3333-4333-8333-333333333333', '12025550122', now()),
  ('44444444-4444-4444-8444-444444444444', null, null),
  ('55555555-5555-4555-8555-555555555555', '12025550123', now()),
  ('66666666-6666-4666-8666-666666666666', '12025550124', now()),
  ('77777777-7777-4777-8777-777777777777', '12025550125', null),
  ('88888888-8888-4888-8888-888888888888', null, null),
  ('99999999-9999-4999-8999-999999999999', null, null),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '+12025550126', now());
insert into auth.users (id)
select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid
from generate_series(1, 25) as i;

insert into public.profiles (user_id, username, display_name) values
  ('11111111-1111-4111-8111-111111111111', 'caller_a', 'المتصل الأول'),
  ('22222222-2222-4222-8222-222222222222', 'salma_dev', 'سَلمى ناصر'),
  ('33333333-3333-4333-8333-333333333333', 'ibrahim_x', 'إبراهيم الشاذلي'),
  ('44444444-4444-4444-8444-444444444444', 'fatima', 'فاطمة الزهراء'),
  ('55555555-5555-4555-8555-555555555555', 'blocked_e', 'سلمى محظورة'),
  ('66666666-6666-4666-8666-666666666666', 'blocker_f', 'سلمى ثانية'),
  ('77777777-7777-4777-8777-777777777777', 'ghalia', 'غالية'),
  ('99999999-9999-4999-8999-999999999999', 'salma', 'شخص آخر'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'karim_x', 'كريم');
insert into public.profiles (user_id, username, display_name)
select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid,
       'filler_' || i, 'اسم مشترك ' || i
from generate_series(1, 25) as i;

-- A blocked E; F blocked A.
insert into public.user_blocks (blocker_id, blocked_id) values
  ('11111111-1111-4111-8111-111111111111',
   '55555555-5555-4555-8555-555555555555'),
  ('66666666-6666-4666-8666-666666666666',
   '11111111-1111-4111-8111-111111111111');

-- Everyone except C opts in; C keeps the migration default.
update public.profiles set discoverable_by_phone = true
where username in ('caller_a', 'salma_dev', 'blocked_e', 'blocker_f',
                   'ghalia', 'karim_x');

create temp table rasha_state (k text primary key, v uuid);
grant select, insert, update on rasha_state to authenticated;

-- ------------------------------------------------------- A: people search
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
declare
  v_names text;
begin
  -- Diacritic on the stored name, maksura in it, plain yeh in the
  -- query; the two blocked namesakes stay hidden both ways.
  select string_agg(username, ',' order by username) into v_names
  from public.search_profiles_v2('سلمي');
  if v_names is distinct from 'salma_dev' then
    raise exception 'arabic folded search / blocks wrong: %', v_names;
  end if;
  -- A fragment from the middle, tatweel in the query, hamza and teh
  -- marbuta folded, a username fragment, and a leading @.
  if (select username from public.search_profiles_v2('لم')) <> 'salma_dev'
     or (select username from public.search_profiles_v2('ســلمى')) <> 'salma_dev'
     or (select username from public.search_profiles_v2('ابراهيم')) <> 'ibrahim_x'
     or (select username from public.search_profiles_v2('فاطمه')) <> 'fatima'
     or (select username from public.search_profiles_v2('alma_d')) <> 'salma_dev'
     or (select username from public.search_profiles_v2('@salma_dev')) <> 'salma_dev'
     or (select count(*) from public.search_profiles_v2('س')) <> 0
     or (select count(*) from public.search_profiles_v2('المتصل')) <> 0
     or (select count(*) from public.search_profiles_v2('مشترك')) <> 20 then
    raise exception 'partial / folded / limit search wrong';
  end if;
  -- Exact username ranks over the prefix; the old RPC still answers.
  if (select username from public.search_profiles_v2('salma') limit 1)
       <> 'salma'
     or (select count(*) from public.search_profiles('sal')) < 2 then
    raise exception 'ranking / old search_profiles wrong';
  end if;
  -- The rate table itself is not a client surface.
  begin
    perform 1 from public.rpc_rate_events limit 1;
    raise exception 'rate events readable by a client';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- Username checking, including the caller's own name.
do $$
begin
  if public.check_username_available('brand_new_name') <> 'available'
     or public.check_username_available('SALMA_DEV') <> 'taken'
     or public.check_username_available('caller_a') <> 'own'
     or public.check_username_available('x') <> 'invalid'
     or public.check_username_available('اسم عربي') <> 'invalid' then
    raise exception 'username availability wrong';
  end if;
end
$$;

-- Chats, messages, stars: the fixtures the rest reads back.
do $$
declare
  v_direct_b uuid;
  v_direct_c uuid;
  v_group uuid;
  v_message uuid;
  v_group_message uuid;
begin
  v_direct_b := public.create_direct_conversation(
    '22222222-2222-4222-8222-222222222222');
  v_direct_c := public.create_direct_conversation(
    '33333333-3333-4333-8333-333333333333');
  v_group := public.create_group('تيم التصميم',
    'b0000000-0000-4000-8000-000000000001', 'شغل الواجهة',
    array['22222222-2222-4222-8222-222222222222',
          '33333333-3333-4333-8333-333333333333']::uuid[]);
  select id into v_message from public.send_direct_message(v_direct_b,
    'b0000000-0000-4000-8000-000000000002', 'الكود جاهز للمراجعة');
  select id into v_group_message from public.send_group_message(v_group,
    'b0000000-0000-4000-8000-000000000003', 'الكود في الجروب كمان');
  perform public.set_message_starred(v_direct_b, v_message, true);
  perform public.set_group_message_starred(v_group, v_group_message, true);
  insert into rasha_state values
    ('direct_b', v_direct_b), ('direct_c', v_direct_c),
    ('group', v_group), ('message', v_message),
    ('group_message', v_group_message);
end
$$;

reset role;
update public.conversations set last_activity_at = now() - interval '1 hour'
where id = (select v from rasha_state where k = 'direct_b');
update public.conversations set last_activity_at = now() - interval '2 hours'
where id = (select v from rasha_state where k = 'direct_c');
update public.conversations set last_activity_at = now() - interval '3 hours'
where id = (select v from rasha_state where k = 'group');

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

-- ------------------------------------------------------------- pin + list
do $$
declare
  v_group uuid := (select v from rasha_state where k = 'group');
  v_direct_b uuid := (select v from rasha_state where k = 'direct_b');
  v_direct_c uuid := (select v from rasha_state where k = 'direct_c');
  v_first record;
  v_next record;
  v_pinned_at timestamptz;
begin
  v_pinned_at := public.set_conversation_pinned(v_group, true);
  if v_pinned_at is null
     or public.set_conversation_pinned(v_group, true) <> v_pinned_at then
    raise exception 'pin / idempotent pin wrong';
  end if;
  -- The oldest chat, pinned, leads; activity orders the rest, and the
  -- old v2 list still returns all three without a pin column.
  if (select string_agg(conversation_id::text, ',')
      from public.list_conversations_v3())
       <> v_group || ',' || v_direct_b || ',' || v_direct_c
     or (select count(*) from public.list_conversations_v2()) <> 3 then
    raise exception 'pinned list order wrong';
  end if;
  -- A page ending inside the pinned half resumes with the newest
  -- unpinned chat: nothing skipped at the boundary, nothing repeated.
  select * into v_first from public.list_conversations_v3(null, null, null, 1);
  select * into v_next from public.list_conversations_v3(
    v_first.pinned_at is not null, v_first.last_activity_at,
    v_first.conversation_id, 1);
  if v_first.conversation_id <> v_group
     or v_next.conversation_id <> v_direct_b
     or (select conversation_id from public.list_conversations_v3(
           v_next.pinned_at is not null, v_next.last_activity_at,
           v_next.conversation_id, 1)) <> v_direct_c
     or (select count(*) from public.list_conversations_v3(true)) <> 0 then
    raise exception 'pinned cursor pagination wrong';
  end if;
  -- No direct column write: the RPC is the only way in.
  begin
    update public.conversation_participants set pinned_at = now()
    where conversation_id = v_direct_b;
    raise exception 'pinned_at writable directly';
  exception when insufficient_privilege then null;
  end;
  if public.set_conversation_pinned(v_group, false) is not null then
    raise exception 'unpin return wrong';
  end if;
  if (select pinned_at from public.list_conversations_v3()
      where conversation_id = v_group) is not null then
    raise exception 'unpin list wrong';
  end if;
  perform public.set_conversation_pinned(v_group, true);
end
$$;

-- ------------------------------------------- unified search + starred etc
do $$
declare
  v_group uuid := (select v from rasha_state where k = 'group');
  v_direct_b uuid := (select v from rasha_state where k = 'direct_b');
begin
  if (select conversation_id from public.search_my_conversations('تصميم'))
       <> v_group
     or (select conversation_id from public.search_my_conversations('سلمي'))
       <> v_direct_b
     or (select count(*) from public.search_messages_v2('الكود')) <> 2
     or (select kind || '/' || other_username || '/' || sender_username
         from public.search_messages_v2('الكود')
         where conversation_id = v_direct_b) <> 'direct/salma_dev/caller_a'
     or (select group_title from public.search_messages_v2('الكود')
         where conversation_id = v_group) <> 'تيم التصميم'
     or (select count(*) from public.list_starred_messages_v2()) <> 2
     or (select sender_display_name from public.list_starred_messages_v2()
         where conversation_id = v_group) <> 'المتصل الأول'
     or (select string_agg(username, ',') from public.list_blocked_profiles())
       <> 'blocked_e'
     or (select conversation_id from public.list_shared_groups(
           '22222222-2222-4222-8222-222222222222')) <> v_group
     or (select count(*) from public.list_shared_groups(
           '44444444-4444-4444-8444-444444444444')) <> 0 then
    raise exception 'unified search / starred / blocked / shared wrong';
  end if;
end
$$;

-- --------------------------------------------------------------- contacts
do $$
declare
  v_matched text;
begin
  -- Positions: 1 opted in, 2 default off, 3 blocked by me, 4 blocked
  -- me, 5 myself, 6 unconfirmed, 7 nobody, 8 opted in (plus-stored),
  -- 9 a repeat of 1. Only 1 and 8 may answer, by position.
  select string_agg(matched_index || ':' || username, ','
                    order by matched_index)
    into v_matched
  from public.match_phone_contacts(array[
    '+12025550121', '+12025550122', '+12025550123', '+12025550124',
    '+12025550120', '+12025550125', '+12025550199', '+12025550126',
    '+12025550121']);
  if v_matched is distinct from '1:salma_dev,8:karim_x' then
    raise exception 'contacts matching wrong: %', v_matched;
  end if;
  begin
    perform public.match_phone_contacts(array['01000000000']);
    raise exception 'non-E.164 batch allowed';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.match_phone_contacts('{}'::text[]);
    raise exception 'empty batch allowed';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.match_phone_contacts(
      (select array_agg('+1999000' || lpad(i::text, 4, '0'))
       from generate_series(1, 51) as i));
    raise exception 'oversized batch allowed';
  exception when sqlstate '22023' then null;
  end;
  -- My own setting is mine to change; C's row is not.
  update public.profiles set discoverable_by_phone = true
  where user_id = '33333333-3333-4333-8333-333333333333';
  if (select count(*) from public.match_phone_contacts(
        array['+12025550122'])) <> 0 then
    raise exception 'another profile''s discoverability changed';
  end if;
end
$$;

-- D is in none of A's chats; H has a session but no profile yet.
set local request.jwt.claims =
  '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}';
do $$
begin
  begin
    perform public.set_conversation_pinned(
      (select v from rasha_state where k = 'direct_b'), true);
    raise exception 'non-participant pin allowed';
  exception when sqlstate '42501' then null;
  end;
  if (select count(*) from public.search_messages_v2('الكود')) <> 0
     or (select count(*) from public.list_conversations_v3()) <> 0 then
    raise exception 'stranger read a chat';
  end if;
end
$$;

set local request.jwt.claims =
  '{"sub":"88888888-8888-4888-8888-888888888888","role":"authenticated"}';
do $$
begin
  if public.check_username_available('first_name_h') <> 'available'
     or (select count(*) from public.search_profiles_v2('سلمي')) <> 0 then
    raise exception 'profile-less session rules wrong';
  end if;
  begin
    perform public.match_phone_contacts(array['+12025550121']);
    raise exception 'profile-less contacts matching allowed';
  exception when sqlstate '42501' then null;
  end;
end
$$;

-- Rate limits: fill the windows as owner, then the next call refuses.
reset role;
delete from public.rpc_rate_events
where user_id = '11111111-1111-4111-8111-111111111111';
insert into public.rpc_rate_events (user_id, action, units) values
  ('11111111-1111-4111-8111-111111111111', 'people_search', 50),
  ('11111111-1111-4111-8111-111111111111', 'people_search', 10),
  ('11111111-1111-4111-8111-111111111111', 'contacts_match', 50),
  ('11111111-1111-4111-8111-111111111111', 'contacts_match', 50),
  ('11111111-1111-4111-8111-111111111111', 'contacts_match', 50),
  ('11111111-1111-4111-8111-111111111111', 'contacts_match', 50);

set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
do $$
begin
  begin
    perform public.search_profiles_v2('سلمي');
    raise exception 'people search rate limit missing';
  exception when sqlstate '54000' then null;
  end;
  begin
    perform public.match_phone_contacts(array['+12025550121']);
    raise exception 'contacts rate limit missing';
  exception when sqlstate '54000' then null;
  end;
end
$$;

-- A former member keeps no pin, list row, or search result.
reset role;
delete from public.rpc_rate_events;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';
do $$
declare
  v_group uuid := (select v from rasha_state where k = 'group');
begin
  perform public.set_conversation_pinned(v_group, true);
  perform public.leave_group(v_group);
  begin
    perform public.set_conversation_pinned(v_group, false);
    raise exception 'former member pin allowed';
  exception when sqlstate '42501' then null;
  end;
  if exists (select 1 from public.list_conversations_v3()
             where conversation_id = v_group)
     or (select count(*) from public.search_messages_v2('الجروب')) <> 0 then
    raise exception 'former member kept a window into the group';
  end if;
end
$$;

rollback;

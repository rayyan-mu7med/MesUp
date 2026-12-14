-- اختبارات RLS لجداول Spike مصادقة MesUp بمعرفات مصنوعة بالكامل.
--
-- اتشغل في 2026-12-13 على Postgres حقيقي محلي عبر PGlite 17.5
-- (local_harness.sql + migration الـSpike + الملف ده، ثم المرحلة الثالثة
-- فوقها) ونجح. ده إثبات SQL وRLS على Postgres عادي بهيكل auth.uid() ضيق.
-- Realtime وAuth الحقيقيين
-- بره الملف ده خالص وخطواتهم في docs/supabase-auth-spike-setup.md.
--
-- كل حاجة في معاملة واحدة بتنتهي بـrollback، فمفيش بيانات بتفضل.
-- الشخصيات: أ عضو في غرفتين، ب عضو في الأولى وغريب عن التانية
-- رغم معرفته بمعرفها، ج غريب خالص، وبعدين anon.

begin;

insert into public.auth_spike_rooms (id) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');

insert into public.auth_spike_members (room_id, user_id) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   '11111111-1111-4111-8111-111111111111'),
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   '22222222-2222-4222-8222-222222222222'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   '11111111-1111-4111-8111-111111111111');

insert into public.auth_spike_messages (room_id, sender_id, body) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   '11111111-1111-4111-8111-111111111111', 'seed-room-one'),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
   '11111111-1111-4111-8111-111111111111', 'seed-room-two');

-- أ: عضو في الغرفتين.
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';

do $$
begin
  if (select count(*) from public.auth_spike_rooms) <> 2 then
    raise exception 'member A should see both rooms';
  end if;
  if (select count(*) from public.auth_spike_members) <> 2 then
    raise exception 'member A should see only own two membership rows';
  end if;
  if (select count(*) from public.auth_spike_messages) <> 2 then
    raise exception 'member A should see both seeded messages';
  end if;
end
$$;

insert into public.auth_spike_messages (room_id, sender_id, body) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   '11111111-1111-4111-8111-111111111111', 'from-a');

do $$
begin
  begin
    insert into public.auth_spike_messages (room_id, sender_id, body) values
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '22222222-2222-4222-8222-222222222222', 'impersonated');
    raise exception 'impersonating another member was allowed';
  exception when insufficient_privilege then null;
  end;

  begin
    update public.auth_spike_messages set body = 'edited';
    raise exception 'client update was allowed';
  exception when insufficient_privilege then null;
  end;

  begin
    delete from public.auth_spike_messages;
    raise exception 'client delete was allowed';
  exception when insufficient_privilege then null;
  end;

  begin
    insert into public.auth_spike_rooms default values;
    raise exception 'client room creation was allowed';
  exception when insufficient_privilege then null;
  end;

  begin
    insert into public.auth_spike_members (room_id, user_id) values
      ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
       '33333333-3333-4333-8333-333333333333');
    raise exception 'client membership change was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

-- ب: عضو في الأولى، وغريب عن التانية رغم معرفته بمعرفها.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}';

do $$
begin
  if (select count(*) from public.auth_spike_rooms) <> 1 then
    raise exception 'member B should see one room only';
  end if;
  if (select count(*) from public.auth_spike_members) <> 1 then
    raise exception 'member B should see only own membership row';
  end if;
  if (select count(*) from public.auth_spike_messages
      where room_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') <> 2 then
    raise exception 'member B should see room one messages';
  end if;
  if (select count(*) from public.auth_spike_messages
      where room_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb') <> 0 then
    raise exception 'known room id leaked room two messages to B';
  end if;

  begin
    insert into public.auth_spike_messages (room_id, sender_id, body) values
      ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
       '22222222-2222-4222-8222-222222222222', 'stranger-write');
    raise exception 'stranger insert into known room was allowed';
  exception when insufficient_privilege or foreign_key_violation then null;
  end;
end
$$;

insert into public.auth_spike_messages (room_id, sender_id, body) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
   '22222222-2222-4222-8222-222222222222', 'from-b');

-- ج: حساب مسجل غريب خالص.
reset role;
set local role authenticated;
set local request.jwt.claims =
  '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated"}';

do $$
begin
  if (select count(*) from public.auth_spike_rooms) <> 0
     or (select count(*) from public.auth_spike_members) <> 0
     or (select count(*) from public.auth_spike_messages) <> 0 then
    raise exception 'stranger C saw spike rows';
  end if;

  begin
    insert into public.auth_spike_messages (room_id, sender_id, body) values
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '33333333-3333-4333-8333-333333333333', 'stranger-write');
    raise exception 'stranger C insert was allowed';
  exception when insufficient_privilege or foreign_key_violation then null;
  end;
end
$$;

-- anon: مفيش منح أصلًا، فالقراءة والكتابة أخطاء صلاحية مش صفر صفوف.
reset role;
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

do $$
begin
  begin
    perform count(*) from public.auth_spike_rooms;
    raise exception 'anon read rooms';
  exception when insufficient_privilege then null;
  end;
  begin
    perform count(*) from public.auth_spike_members;
    raise exception 'anon read members';
  exception when insufficient_privilege then null;
  end;
  begin
    perform count(*) from public.auth_spike_messages;
    raise exception 'anon read messages';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.auth_spike_messages (room_id, sender_id, body) values
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
       '33333333-3333-4333-8333-333333333333', 'anon-write');
    raise exception 'anon insert was allowed';
  exception when insufficient_privilege then null;
  end;
end
$$;

reset role;
rollback;

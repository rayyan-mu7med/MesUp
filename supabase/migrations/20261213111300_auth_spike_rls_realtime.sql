-- Spike مصادقة MesUp: جداول إثبات RLS وRealtime قابلة للحذف فقط.
--
-- دي مش نموذج شات المنتج، وما اتطبقتش على أي مشروع وقت كتابتها.
-- مفيش هنا جداول ربط Telegram ولا schema خاصة: سجل الربط الخاص قراره
-- Cloudflare D1 عبر binding في الـWorker، وSupabase صاحب Phone OTP
-- والجلسة والبيانات وRLS بس. التفاصيل وحدود القرار في docs/auth-spike.md،
-- وخطوات التهيئة في docs/supabase-auth-spike-setup.md.
-- الحذف بعد البوابة من supabase/spike-teardown.sql، وهو مش migration
-- ومش بيشتغل تلقائيًا.
--
-- قواعد مقصودة:
-- - الغرف والعضوية بتتزرع إداريًا بس (SQL Editor بدور postgres) بعد ما
--   حسابا الفريق يتعملوا فعلًا. العميل مالوش إدخال غرف أو عضوية أصلًا.
-- - مفيش مفتاح خارجي لـauth.users قصدًا في جداول إثبات قابلة للحذف:
--   العضوية بتتزرع بمعرفات متحقق منها من لوحة Supabase، والاختبارات
--   المحلية تستخدم معرفات مصنوعة، والحذف ما يرتبطش بـschema المصادقة.
--   نموذج المنتج في مرحلته لازم يحسم الربط بـauth.users أو ملفات،
--   وما يتنقلش الشكل ده كما هو.
-- - RLS مفعلة من غير force، فدور مالك الجداول (postgres في SQL Editor)
--   يقدر يزرع وينضف. أدوار الواجهة anon وauthenticated محكومة
--   بالمنح والسياسات اللي تحت بس.

create table public.auth_spike_rooms (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now()
);

create table public.auth_spike_members (
  room_id uuid not null
    references public.auth_spike_rooms (id) on delete cascade,
  user_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

-- سياسات RLS بتسأل دايمًا «هل المستخدم الحالي عضو؟» فالفهرس ده
-- بيخلي فحص كل حدث Realtime رخيص، زي ما وثائق Supabase بتنصح.
create index auth_spike_members_user_idx
  on public.auth_spike_members (user_id, room_id);

create table public.auth_spike_messages (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null,
  sender_id uuid not null,
  body text not null check (char_length(body) between 1 and 500),
  created_at timestamptz not null default now(),
  -- العضوية قيد قاعدة بيانات فوق RLS: مفيش رسالة من غير صف عضوية
  -- لنفس الغرفة والمرسل، حتى لو سياسة اتكتبت غلط بعدين.
  foreign key (room_id, sender_id)
    references public.auth_spike_members (room_id, user_id)
    on delete cascade
);

create index auth_spike_messages_room_created_idx
  on public.auth_spike_messages (room_id, created_at desc, id desc);

comment on table public.auth_spike_rooms is
  'Disposable MesUp auth spike proof table. Not the product chat model.';
comment on table public.auth_spike_members is
  'Disposable MesUp auth spike proof table. Seeded administratively only.';
comment on table public.auth_spike_messages is
  'Disposable MesUp auth spike proof table for RLS and Realtime INSERTs.';

alter table public.auth_spike_rooms enable row level security;
alter table public.auth_spike_members enable row level security;
alter table public.auth_spike_messages enable row level security;

-- الافتراضي المنع: سحب كل حاجة الأول، وبعدين منح أضيق ما يحتاجه
-- الإثبات. anon مالوش أي منح ولا سياسة. مفيش update أو delete
-- أو إدخال غرف وعضوية لأي دور واجهة.
revoke all on table public.auth_spike_rooms
  from public, anon, authenticated;
revoke all on table public.auth_spike_members
  from public, anon, authenticated;
revoke all on table public.auth_spike_messages
  from public, anon, authenticated;

grant select on table public.auth_spike_rooms to authenticated;
grant select on table public.auth_spike_members to authenticated;
grant select, insert on table public.auth_spike_messages to authenticated;

-- العضو يشوف صف عضويته هو بس. السياسة دي ما بتشيرش لجدولها، فمفيش
-- تكرار RLS، واستعلامات exists اللي تحت بتلاقي صف المستخدم الحالي
-- لأنه الصف الوحيد الظاهر له. عشان كده مفيش احتياج لدالة بصلاحيات
-- واسعة تتجاوز RLS.
create policy auth_spike_members_select_own
  on public.auth_spike_members
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy auth_spike_rooms_select_member
  on public.auth_spike_rooms
  for select to authenticated
  using (
    exists (
      select 1
      from public.auth_spike_members as m
      where m.room_id = auth_spike_rooms.id
        and m.user_id = (select auth.uid())
    )
  );

create policy auth_spike_messages_select_member
  on public.auth_spike_messages
  for select to authenticated
  using (
    exists (
      select 1
      from public.auth_spike_members as m
      where m.room_id = auth_spike_messages.room_id
        and m.user_id = (select auth.uid())
    )
  );

-- الإدخال باسم النفس بس وللعضو بس: انتحال sender_id لعضو تاني
-- بيرفضه الشرط الأول، والغريب بيرفضه الشرط التاني وقيد العضوية.
create policy auth_spike_messages_insert_member_self
  on public.auth_spike_messages
  for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and exists (
      select 1
      from public.auth_spike_members as m
      where m.room_id = auth_spike_messages.room_id
        and m.user_id = (select auth.uid())
    )
  );

-- Realtime بالطريقة الرسمية: جدول الرسائل بس يدخل publication
-- اسمها supabase_realtime، مع منح select وسياسة select اللي فوق.
-- قصدًا مفيش replica identity full: وثائق Supabase بتقول إن أحداث
-- الحذف ما بتتفحصش بـRLS، فبنخلي الافتراضي عشان حدث الحذف ما يحملش
-- غير المفتاح الأساسي، والعميل التجريبي يشترك في INSERT بس وبفلتر
-- غرفة واحدة. الغرف والعضوية بره الـpublication خالص.
do $$
begin
  if not exists (
    select 1 from pg_publication where pubname = 'supabase_realtime'
  ) then
    raise exception
      'supabase_realtime publication is missing; run this on Supabase or after supabase/tests/local_harness.sql';
  end if;

  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'auth_spike_messages'
  ) then
    execute
      'alter publication supabase_realtime add table public.auth_spike_messages';
  end if;
end
$$;

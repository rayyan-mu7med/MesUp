-- هيكل محلي لتشغيل migration واختبارات Spike على Postgres عادي.
--
-- ممنوع يتشغل على Supabase مستضاف أو محلي: الأدوار وauth.uid()
-- والـpublication موجودين هناك أصلًا، والملف ده بيحاكي أضيق جزء
-- منهم بس عشان اختبار RLS من غير Supabase حقيقي. المحاكاة دي مش
-- إثبات لسلوك Supabase Auth أو Realtime.
--
-- الترتيب على Postgres عادي فاضي:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/local_harness.sql
--   psql -v ON_ERROR_STOP=1 -f supabase/migrations/20261213111300_auth_spike_rls_realtime.sql
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/auth_spike_rls_test.sql

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'create role anon nologin';
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'create role authenticated nologin';
  end if;
end
$$;

create schema if not exists auth;

-- أضيق محاكاة ممكنة لمرجع profiles في مسودة المرحلة الثالثة.
-- على Supabase الجدول الحقيقي موجود ولا يُشغّل هذا الملف أصلًا.
create table if not exists auth.users (
  id uuid primary key
);

-- نفس عقد Supabase اللي السياسات معتمدة عليه: معرف المستخدم من
-- claim اسمها sub في request.jwt.claims، وفاضي لو مفيش جلسة.
create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select nullif(
    current_setting('request.jwt.claims', true)::jsonb ->> 'sub', ''
  )::uuid
$$;

grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
grant usage on schema public to anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_publication where pubname = 'supabase_realtime'
  ) then
    execute 'create publication supabase_realtime';
  end if;
end
$$;

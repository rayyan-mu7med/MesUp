-- حذف جداول Spike مصادقة MesUp بعد بوابة المرحلة الثانية.
--
-- ده مش migration ومش بيشتغل تلقائيًا. يتشغل يدويًا مرة واحدة على
-- mesup-dev بس، بعد ما أدلة RLS وRealtime تتسجل في docs/auth-spike.md
-- وبقرار صريح، لأن الحذف نهائي لبيانات الإثبات التجريبية.
-- ما بيلمسش Auth ولا المستخدمين ولا أي جدول منتج.

do $$
begin
  if exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'auth_spike_messages'
  ) then
    execute
      'alter publication supabase_realtime drop table public.auth_spike_messages';
  end if;
end
$$;

drop table if exists public.auth_spike_messages;
drop table if exists public.auth_spike_members;
drop table if exists public.auth_spike_rooms;

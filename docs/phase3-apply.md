# تطبيق المرحلة الثالثة على mesup-dev (متصفح، SQL Editor)

تعليمات دقيقة لمهمة متصفح واحدة. الحالة وقت الكتابة 2026-12-13:
`supabase/migrations/20261213145500_phase3_direct_chat.sql` مختبرة على
Postgres محلي حقيقي (PGlite ‏17.5 و19.0، مع اختبارات RLS وrollback وإعادة
تطبيق؛ الأدلة في [تحضير المرحلة الثالثة](phase3-local-preparation.md))،
و**اتطبّقت عن بُعد** كما في قسم النتيجة تحت. حسابا مصادقة بموافقة موجودان، والتسجيل OFF
وعدد المستخدمين 2 (اتأكد 14:55 EET)، من غير أي معرفات في الملفات.

## نتيجة التطبيق (2026-12-13)

الـmigration اتطبّقت عن بُعد على `mesup-dev` في 2026-12-13 (Postgres 17.12، مرة واحدة في SQL Editor بنتيجة Success، من كوميت `d043e7652cadc66e4d2bc4d8957648a083448e6c`): 6 جداول منتج كلها RLS، و11 سياسة، وpublication الـRealtime فيها `auth_spike_messages` و`messages` و`user_inbox`، ومنح `anon` صفر، و7 RPCs كلها security definer، و`profiles`/`conversations`/`messages` صفر صفوف، ومستخدمو المصادقة 2 والتسجيل OFF، من غير أي معرفات شخصية. ملحوظة شفافية: حافظة المتصفح ما كانتش متاحة، فالنص الكامل اتنقل واتفخصت بدايته ونهايته عند السطر 661؛ التحقق البنيوي طابق المتوقع، والاختبار الحي بالحسابين لسه مطلوب. التسجيل فضل OFF، ومفيش فتح تسجيل ولا لمس لأسرار أو بيانات شخصية. الاختبار الحي بالحسابين الموجودين (ملفات وبحث ورسائل وRealtime وغير مقروء وقراءة وrefresh) لسه هو البوابة الجاية، ومفيش ادعاء تشفير من الطرف للطرف.

## حدود ملزمة

- مشروع `mesup-dev` بس. لو اللوحة على مشروع تاني أو مش متأكد، اقف.
- ممنوع فتح التسجيل، وممنوع لمس إعدادات Auth أو الـHook أو الأسرار أو
  كلمات السر أو مفاتيح API، وممنوع نسخ أو عرض أي سر.
- ممنوع تشغيل `supabase/tests/local_harness.sql` أو ملفات الاختبار أو
  `supabase/spike-teardown.sql` أو `supabase/phase3-rollback.sql` في المهمة
  دي. جداول Spike لو موجودة تتساب، ولو مش موجودة ما تتطبقش هنا؛ المرحلة
  الثالثة مستقلة عنها واتختبر تعايشهما محليًا.
- مفيش استعلام يرجّع بيانات شخصية: لا أرقام ولا إيميلات ولا معرفات
  مستخدمين ولا نصوص رسائل. العدد بس.
- أي خطأ أو نتيجة غير متوقعة: اقف وبلّغ بنص الخطأ، وما تعيدش التشغيل
  ولا تصلّح يدويًا ولا تحذف حاجة.

## 1. فحوص قبلية (قراءة بس)

في SQL Editor شغّل الاستعلام ده الأول وسجّل نتيجته كاملة:

```sql
select current_setting('server_version') as postgres_version,
  (select count(*) from auth.users) as auth_user_count,
  exists (select 1 from pg_publication
          where pubname = 'supabase_realtime') as realtime_publication,
  exists (select 1 from pg_roles where rolname = 'anon') as anon_role,
  exists (select 1 from pg_roles where rolname = 'authenticated') as auth_role,
  to_regprocedure('auth.uid()') is not null as auth_uid_fn,
  exists (select 1 from pg_namespace where nspname = 'private') as private_schema;

select tablename from pg_tables where schemaname = 'public' order by 1;

select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('search_profiles','create_direct_conversation',
    'send_direct_message','mark_conversation_read',
    'list_direct_conversations','get_direct_messages',
    'get_conversation_read_state')
order by 1;

select schemaname, tablename from pg_publication_tables
where pubname = 'supabase_realtime' order by 1, 2;
```

**كمّل بس لو كل ده صح، وإلا اقف وبلّغ:**

- Postgres نسخة 15 أو أحدث (الـmigration بتستخدم
  `on delete set null (column)`).
- `auth_user_count = 2`، والـpublication والدوران و`auth.uid()` موجودين.
- `private_schema = false`.
- مفيش أي جدول منتج موجود: `profiles` أو `user_blocks` أو `conversations`
  أو `conversation_participants` أو `messages` أو `user_inbox`، ومفيش أي
  دالة من السبع اللي فوق.
- جداول `auth_spike_rooms/members/messages` وجودها أو غيابها يتسجل بس،
  مش سبب توقف ومش بتتلمس. أي جدول عام تاني غير متوقع: اقف وبلّغ باسمه بس.

## 2. التطبيق

1. الصق محتوى `supabase/migrations/20261213145500_phase3_direct_chat.sql`
   **بالحرف وكاملًا** في استعلام SQL Editor جديد، من غير تعديل ولا حذف
   تعليقات ولا إضافة `begin/commit`، وشغّله مرة واحدة.
2. لو رجع خطأ: اقف فورًا، سجّل نص الخطأ، وشغّل استعلام جداول `public` من
   الفحوص القبلية بس عشان نعرف هل اتطبق جزئيًا، وبلّغ. ما تعيدش ولا
   تتراجع من نفسك.

## 3. تحقق بعد التطبيق (من غير بيانات شخصية)

```sql
select tablename, rowsecurity from pg_tables
where schemaname = 'public'
  and tablename in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox')
order by 1;

select count(*) as phase3_policies from pg_policies
where schemaname = 'public'
  and tablename in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox');

select tablename from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public' order by 1;

select count(*) as anon_table_grants
from information_schema.role_table_grants
where grantee = 'anon' and table_schema = 'public'
  and table_name in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox');

select proname, prosecdef from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('search_profiles','create_direct_conversation',
    'send_direct_message','mark_conversation_read',
    'list_direct_conversations','get_direct_messages',
    'get_conversation_read_state')
order by 1;

select (select count(*) from public.profiles) as profiles,
  (select count(*) from public.conversations) as conversations,
  (select count(*) from public.messages) as messages,
  (select count(*) from auth.users) as auth_user_count;
```

المتوقع: 6 جداول وكلها `rowsecurity = true`، و`phase3_policies = 11`،
والـpublication فيها `messages` و`user_inbox` (زائد `auth_spike_messages`
لو جداول Spike كانت موجودة)، و`anon_table_grants = 0`، والسبع دوال
`prosecdef = true`، وصفوف المنتج صفر و`auth_user_count = 2`. أي اختلاف
يتبلّغ زي ما هو من غير إصلاح يدوي.

بعدها اتأكد بصريًا إن **Allow new users to sign up** لسه OFF من غير ما
تغيّرها، وبلّغ: نتيجة الفحوص القبلية (بما فيها حالة جداول Spike)، ونجاح
التشغيل أو خطأه، ونتائج التحقق، وحالة التسجيل. ما تبلّغش أي معرف أو سر.

## Rollback

`supabase/phase3-rollback.sql` جاهز ومختبر محليًا (حذف ثم إعادة تطبيق
ناجحة على PostgreSQL 17.5)، لكنه **مدمّر** وبيحذف جداول المرحلة الثالثة
وبياناتها، فمش جزء من مهمة التطبيق. يتشغل على `mesup-dev` بس وبقرار صريح
منفصل، وقبل ما مستخدمون حقيقيون يعتمدوا على البيانات أو بعد نسخة
احتياطية متأكدة. ما بيلمسش Auth ولا جداول Spike ولا التسجيل.

## بعد التطبيق (مهمات منفصلة)

اختبار حي بالحسابين الموجودين: إنشاء ملفين، وبحث باسم مستخدم، وشات فردي،
وRealtime INSERT للمحادثة المفتوحة وإشارة صندوق الوارد، وغير مقروء وقراءة،
وrefresh وخروج. لحد ما ده ينجح، Realtime والشات الحي غير مثبتين، ومفيش
ادعاء تشفير من الطرف للطرف.

## نشر واجهة الشات (2026-12-13)

اتنشرت واجهة الشات كأصول Cloudflare ثابتة على
<https://mesup-dev.rayyan-mu.workers.dev> (نفس `mesup-dev`، من غير لمس Worker
المصادقة أو أسراره أو D1 أو `ALLOWED_ORIGINS`، ومن غير تغيير Supabase أو فتح
تسجيل). `npm run check` نجح بـ93 اختبارًا، وفحص بصري محلي بمحاكاة لقائمة
المحادثات والمحادثة المفتوحة على موبايل وديسكتوب في الفاتح والغامق طلع بصفر
فيض أفقي؛ بانر التحديث الفوري في المحاكاة متوقع لأن مفيش WebSocket محلي.
اتحقق حيًا إن الصفحة وأصل JavaScript ومسار SPA و`/health` بيرجعوا 200، وإن
الحزمة فيها رابطا Supabase والـWorker العامان. المفتاح العام وقت البناء بس،
مش في Git أو الوثائق. لسه الاختبار الحي بالحسابين هو اللي يثبت الشات وRealtime.

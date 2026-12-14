# تطبيق أدوات الرسائل على mesup-dev (متصفح، SQL Editor)

تعليمات دقيقة لمهمة متصفح واحدة. الحالة وقت الكتابة 2026-12-13:
`supabase/migrations/20261213160000_message_tools.sql` مختبرة على Postgres
محلي حقيقي (PGlite ‏17.5 و19.0: الـharness ثم المرحلة الثالثة ثم الـmigration
ثم `supabase/tests/message_tools_test.sql` ثم اختبارات المرحلة الثالثة، وكلها
نجحت؛ 10 جداول منتج كلها RLS و15 سياسة والـpublication فضلت `messages`
و`user_inbox` بس)، و**لسه ما اتطبّقتش عن بُعد**. ده إثبات لسلوك SQL وRLS
وRPC محليًا، مش إثبات لتوصيل Supabase Auth أو Realtime حيًا. حسابا مصادقة
بموافقة موجودان والتسجيل OFF، من غير أي معرفات في الملفات.

اللي بتضيفه: رد مقتبس في نفس المحادثة، وتفاعل واحد لكل مستخدم لكل رسالة من
قائمة إيموجي ثابتة، وتعديل رسالتك خلال 15 دقيقة، وحذف عند الجميع خلال يومين
(tombstone بنص فاضي)، وحذف عندي ونجوم خاصة، وتثبيت رسالة واحدة لكل محادثة
فردية، وتحويل نص لمحادثة فردية موجودة، وبحث رسائل محدود بمحادثاتك. **مفيش
أي دالة موجودة بتتستبدل أو بتتغير باراميتراتها**؛ الرد والتحويل دوال جديدة
بتنده `send_direct_message`، والواجهة المنشورة تفضل شغالة زي ما هي (القراءة
القديمة أصلًا بتخفي `deleted_at`، فالـtombstone ما بيوصلهاش).

## حدود ملزمة

- مشروع `mesup-dev` بس. لو اللوحة على مشروع تاني أو مش متأكد، اقف.
- ممنوع فتح التسجيل، وممنوع لمس إعدادات Auth أو الـHook أو الأسرار أو كلمات
  السر أو مفاتيح API، وممنوع نسخ أو عرض أي سر.
- ممنوع تشغيل `supabase/tests/local_harness.sql` أو ملفات الاختبار أو أي
  ملف rollback أو teardown في المهمة دي.
- مفيش استعلام يرجّع بيانات شخصية: لا أرقام ولا إيميلات ولا معرفات
  مستخدمين ولا نصوص رسائل. العدد والبنية بس.
- أي خطأ أو نتيجة غير متوقعة: اقف وبلّغ بنص الخطأ، وما تعيدش التشغيل ولا
  تصلّح يدويًا ولا تحذف حاجة.

## 1. فحوص قبلية (قراءة بس)

في SQL Editor شغّل دول الأول وسجّل النتيجة كاملة:

```sql
select current_setting('server_version') as postgres_version,
  (select count(*) from auth.users) as auth_user_count,
  exists (select 1 from pg_publication
          where pubname = 'supabase_realtime') as realtime_publication,
  to_regprocedure('auth.uid()') is not null as auth_uid_fn;

select tablename from pg_tables where schemaname = 'public' order by 1;

select column_name from information_schema.columns
where table_schema = 'public' and table_name = 'messages' order by 1;

select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.messages'::regclass and contype = 'c' order by 1;

select (select count(*) from public.messages) as messages,
  (select count(*) from public.messages where deleted_at is not null)
    as already_deleted,
  (select count(*) from public.conversations) as conversations,
  (select count(*) from public.profiles) as profiles;

select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('send_direct_reply','forward_direct_message',
    'edit_direct_message','delete_message_for_everyone',
    'delete_message_for_me','set_message_reaction',
    'remove_message_reaction','set_message_starred','pin_direct_message',
    'unpin_direct_message','get_pinned_direct_message',
    'get_direct_messages_v2','list_starred_messages','search_messages')
order by 1;

select schemaname, tablename from pg_publication_tables
where pubname = 'supabase_realtime' order by 1, 2;
```

**كمّل بس لو كل ده صح، وإلا اقف وبلّغ:**

- Postgres نسخة 15 أو أحدث، و`auth_user_count = 2`، والـpublication
  و`auth.uid()` موجودين، والتسجيل لسه OFF في اللوحة (ملاحظة بس، ما تلمسوش).
- جداول المرحلة الثالثة الستة موجودة (`profiles` و`user_blocks`
  و`conversations` و`conversation_participants` و`messages` و`user_inbox`)،
  ومفيش أي جدول جديد من الأربعة (`message_reactions` أو `starred_messages`
  أو `hidden_messages` أو `pinned_messages`)، ومفيش أي دالة من الأربع عشرة
  اللي فوق. جداول Spike وجودها أو غيابها يتسجل بس ومش بتتلمس؛ أي جدول عام
  تاني غير متوقع: اقف وبلّغ باسمه بس.
- أعمدة `messages` هي بتاعة المرحلة الثالثة بس، من غير
  `reply_to_message_id` أو `edited_at` أو `forwarded`.
- قيد النص اسمه بالحرف `messages_body_check` وتعريفه هو حد 1 لـ4000 حرف غير
  فاضي بس (شكل الصياغة ممكن يختلف بسيطًا بين النسخ). الـmigration بتحذف
  القيد بالاسم ده؛ لو الاسم أو المعنى مختلف، اقف — ما تخمّنش اسمًا تاني.
- `already_deleted = 0`. القيد الجديد بيفرض نصًا فاضيًا على أي صف محذوف،
  فصف محذوف قديم بنصه هيوقّع التطبيق؛ وده قرار بيانات مش إصلاح يدوي.
- سجّل أعداد الصفوف؛ لازم تفضل زي ما هي بعد التطبيق بالحرف.

## 2. التطبيق

1. الصق محتوى `supabase/migrations/20261213160000_message_tools.sql`
   **بالحرف وكاملًا** في استعلام SQL Editor جديد، من غير تعديل ولا حذف
   تعليقات ولا إضافة `begin/commit`، واتأكد قبل التشغيل إن البداية
   والنهاية وقائمة الإيموجي الثمانية في قيد `message_reactions` وصلوا سليمين
   من غير تشويه نسخ، وشغّله مرة واحدة بس.
2. لو رجع خطأ: اقف فورًا، سجّل نص الخطأ، وشغّل استعلام جداول `public` من
   الفحوص القبلية بس عشان نعرف هل اتطبق جزئيًا، وبلّغ. ما تعيدش ولا تتراجع
   من نفسك.

## 3. تحقق بعد التطبيق (من غير بيانات شخصية)

```sql
select tablename, rowsecurity from pg_tables
where schemaname = 'public'
  and tablename in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox',
    'message_reactions','starred_messages','hidden_messages',
    'pinned_messages')
order by 1;

select count(*) as product_policies from pg_policies
where schemaname = 'public'
  and tablename in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox',
    'message_reactions','starred_messages','hidden_messages',
    'pinned_messages');

select tablename from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public' order by 1;

select count(*) as anon_table_grants
from information_schema.role_table_grants
where grantee = 'anon' and table_schema = 'public'
  and table_name in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox',
    'message_reactions','starred_messages','hidden_messages',
    'pinned_messages');

-- بالاسم صراحة: 7 بتاعة المرحلة الثالثة + 14 جديدة = 21 دالة عامة.
-- مساعدات private مش في القائمة دي أصلًا، فمفيش رقم إجمالي ملتبس.
select proname, prosecdef from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('search_profiles','create_direct_conversation',
    'send_direct_message','mark_conversation_read',
    'list_direct_conversations','get_direct_messages',
    'get_conversation_read_state',
    'send_direct_reply','forward_direct_message','edit_direct_message',
    'delete_message_for_everyone','delete_message_for_me',
    'set_message_reaction','remove_message_reaction','set_message_starred',
    'pin_direct_message','unpin_direct_message','get_pinned_direct_message',
    'get_direct_messages_v2','list_starred_messages','search_messages')
order by 1;

select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid in ('public.messages'::regclass,
                   'public.message_reactions'::regclass)
  and contype = 'c' order by 1;

select (select count(*) from public.messages) as messages,
  (select count(*) from public.conversations) as conversations,
  (select count(*) from public.profiles) as profiles,
  (select count(*) from public.message_reactions) as reactions,
  (select count(*) from public.starred_messages) as starred,
  (select count(*) from public.hidden_messages) as hidden,
  (select count(*) from public.pinned_messages) as pinned,
  (select count(*) from auth.users) as auth_user_count;
```

المتوقع: 10 جداول منتج وكلها `rowsecurity = true`، و`product_policies = 15`
(11 بتاعة المرحلة الثالثة + 4 جداد، واحدة select لكل جدول جديد)،
والـpublication **ما اتغيرتش** (`messages` و`user_inbox`، زائد
`auth_spike_messages` لو كانت موجودة قبلها — الجداول الجديدة مش فيها قصدًا)،
و`anon_table_grants = 0`، والـ21 دالة المسماة كلها موجودة مرة واحدة وكلها
`prosecdef = true`، وقيد `messages_body_check` بقى: حي 1 لـ4000 أو محذوف
بنص فاضي، وقيد التفاعلات فيه الإيموجي الثمانية سليمة، وأعداد
الرسائل والمحادثات والملفات زي قبل التطبيق بالحرف والجداول الأربعة الجديدة
صفر و`auth_user_count = 2`. أي اختلاف يتبلّغ زي ما هو من غير إصلاح يدوي.

بعدها البوابة الحية بالحسابين الموجودين بس: رد مقتبس، وتفاعل وتغييره
وشيله، وتعديل جوه النافذة، وحذف عند الجميع يبان tombstone عند الطرف التاني
من غير نص، وحذف عندي ما يبانش عند الطرف التاني، ونجمة وتثبيت وتحويل وبحث،
وإن إشارة `user_inbox` بتوصّل التحديث من غير polling ومن غير طلبات Worker.
مفيش ادعاء تشفير من الطرف للطرف، والحذف عند الجميع بيمسح الصف الحي مش
النسخ الاحتياطية ولا سكرين شوت الطرف التاني.

## التراجع (قرار منفصل، مش خطوة في المهمة دي)

مفيش ملف rollback جاهز للتشغيل، والتراجع مدمّر ومحتاج قرار صريح لوحده:

- حذف الجداول الأربعة والدوال الأربع عشرة والأعمدة الثلاثة بيضيّع
  التفاعلات والنجوم والإخفاء والتثبيت والردود المقتبسة وعلامات التعديل
  والتحويل نهائيًا.
- قيد النص الأصلي **ما يرجعش زي ما كان لو فيه tombstones**: صف محذوف نصه
  فاضي بيكسر حد «1 لـ4000 دايمًا». يا إما القيد الجديد يفضل، يا إما صفوف
  الـtombstone تتحذف فعليًا — وده بيكسر مؤشرات القراءة وآخر رسالة والردود
  اللي بتشاور عليها. ده قرار بيانات، مش سطر في سكريبت تراجع.
- التعديلات والحذف عند الجميع اللي حصلت فعلًا ما بتترجعش: النص القديم مش
  متخزن في حتة تانية قصدًا.

عشان كده أي مشكلة بعد التطبيق تتبلّغ وتتوقف عندها الواجهة الجديدة،
والواجهة القديمة أصلًا شغالة على نفس السكيما، لحد ما يتاخد قرار.

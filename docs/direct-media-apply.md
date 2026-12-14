# تطبيق وسائط المحادثات الفردية الخاصة على mesup-dev (متصفح، SQL Editor)

تعليمات دقيقة لمهمة متصفح واحدة. الحالة وقت الكتابة 2026-12-13:
`supabase/migrations/20261213180000_direct_media.sql` مختبرة على Postgres محلي
حقيقي (PGlite ‏17.5: الـharness ثم `supabase/tests/local_storage_harness.sql` ثم
المرحلة الثالثة ثم أدوات الرسائل ثم الـmigration ثم
`supabase/tests/direct_media_test.sql` ثم اختبارات أدوات الرسائل والمرحلة
الثالثة، وكلها نجحت؛ 11 جدول منتج كلها RLS و15 سياسة عامة و3 سياسات Storage
والـpublication فضلت `messages` و`user_inbox` بس)، و**لسه ما اتطبّقتش عن بُعد
ومفيش bucket بعيد اتعمل**. الـstorage harness محاكاة صفوف بس: ده إثبات لسلوك
SQL وRLS وRPC محليًا، **مش إثبات لـStorage API المستضاف ولا رفع TUS ولا الروابط
الموقعة ولا فرض الـbucket لحدوده ولا مفاتيح الـmetadata اللي الخدمة بتكتبها**.
البوابة الحية تحت لازم تتحقق من `size` و`mimetype` قبل ما حد يعتمد على
الـfinalize، ومفيش ادعاء جاهزية قبلها.

اللي بتضيفه: bucket خاص `mesup-direct-media` (حد 10 MiB للملف وقائمة MIME
مغلقة: WebP/JPEG و`audio/webm` وPDF/TXT/CSV وDOCX/XLSX/PPTX وODT/ODS/ODP؛
مفيش فيديو أو GIF أو SVG أو HTML أو ZIP أو تنفيذي)، وجدول `message_attachments`
من غير أي grant أو سياسة للعميل، وحجز ثم رفع على مسارات خادمية بالحرف ثم
finalize بيتحقق من الـmetadata بالظبط، وقراءة `get_direct_messages_v3`، وإلغاء
وحذف عند الجميع وتنظيف. الحدود: صورة مخزنة 2 MiB ومصغرة 128 KiB وأبعاد لحد
1600، وصوت 4 MiB و5 دقائق، ومستند 10 MiB، وتعليق 1000 حرف، وانتهاء حجز 30
دقيقة، و3 حجوزات معلقة و10 حجوزات في 10 دقائق و50 في 24 ساعة، وحصة 100 MiB
للمستخدم و800 MiB إجمالًا شاملة المصغرات والمعلق والمحذوف غير المنظف.
القراءات القديمة بقت نص بس، والقائمة والتثبيت والنجوم والبحث بيرجعوا تسمية
عرض، والتعديل والتحويل نص بس، والحذف القديم عند الجميع بيلغي المرفق كمان.
**مفيش E2EE، ومفيش فحص فيروسات أو محتوى**: الـMIME معلن من العميل، والرابط
الموقع شغال لأي حد معاه لحد انتهائه حتى لو الوصول اتلغى في النص.

## حدود ملزمة

- مشروع `mesup-dev` بس. لو اللوحة على مشروع تاني أو مش متأكد، اقف.
- ممنوع فتح التسجيل، وممنوع لمس إعدادات Auth أو الـHook أو الأسرار أو كلمات
  السر أو مفاتيح API، وممنوع نسخ أو عرض أي سر.
- ممنوع تشغيل `supabase/tests/local_harness.sql` أو
  `supabase/tests/local_storage_harness.sql` أو ملفات الاختبار أو أي ملف
  rollback أو teardown في المهمة دي.
- مفيش استعلام يرجّع بيانات شخصية: لا أرقام ولا إيميلات ولا معرفات
  مستخدمين ولا نصوص رسائل ولا مسارات ملفات. العدد والبنية بس.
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

select tablename, rowsecurity from pg_tables
where schemaname = 'public' order by 1;

select count(*) as product_policies from pg_policies
where schemaname = 'public'
  and tablename in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox',
    'message_reactions','starred_messages','hidden_messages',
    'pinned_messages');

select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.messages'::regclass and contype = 'c' order by 1;

select (select count(*) from public.messages) as messages,
  (select count(*) from public.messages where kind <> 'text') as non_text,
  (select count(*) from public.conversations) as conversations,
  (select count(*) from public.profiles) as profiles;

select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('search_profiles','create_direct_conversation',
    'send_direct_message','mark_conversation_read',
    'list_direct_conversations','get_direct_messages',
    'get_conversation_read_state','send_direct_reply',
    'forward_direct_message','edit_direct_message',
    'delete_message_for_everyone','delete_message_for_me',
    'set_message_reaction','remove_message_reaction','set_message_starred',
    'pin_direct_message','unpin_direct_message','get_pinned_direct_message',
    'get_direct_messages_v2','list_starred_messages','search_messages',
    'get_direct_media_capabilities','reserve_direct_media_upload',
    'finalize_direct_media_upload','get_direct_messages_v3',
    'cancel_direct_media_upload','delete_direct_media_for_everyone',
    'acknowledge_direct_media_cleanup','list_direct_media_cleanup')
order by 1;

select schemaname, tablename from pg_publication_tables
where pubname = 'supabase_realtime' order by 1, 2;

select table_name, column_name, data_type, udt_name
from information_schema.columns
where table_schema = 'storage' and table_name in ('buckets','objects')
order by 1, 2;

select id, public from storage.buckets order by 1;

select policyname, cmd, roles from pg_policies
where schemaname = 'storage' order by 1;

select tablename, rowsecurity from pg_tables
where schemaname = 'storage' and tablename in ('buckets','objects')
order by 1;

select has_table_privilege('authenticated', 'storage.objects', 'select')
    as authenticated_select,
  has_table_privilege('authenticated', 'storage.objects', 'insert')
    as authenticated_insert,
  has_table_privilege('authenticated', 'storage.objects', 'delete')
    as authenticated_delete;
```

**كمّل بس لو كل ده صح، وإلا اقف وبلّغ:**

- Postgres نسخة 15 أو أحدث، والـpublication و`auth.uid()` موجودين، والتسجيل
  لسه OFF في اللوحة (ملاحظة بس، ما تلمسوش). سجّل `auth_user_count`؛ لو مختلف
  عن آخر عدد معروف للحسابات الموافقة، اقف وبلّغ بدل ما تفترض.
- جداول المنتج العشرة موجودة وكلها `rowsecurity = true`، و
  `product_policies = 15`، ومفيش `message_attachments`. أي جدول عام تاني غير
  متوقع: اقف وبلّغ باسمه بس.
- الـ21 RPC الموجودة (7 مرحلة ثالثة + 14 أدوات رسائل) كلها حاضرة مرة واحدة،
  ومفيش أي واحدة من الـ8 الجداد اللي في آخر القائمة فوق.
- قيدا `messages` بالحرف: `messages_kind_check` ومعناه `kind = 'text'` بس،
  و`messages_body_check` ومعناه حي 1 لـ4000 أو محذوف بنص فاضي. الـmigration
  بتحذفهم بالاسمين دول؛ لو الاسم أو المعنى مختلف، اقف.
- `non_text = 0`. سجّل أعداد الرسائل والمحادثات والملفات زي ما هي وقت الفحص —
  مفيش رقم رسائل قديم مطلوب — ولازم تفضل زي ما هي بعد التطبيق بالحرف.
- الـpublication فيها `messages` و`user_inbox` (زائد أي جدول Spike كان موجودًا
  أصلًا)، ومش هيتغير.
- سكيما `storage` فيها `buckets` و`objects`، وبالأعمدة اللي الـmigration
  معتمدة عليها بأنواعها: `buckets.id` و`name` نص، و`public` boolean، و
  `file_size_limit` bigint، و`allowed_mime_types` مصفوفة نص، و
  `objects.bucket_id` و`name` نص و`metadata` jsonb. أي عمود ناقص أو نوع
  مختلف: اقف، ما تخمّنش. وRLS شغالة على `storage.objects`، وصلاحيات
  الجدول الأساسية لـ`authenticated` (select وinsert وdelete) موجودة زي ما
  Supabase بيسلمها؛ الـmigration ما بتديش grants على جداول Storage من
  عندها، فلو ناقصة اقف وبلّغ بدل ما تمنح يدويًا.
- **مفيش bucket اسمه `mesup-direct-media`**. الـmigration بتدخله إدخالًا
  صريحًا؛ bucket موجود مجهول الإعدادات ما بيتبناش ولا بيتعدل صامتًا. أي
  bucket تاني يتسجل اسمه بس ومش بيتلمس.
- مفيش سياسات `mesup_direct_media_insert_own_pending` أو
  `mesup_direct_media_select_participant` أو
  `mesup_direct_media_delete_own_not_ready`. و**أي سياسة موجودة أصلًا على
  `storage.objects` لـ`anon` أو `authenticated` أو `public`: اقف وبلّغ**، لأن
  سياسات RLS بتتجمع بـOR وسياسة واسعة قديمة ممكن تفتح الملفات الخاصة مهما
  كانت سياساتنا ضيقة.

## 2. التطبيق

1. الصق محتوى `supabase/migrations/20261213180000_direct_media.sql` **بالحرف
   وكاملًا** في استعلام SQL Editor جديد، من غير تعديل ولا حذف تعليقات ولا
   إضافة `begin/commit`، واتأكد قبل التشغيل إن البداية والنهاية وقائمة الـMIME
   الاثني عشر في إدخال الـbucket والتسميات العربية (`صورة` و`رسالة صوتية` و
   `مستند`) وصلوا سليمين من غير تشويه نسخ، وشغّله مرة واحدة بس.
2. لو رجع خطأ: اقف فورًا، سجّل نص الخطأ، وشغّل استعلام جداول `public`
   واستعلام الـbuckets من الفحوص القبلية بس عشان نعرف هل اتطبق جزئيًا،
   وبلّغ. ما تعيدش ولا تتراجع من نفسك.

## 3. تحقق بعد التطبيق (من غير بيانات شخصية)

```sql
select tablename, rowsecurity from pg_tables
where schemaname = 'public'
  and tablename in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox',
    'message_reactions','starred_messages','hidden_messages',
    'pinned_messages','message_attachments')
order by 1;

select count(*) as product_policies from pg_policies
where schemaname = 'public'
  and tablename in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox',
    'message_reactions','starred_messages','hidden_messages',
    'pinned_messages','message_attachments');

select policyname, cmd, roles from pg_policies
where schemaname = 'storage' and tablename = 'objects' order by 1;

select id, name, public, file_size_limit, allowed_mime_types
from storage.buckets where id = 'mesup-direct-media';

select tablename from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public' order by 1;

select count(*) as anon_table_grants
from information_schema.role_table_grants
where grantee = 'anon' and table_schema = 'public'
  and table_name in ('profiles','user_blocks','conversations',
    'conversation_participants','messages','user_inbox',
    'message_reactions','starred_messages','hidden_messages',
    'pinned_messages','message_attachments');

select count(*) as attachment_client_grants
from information_schema.role_table_grants
where grantee in ('anon','authenticated') and table_schema = 'public'
  and table_name = 'message_attachments';

-- بالاسم صراحة: 21 موجودة + 8 جداد = 29 دالة عامة.
select proname, prosecdef from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('search_profiles','create_direct_conversation',
    'send_direct_message','mark_conversation_read',
    'list_direct_conversations','get_direct_messages',
    'get_conversation_read_state','send_direct_reply',
    'forward_direct_message','edit_direct_message',
    'delete_message_for_everyone','delete_message_for_me',
    'set_message_reaction','remove_message_reaction','set_message_starred',
    'pin_direct_message','unpin_direct_message','get_pinned_direct_message',
    'get_direct_messages_v2','list_starred_messages','search_messages',
    'get_direct_media_capabilities','reserve_direct_media_upload',
    'finalize_direct_media_upload','get_direct_messages_v3',
    'cancel_direct_media_upload','delete_direct_media_for_everyone',
    'acknowledge_direct_media_cleanup','list_direct_media_cleanup')
order by 1;

select count(*) as anon_rpc_grants
from information_schema.routine_privileges
where grantee in ('anon','PUBLIC') and routine_schema = 'public'
  and routine_name in ('get_direct_media_capabilities',
    'reserve_direct_media_upload','finalize_direct_media_upload',
    'get_direct_messages_v3','cancel_direct_media_upload',
    'delete_direct_media_for_everyone','acknowledge_direct_media_cleanup',
    'list_direct_media_cleanup');

select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.messages'::regclass and contype = 'c' order by 1;

select (select count(*) from public.messages) as messages,
  (select count(*) from public.conversations) as conversations,
  (select count(*) from public.profiles) as profiles,
  (select count(*) from public.message_attachments) as attachments,
  (select count(*) from storage.objects
   where bucket_id = 'mesup-direct-media') as media_objects,
  (select count(*) from auth.users) as auth_user_count;
```

المتوقع: 11 جدول منتج وكلها `rowsecurity = true`، و`product_policies = 15`
زي ما هي (المرفقات من غير سياسة قصدًا)، و**3 سياسات Storage بس** على
`storage.objects` (insert وselect وdelete لـ`authenticated`، ومفيش update)،
والـbucket خاص `public = false` و`file_size_limit = 10485760` وقائمة الـMIME
الاثني عشر بالحرف، والـpublication **ما اتغيرتش**، و`anon_table_grants = 0` و
`attachment_client_grants = 0` و`anon_rpc_grants = 0`، والـ29 دالة المسماة
كلها موجودة مرة واحدة وكلها `prosecdef = true`، وقيد النوع بقى الأربعة وقيد
النص: محذوف فاضي، أو نص حي 1 لـ4000، أو وسائط حية بتعليق لحد 1000، وأعداد
الرسائل والمحادثات والملفات وحسابات المصادقة زي قبل التطبيق بالحرف، و
`attachments = 0` و`media_objects = 0`. أي اختلاف يتبلّغ زي ما هو من غير
إصلاح يدوي.

## 4. البوابة الحية بحسابين (قبل أي ادعاء جاهزية)

بالحسابين الموجودين بس، وبعد نشر واجهة بتتكلم v3، وبالترتيب ده:

1. **مفاتيح الـmetadata الأول.** ارفع صورة اختبار واحدة من التطبيق، وقبل ما
   تعتمد على نجاح أو فشل الـfinalize، افحص بنية الـmetadata بس (من غير مسار
   ولا معرفات):

   ```sql
   select distinct k as metadata_key
   from storage.objects as o, jsonb_object_keys(o.metadata) as k
   where o.bucket_id = 'mesup-direct-media' order by 1;

   select jsonb_typeof(metadata -> 'size') as size_type,
     jsonb_typeof(metadata -> 'mimetype') as mimetype_type,
     count(*) as objects
   from storage.objects where bucket_id = 'mesup-direct-media'
   group by 1, 2;
   ```

   لازم `size` و`mimetype` يكونوا موجودين، و`size` رقمًا صحيحًا (أو نص أرقام)
   و`mimetype` نصًا. لو المفاتيح مختلفة، اقف وبلّغ بالمفاتيح بس — الـfinalize
   هيرد `media_metadata_mismatch` لحد ما الكود يتظبط بقرار مكتوب، وما تصلّحش
   في اللوحة.
2. صورة بتعليق ومن غير، وصوت، ومستند: بيوصلوا للطرف التاني بإشارة Realtime
   الموجودة، وبيتعرضوا من روابط موقعة قصيرة العمر، والمصغرة قبل الأصل.
3. رابط الملف من غير توقيع ومن غير جلسة بيترفض، والرابط الموقع بيقف بعد
   انتهائه، والحذف عند الجميع بيمنع رابطًا موقعًا جديدًا عند الطرف التاني
   (رابط قديم لسه ساري بيكمل لحد انتهائه — ده متوقع ويتقال بصدق، مش عيب
   يتخبى)، والحذف عندي بيخفي الملف عن صاحبه بس.
4. ملف مرفوض النوع أو الحجم بيترفض من الخادم أو الـbucket، مش من الواجهة بس؛
   وإلغاء رفع وتنظيفه بيفرغ قائمة التنظيف؛ والبحث بيلاقي التعليق واسم
   المستند والتسمية العربية.
5. قياس شبكة: صفر طلبات Worker للمراسلة والوسائط، ومفيش polling، واتصال
   Realtime واحد للتبويب؛ وموبايل وديسكتوب وفاتح وغامق وRTL.
6. الغريب والمحظور متختبرين محليًا بس لحد ما يبقى فيه حساب تالت بموافقة؛
   ما يتقالش إنهم مثبتين حيًا. مفيش ادعاء E2EE ولا فحص فيروسات، والحذف
   بيمسح الصف الحي والملف بعد التنظيف، مش النسخ الاحتياطية ولا سكرين شوت
   الطرف التاني.

## التراجع والتنظيف (قرار منفصل، مش خطوة في المهمة دي)

مفيش ملف rollback جاهز للتشغيل، والتراجع مدمّر ومحتاج قرار صريح لوحده:

- **حذف صفوف `storage.objects` بـSQL مش حذف ملفات.** البايتات بتتشال من
  Storage API أو اللوحة بس؛ حذف الصفوف يدويًا بيسيب بايتات يتيمة مدفوعة
  الحصة وبيكسر حساب الحصة. أي تراجع يبدأ بإيقاف الواجهة، وبعدين قرار مكتوب
  بمصير الملفات نفسها.
- حذف الجدول والدوال الثمانية والسياسات الثلاث والـbucket بيضيّع كل الوسائط
  وحجوزاتها نهائيًا، ورسائل الوسائط بتفضل صفوفًا بتعليقاتها من غير ملفات.
- قيدا النوع والنص الأصليان **ما يرجعوش لو فيه أي رسالة وسائط**: صف صورة
  بتعليق فاضي بيكسر «نص بس 1 لـ4000». يا القيود الجديدة تفضل، يا صفوف
  الوسائط تتحذف فعليًا — وده بيكسر مؤشرات القراءة وآخر رسالة والردود. قرار
  بيانات، مش سطر في سكريبت.
- الدوال المستبدلة (القراءات القديمة والقائمة والبحث وغيرها) ترجع لنسخ
  المرحلتين اللي قبلها بس مع قرار مصير صفوف الوسائط، وإلا واجهة قديمة هتشوف
  أجسامًا فاضية.
- مفيش تنظيف خادمي مجدول لسه: اليتيم بيتنظف من عميل الرافع (قائمة التنظيف)،
  وحساب مهجور بايتاته تفضل محسوبة في الحصة لحد قرار مشغّل. الحصة الإجمالية
  800 MiB هي الفرامل قبل حصة التخزين المجانية، وقرار ترقية أو تقييد بييجي
  قبل ما تتملي، مش بعدها.

عشان كده أي مشكلة بعد التطبيق تتبلّغ وتتوقف عندها واجهة الوسائط، والنص
شغال على نفس السكيما، لحد ما يتاخد قرار.

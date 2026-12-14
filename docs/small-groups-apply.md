# تطبيق الجروبات الصغيرة على mesup-dev (متصفح، SQL Editor)

تعليمات دقيقة لمهمة متصفح واحدة. الحالة وقت الكتابة 2026-12-13:
`supabase/migrations/20261213190000_small_groups.sql` مختبرة على Postgres محلي
حقيقي (PGlite ‏17.5: الـharnessان ثم المرحلة الثالثة ثم أدوات الرسائل ثم
الوسائط ثم اختبار الوسائط ثم الـmigration دي ثم
`supabase/tests/small_groups_test.sql` ثم اختبارات المرحلة الثالثة وأدوات
الرسائل رجوعًا، وكلها نجحت؛ 13 جدول منتج كلها RLS و15 سياسة عامة و52 دالة
عامة security definer والـpublication فضلت `messages` و`user_inbox` بس ومفيش
أي grant لـanon)، و**لسه ما اتطبّقتش عن بُعد**. ده إثبات SQL وRLS وRPC
محليًا، **مش إثبات Realtime مستضاف ولا حمل جروب 64 عضوًا داخل الحصص**؛ بوابة
المرحلة D في [خارطة الطريق](feature-parity-roadmap.md) لسه مدينة باختبار حمل
أو قرار ترقية مكتوب قبل أي ادعاء جاهزية، والحد بيكبر بالقياس بس.

**ترتيب ملزم:** الـmigration دي بتستبدل نسخ عصر الوسائط من `search_messages`
و`list_starred_messages` و`private.can_read_direct_media`، فممنوع تتطبق قبل
`20261213180000_direct_media.sql` ([تطبيق الوسائط](direct-media-apply.md))
وتحققها البعدي. وقت كتابة الوثيقة دي الوسائط نفسها لسه محلية؛ لو الفحوص
القبلية تحت ما لقيتش `message_attachments` والـ29 RPC، اقف — دي مش خطوة
تتخطى.

اللي بتضيفه: جروبات نصية صغيرة بحد **64 عضوًا نشطًا** شامل المالك، على نفس
`conversations` و`conversation_participants` و`messages` و`user_inbox`،
وجدولان جداد من غير أي grant أو سياسة للعميل (`groups` و
`group_action_events` للتدقيق وحدود المعدل)، و23 RPC جديدة. الخروج والإزالة
بيعلّموا `left_at` ومبيحذفوش صف المشارك أبدًا، لأن الرسائل مربوطة بيه
`ON DELETE CASCADE` وحذفه كان هيمسح تاريخ صاحبه؛ و`private.is_participant`
بقت تعني مشاركًا **نشطًا**، فكل سياسات RLS والقراءات القديمة ورثت القاعدة،
والقراءات اللي كانت بتضم المشاركين مباشرة (بحث ونجوم وعلامة قراءة وحالة قراءة
الفردي وقراءة الوسائط) اتستبدلت بنفس التوقيع زائد شرط النشاط.

قواعد محسومة في الـmigration، والواجهة تقول زيها بالحرف:

- أدوار owner/admin/member، ومالك نشط واحد بالظبط بقيد. المالك والأدمن بس
  يضيفوا (ملفات موجودة من `search_profiles`، مفيش روابط دعوة ولا اكتشاف)؛
  المالك يزيل أدمن وعضو، والأدمن يزيل عضوًا بس، ومحدش يزيل المالك؛ المالك
  بس يغيّر أدوار وينقل ملكية؛ المالك والأدمن بس يعدّلوا الاسم والوصف
  ويثبّتوا. المالك لازم ينقل الملكية قبل الخروج لو فيه غيره نشط
  (`owner_must_transfer`)، والمالك الوحيد يقدر يخرج ويسيب جروبًا فاضيًا غير
  قابل للوصول (مفيش حذف جروب في الشريحة دي).
- العضو الحالي بيشوف **التاريخ كله**، بما فيه قبل انضمامه، وغير المقروء
  بيبدأ من لحظة الإضافة. اللي بيضيف حد بيشاركه التاريخ ده؛ الواجهة تقول كده.
- الحظر: ما تقدرش تضيف حد حظرته أو حظرك، والبحث بيخفي الاتجاهين أصلًا. حظر
  بين عضوين تانيين مش فيتو على الإضافة ومبيخفيش رسائل الجروب عن الأعضاء —
  الحظر هنا تحكم في الاتصال الفردي، زائد الخروج والحذف عندي. مفيش ادعاء غير
  كده.
- القراءة مؤشر `last_read` واحد لكل مشارك، من غير صف لكل رسالة وعضو، وعلامة
  قراءة الجروب **ما بتبعتش fan-out**؛ الملخص بيتحسب عند الطلب كأعداد بس،
  مش مين قرا إيه.
- أدوات رسائل معاد استخدامها في الجروب: رد مقتبس، تعديل رسالتك 15 دقيقة،
  حذف عند الجميع (المرسل يومين؛ المالك/الأدمن أي عمر كإشراف)، حذف عندي،
  نجمة، تفاعلات القائمة المغلقة كملخص زائد تفاعلي، تثبيت واحد للمالك/الأدمن،
  والبحث والنجوم بقوا يشملوا الجروبات النشطة.
- **مؤجل قصدًا:** وسائط الجروب (وسائط الفردي فضلت فردية بس؛ حجزها وسياسات
  تخزينها مصممة لطرفين وإعادة استخدامها هنا كانت هتضعف فحوصها بالظبط،
  ومختبر محليًا إن `reserve_direct_media_upload` بترفض جروبًا)، والتحويل
  من/إلى جروب، وmentions، وروابط دعوة، واستطلاعات، ورسائل نظام، وعلامات
  قراءة لكل رسالة، وحذف جروب، ورسائل مختفية.
- الحدود: إنشاء 5/ساعة و20/يوم، و25 جروبًا مملوكًا نشطًا و100 عضوية جروب
  نشطة للمستخدم؛ إضافات (شاملة الأعضاء الأوائل) 120/ساعة و300/يوم للفاعل
  ودفعة الإضافة 16؛ إزالة/أدوار/نقل/تعديل بيانات 60/ساعة؛ رسائل 20/دقيقة
  للمستخدم في الجروب و60/دقيقة للجروب و60/دقيقة للمستخدم إجمالًا؛ تفاعلات
  30/دقيقة للمستخدم في الجروب (بصفوف التفاعل، والتبديل حذف/إضافة ممكن يقلل
  العد — متقال في الكود مش مخبي). قوائم: 30 محادثة و40 رسالة و64 عضوًا،
  وغير المقروء بيتحسب لحد 1000.
- Realtime ما اتغيرش: اتصال واحد للتبويب، صف `user_inbox` بتاعي زائد فلتر
  `messages` للمحادثة المفتوحة، ومفيش polling وصفر طلبات Worker. رسالة
  الجروب بتحدّث لحد 63 صف inbox مجمع في نفس المعاملة — ده تكلفة الحصة
  الحقيقية وسبب الحدود فوق (100 رسالة Realtime/ثانية في المجاني). **مفيش
  E2EE**، والتومبستون بيمسح الصف الحي مش النسخ الاحتياطية ولا سكرين شوت حد.

## حدود ملزمة

- مشروع `mesup-dev` بس. لو اللوحة على مشروع تاني أو مش متأكد، اقف.
- ممنوع فتح التسجيل، وممنوع لمس إعدادات Auth أو الـHook أو الأسرار أو كلمات
  السر أو مفاتيح API أو الـbucket، وممنوع نسخ أو عرض أي سر.
- ممنوع تشغيل أي harness أو ملف اختبار أو rollback أو teardown في المهمة دي.
- مفيش استعلام يرجّع بيانات شخصية: لا أرقام ولا إيميلات ولا معرفات
  مستخدمين ولا أسماء جروبات ولا نصوص رسائل. العدد والبنية بس.
- أي خطأ أو نتيجة غير متوقعة: اقف وبلّغ بنص الخطأ، وما تعيدش التشغيل ولا
  تصلّح يدويًا ولا تحذف حاجة.

## 1. فحوص قبلية (قراءة بس)

```sql
select current_setting('server_version') as postgres_version,
  (select count(*) from auth.users) as auth_user_count,
  exists (select 1 from pg_publication
          where pubname = 'supabase_realtime') as realtime_publication,
  to_regprocedure('auth.uid()') is not null as auth_uid_fn;

select tablename, rowsecurity from pg_tables
where schemaname = 'public' order by 1;

select count(*) as product_policies from pg_policies
where schemaname = 'public';

select policyname from pg_policies
where schemaname = 'public' and tablename = 'conversation_participants'
order by 1;

select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.conversations'::regclass and contype = 'c' order by 1;

select table_name, column_name, is_nullable
from information_schema.columns
where table_schema = 'public'
  and table_name in ('conversations','conversation_participants')
order by 1, 2;

select (select count(*) from public.conversations) as conversations,
  (select count(*) from public.conversations where kind <> 'direct')
    as non_direct,
  (select count(*) from public.conversation_participants) as participants,
  (select count(*) from public.messages) as messages,
  (select count(*) from public.profiles) as profiles,
  (select count(*) from public.message_attachments) as attachments;

select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('search_profiles','create_direct_conversation','send_direct_message','mark_conversation_read','list_direct_conversations','get_direct_messages','get_conversation_read_state','send_direct_reply','forward_direct_message','edit_direct_message','delete_message_for_everyone','delete_message_for_me','set_message_reaction','remove_message_reaction','set_message_starred','pin_direct_message','unpin_direct_message','get_pinned_direct_message','get_direct_messages_v2','list_starred_messages','search_messages','get_direct_media_capabilities','reserve_direct_media_upload','finalize_direct_media_upload','get_direct_messages_v3','cancel_direct_media_upload','delete_direct_media_for_everyone','acknowledge_direct_media_cleanup','list_direct_media_cleanup','create_group','add_group_members','remove_group_member','set_group_member_role','transfer_group_ownership','leave_group','update_group','set_group_preferences','get_group','list_group_members','list_conversations_v2','get_group_messages','get_group_read_summary','get_group_pinned_message','send_group_message','edit_group_message','delete_group_message_for_everyone','delete_group_message_for_me','set_group_message_reaction','remove_group_message_reaction','set_group_message_starred','pin_group_message','unpin_group_message')
order by 1;

select schemaname, tablename from pg_publication_tables
where pubname = 'supabase_realtime' order by 1, 2;
```

**كمّل بس لو كل ده صح، وإلا اقف وبلّغ:**

- Postgres ‏15 أو أحدث، والـpublication و`auth.uid()` موجودين، والتسجيل لسه
  OFF (ملاحظة بس). سجّل `auth_user_count`؛ لو مختلف عن آخر عدد معروف
  للحسابات الموافقة، اقف وبلّغ.
- جداول المنتج الأحد عشر (شاملة `message_attachments`) موجودة وكلها
  `rowsecurity = true`، و`product_policies = 15`، ومفيش `groups` ولا
  `group_action_events`. أي جدول عام تاني غير متوقع: اقف وبلّغ باسمه بس.
  **غياب `message_attachments` يعني الوسائط لسه ما اتطبّقتش: اقف**، الجروبات
  بعدها مش قبلها.
- سياستا المشاركين بالاسم: `participants_select_own` و
  `participants_update_own` (الـmigration بتعدّلهم بالاسمين دول).
- قيدا `conversations` بالحرف: `conversations_kind_check` ومعناه
  `kind = 'direct'` بس، و`conversations_check` ومعناه
  `direct_user_low < direct_user_high`. الـmigration بتحذفهم بالاسمين دول؛ لو
  الاسم أو المعنى مختلف، اقف. و`direct_user_low/high` لسه `is_nullable = NO`،
  ومفيش عمود `role` ولا `left_at` في المشاركين.
- `non_direct = 0`. سجّل أعداد المحادثات والمشاركين والرسائل والملفات
  والمرفقات زي ما هي؛ لازم تفضل زي ما هي بعد التطبيق بالحرف.
- الـ29 RPC الموجودة حاضرة مرة واحدة، ومفيش أي واحدة من الـ23 الجداد.
- الـpublication فيها `messages` و`user_inbox` (زائد أي جدول Spike كان
  موجودًا أصلًا)، ومش هيتغير.

## 2. التطبيق

1. الصق محتوى `supabase/migrations/20261213190000_small_groups.sql` **بالحرف
   وكاملًا** في استعلام SQL Editor جديد، من غير تعديل ولا حذف تعليقات ولا
   إضافة `begin/commit`، واتأكد إن البداية والنهاية وقائمة إيموجي التفاعلات
   الثمانية والتسميات العربية في `search_messages` (`صورة` و`رسالة صوتية` و
   `مستند`) وصلوا سليمين من غير تشويه نسخ، وشغّله مرة واحدة بس.
2. لو رجع خطأ: اقف فورًا، سجّل نص الخطأ، وشغّل استعلام جداول `public`
   واستعلام قيود `conversations` من الفحوص القبلية بس عشان نعرف هل اتطبق
   جزئيًا، وبلّغ. ما تعيدش ولا تتراجع من نفسك.

## 3. تحقق بعد التطبيق (من غير بيانات شخصية)

```sql
select tablename, rowsecurity from pg_tables
where schemaname = 'public' order by 1;

select count(*) as product_policies from pg_policies
where schemaname = 'public';

select tablename from pg_publication_tables
where pubname = 'supabase_realtime' and schemaname = 'public' order by 1;

select count(*) as anon_table_grants
from information_schema.role_table_grants
where grantee = 'anon' and table_schema = 'public';

select count(*) as group_client_grants
from information_schema.role_table_grants
where grantee in ('anon','authenticated') and table_schema = 'public'
  and table_name in ('groups','group_action_events');

select count(*) as anon_rpc_grants
from information_schema.routine_privileges
where grantee in ('anon','PUBLIC') and routine_schema = 'public';

-- بالاسم صراحة: 29 موجودة + 23 جداد = 52 دالة عامة.
select proname, prosecdef from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and proname in ('search_profiles','create_direct_conversation','send_direct_message','mark_conversation_read','list_direct_conversations','get_direct_messages','get_conversation_read_state','send_direct_reply','forward_direct_message','edit_direct_message','delete_message_for_everyone','delete_message_for_me','set_message_reaction','remove_message_reaction','set_message_starred','pin_direct_message','unpin_direct_message','get_pinned_direct_message','get_direct_messages_v2','list_starred_messages','search_messages','get_direct_media_capabilities','reserve_direct_media_upload','finalize_direct_media_upload','get_direct_messages_v3','cancel_direct_media_upload','delete_direct_media_for_everyone','acknowledge_direct_media_cleanup','list_direct_media_cleanup','create_group','add_group_members','remove_group_member','set_group_member_role','transfer_group_ownership','leave_group','update_group','set_group_preferences','get_group','list_group_members','list_conversations_v2','get_group_messages','get_group_read_summary','get_group_pinned_message','send_group_message','edit_group_message','delete_group_message_for_everyone','delete_group_message_for_me','set_group_message_reaction','remove_group_message_reaction','set_group_message_starred','pin_group_message','unpin_group_message')
order by 1;

select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.conversations'::regclass and contype = 'c' order by 1;

select column_name, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'conversation_participants'
  and column_name in ('role','left_at') order by 1;

select indexname from pg_indexes
where schemaname = 'public'
  and indexname in ('conversation_participants_one_active_owner',
    'conversation_participants_active_idx',
    'group_action_events_actor_recent_idx',
    'group_action_events_conversation_idx') order by 1;

select (select count(*) from public.conversations) as conversations,
  (select count(*) from public.conversations where kind = 'group') as group_conversations,
  (select count(*) from public.groups) as groups,
  (select count(*) from public.group_action_events) as group_events,
  (select count(*) from public.conversation_participants) as participants,
  (select count(*) from public.conversation_participants
   where left_at is not null or role <> 'member') as participants_touched,
  (select count(*) from public.messages) as messages,
  (select count(*) from public.profiles) as profiles,
  (select count(*) from public.message_attachments) as attachments,
  (select count(*) from auth.users) as auth_user_count;
```

المتوقع: 13 جدول منتج وكلها `rowsecurity = true`، و`product_policies = 15`
زي ما هي (الجدولان الجداد من غير سياسة قصدًا)، والـpublication **ما اتغيرتش**،
و`anon_table_grants = 0` و`group_client_grants = 0` و`anon_rpc_grants = 0`،
والـ52 دالة المسماة موجودة مرة واحدة وكلها `prosecdef = true`، وقيد النوع بقى
`direct` أو `group` وقيد الشكل: فردي بطرفين مرتبين أو جروب من غير طرفين،
وعمودا `role` (افتراضي `member`) و`left_at` موجودين والفهارس الأربعة موجودة،
وأعداد المحادثات والمشاركين والرسائل والملفات والمرفقات وحسابات المصادقة زي
قبل التطبيق بالحرف، و`group_conversations = 0` و`groups = 0` و
`group_events = 0` و`participants_touched = 0` (مفيش صف فردي اتلمس). أي
اختلاف يتبلّغ زي ما هو من غير إصلاح يدوي.

## 4. البوابة الحية (قبل أي ادعاء جاهزية)

بعد نشر واجهة بتتكلم الـRPCs دي، وبالحسابات الموافقة بس:

1. جروب بالحسابين الموجودين: إنشاء (وضغطة مزدوجة ما تعملش توأمًا)، رسالة
   بتوصل بإشارة Realtime الموجودة، غير مقروء وقراءة وملخص، رد وتفاعل وتثبيت،
   كتم وأرشفة، وخروج العضو بيخفي الجروب من قائمته وبحثه. **حسابين بس ما
   يثبتوش مصفوفة أدوار ولا غريبًا ولا محظورًا حيًا** — دول متختبرين محليًا
   لحد ما يبقى فيه حساب تالت بموافقة على الأقل، وما يتقالش غير كده.
2. قياس شبكة: صفر طلبات Worker، ومفيش polling، واتصال Realtime واحد للتبويب
   واشتراكان بالكتير (inbox بتاعي والمحادثة المفتوحة) وعدد القنوات ما بيكبرش
   مع التنقل؛ وموبايل وديسكتوب وفاتح وغامق وRTL.
3. **حمل الحصة قبل فتح أوسع:** جروب ممتلئ بالحد المعلن (64) أو محاكاة
   محسوبة لرسائل Realtime وegress عند ذروة واقعية، داخل الحصص أو قرار ترقية
   مكتوب. تقدير [الاعتمادية](reliability-and-quotas.md): ألف رسالة جروب في
   اليوم وخمسين مستمعًا حوالين 1.5 مليون توصيل في 30 يومًا قبل الإضافات،
   من حصة 2 مليون. الحد 64 مش وعد سعة مجانية.
4. مفيش ادعاء E2EE ولا وسائط جروب ولا روابط دعوة ولا علامات قراءة لكل رسالة؛
   الواجهة ما تعرضش زرًا لأي حاجة مؤجلة كأنها شغالة.

## عقد الـRPCs للواجهة

الأخطاء: `42501 group_unavailable` (مفيش جروب/مش عضو نشط/هدف مجهول أو محظور،
من غير تفصيل)، `42501 group_forbidden` (عضو بس الدور ما يسمحش)،
`42501 message_unavailable`، `22023 invalid_group|invalid_message|`
`invalid_reaction|group_full|owner_must_transfer|edit_window_expired|`
`delete_window_expired`، `54000 rate_limited|group_limit_reached`. القراءات
لغير العضو بترجع صفر صفوف مش خطأ.

| RPC                                                  | الوسائط                                                                                            | بيرجع                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_group`                                       | `p_title text, p_client_request_id uuid, p_description text='', p_member_ids uuid[]='{}'` (لحد 63) | `uuid` معرف المحادثة؛ نفس request id يرجّع نفس الجروب                                                                                                                                                                                                                                                                                                |
| `get_group`                                          | `p_conversation_id uuid`                                                                           | صف: `conversation_id,title,description,created_by,created_at,updated_at,member_count,member_limit(64),my_role,muted,archived,unread_count,last_message_id,last_activity_at`                                                                                                                                                                         |
| `list_group_members`                                 | `p_conversation_id`                                                                                | لحد 64: `user_id,username,display_name,role,joined_at` مرتبة دور ثم اسم                                                                                                                                                                                                                                                                             |
| `list_conversations_v2`                              | `p_cursor_activity timestamptz=null, p_cursor_id uuid=null, p_limit int=30`                        | فردي وجروب في صفحة واحدة: `conversation_id,kind,other_user_id,other_username,other_display_name,group_title,group_description,group_member_count,my_role,muted,archived,unread_count(لحد 1000),last_message_id,last_message_sender_id,last_message_sender_display_name,last_message_body,last_activity_at`؛ حقول الطرف التاني null في الجروب والعكس |
| `add_group_members`                                  | `p_conversation_id, p_member_ids uuid[]` (دفعة 16)                                                 | `int` اللي اتضافوا فعلًا؛ النشط أصلًا بيتخطى                                                                                                                                                                                                                                                                                                            |
| `remove_group_member`                                | `p_conversation_id, p_user_id`                                                                     | `bool`؛ غير النشط `false`                                                                                                                                                                                                                                                                                                                           |
| `set_group_member_role`                              | `p_conversation_id, p_user_id, p_role 'admin'\|'member'`                                           | `bool` اتغير ولا لا؛ مالك بس                                                                                                                                                                                                                                                                                                                          |
| `transfer_group_ownership`                           | `p_conversation_id, p_user_id`                                                                     | `bool`؛ القديم بيبقى admin                                                                                                                                                                                                                                                                                                                          |
| `leave_group`                                        | `p_conversation_id`                                                                                | `bool`؛ بره أصلًا `false`                                                                                                                                                                                                                                                                                                                             |
| `update_group`                                       | `p_conversation_id, p_title, p_description`                                                        | `timestamptz updated_at`                                                                                                                                                                                                                                                                                                                            |
| `set_group_preferences`                              | `p_conversation_id, p_muted bool=null, p_archived bool=null`                                       | صف `muted,archived`؛ null يسيب الحالي                                                                                                                                                                                                                                                                                                               |
| `send_group_message`                                 | `p_conversation_id, p_client_message_id uuid, p_body text, p_reply_to_message_id uuid=null`        | صف `id,conversation_id,sender_id,client_message_id,body,created_at,reply_to_message_id`؛ idempotent                                                                                                                                                                                                                                                 |
| `get_group_messages`                                 | `p_conversation_id, p_cursor_created=null, p_cursor_id=null, p_limit=40`                           | أحدث الأول: `id,conversation_id,sender_id,sender_username,sender_display_name,sender_is_member,client_message_id,body,created_at,edited_at,deleted_at,reply_to_message_id,reply_sender_id,reply_sender_display_name,reply_body,starred,reaction_summary jsonb [{emoji,count}],my_reaction`؛ التومبستون `body=''`                                     |
| `get_group_read_summary`                             | `p_conversation_id`                                                                                | صف `conversation_id,member_count,last_message_id,last_message_sender_id,read_by_count,reader_total,my_last_read_message_id,unread_count`                                                                                                                                                                                                            |
| `get_group_pinned_message`                           | `p_conversation_id`                                                                                | صفر أو صف `message_id,sender_id,sender_display_name,body,created_at,pinned_by,pinned_at`                                                                                                                                                                                                                                                            |
| `edit_group_message`                                 | `p_conversation_id, p_message_id, p_body`                                                          | `timestamptz edited_at`                                                                                                                                                                                                                                                                                                                             |
| `delete_group_message_for_everyone`                  | `p_conversation_id, p_message_id`                                                                  | `bool`                                                                                                                                                                                                                                                                                                                                              |
| `delete_group_message_for_me`                        | `p_conversation_id, p_message_id`                                                                  | `bool`                                                                                                                                                                                                                                                                                                                                              |
| `set_group_message_reaction`                         | `p_conversation_id, p_message_id, p_emoji` (الثمانية بتوع الفردي)                                  | `bool`                                                                                                                                                                                                                                                                                                                                              |
| `remove_group_message_reaction`                      | `p_conversation_id, p_message_id`                                                                  | `bool` كان فيه ولا لا                                                                                                                                                                                                                                                                                                                                 |
| `set_group_message_starred`                          | `p_conversation_id, p_message_id, p_starred bool`                                                  | `bool`                                                                                                                                                                                                                                                                                                                                              |
| `pin_group_message` / `unpin_group_message`          | `p_conversation_id, p_message_id` / `p_conversation_id`                                            | `bool`؛ مالك/أدمن بس                                                                                                                                                                                                                                                                                                                                |
| `mark_conversation_read` (موجودة)                    | `p_conversation_id, p_message_id`                                                                  | `bool`؛ للجروب من غير أي إشارة لحد                                                                                                                                                                                                                                                                                                                  |
| `search_messages` / `list_starred_messages` (موجودة) | زي ما هما                                                                                          | بقوا يشملوا الجروبات النشطة                                                                                                                                                                                                                                                                                                                         |

## التراجع والتنظيف (قرار منفصل، مش خطوة في المهمة دي)

مفيش ملف rollback جاهز، والتراجع مدمّر ومحتاج قرار صريح:

- لو اتعمل أي جروب، قيود `conversations` الأصلية (`kind='direct'` وطرفان
  إلزاميان) **ما ترجعش** من غير حذف صفوف الجروبات ورسائلها ومشاركيها فعليًا.
  قرار بيانات، مش سطر في سكريبت.
- حذف `groups` و`group_action_events` والدوال الـ23 بيضيّع أسماء الجروبات
  وتدقيقها؛ وعمودا `role` و`left_at` لو اتشالوا، الأعضاء السابقين يرجعوا
  مشاركين في نظر أي كود قديم — عشان كده التراجع يبدأ بإيقاف واجهة الجروبات
  وقرار مكتوب بمصير الصفوف، مش بحذف أعمدة.
- الدوال المستبدلة (بحث ونجوم وعلامة قراءة وحالة قراءة و`is_participant`)
  ترجع لنسخ الوسائط بس مع قرار مصير صفوف الجروبات، وإلا عضو سابق يقرا تاني.
- `group_action_events` بيكبر بحدود المعدل نفسها ومفيش تنظيف مجدول لسه؛
  تقليمه (مثلًا أقدم من 90 يومًا) قرار مشغّل لاحق بقياس، وممنوع يتعمل يدويًا
  في مهمة تطبيق.

عشان كده أي مشكلة بعد التطبيق تتبلّغ وتتوقف عندها واجهة الجروبات، والفردي
شغال على نفس السكيما، لحد ما يتاخد قرار.

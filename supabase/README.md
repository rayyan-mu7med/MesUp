# Supabase

مكان تعريف قاعدة بيانات MesUp ودوال الخادم المرتبطة بيها، إذا اعتمدنا Supabase في التنفيذ.

- `migrations/`: تغييرات مرقّمة ومراجعة للجداول والفهارس وسياسات Row Level Security.
- `drafts/`: مسودات محلية؛ مسودة الشات الفردي اترقّت لـmigration ومفيش نسخة مكررة.
- `phase3-rollback.sql`: تراجع يدوي مدمّر للمرحلة الثالثة بقرار صريح بس، مش migration.
- `tests/`: اختبارات SQL وهيكل Postgres محلي وفحص ثابت، من غير بيانات حقيقية.
- `functions/`: دوال خادم صغيرة عند وجود حاجة حقيقية لها.
- `spike-teardown.sql`: حذف يدوي لجداول إثبات الـSpike بعد الأدلة وبقرار صريح، وهو مش migration.

مشروع `mesup-dev` التجريبي موجود، ومصادقة Phone وSend SMS Hook مهيأة، وربط وكود وجلسات حسابين بموافقة نجحوا حيًا في 2026-12-13 والتسجيل OFF وعدد مستخدمي المصادقة 2 (14:55 EET، من غير معرفات). حالة تطبيق جداول إثبات Spike البعيدة غير مؤكدة من ملفات المستودع. قاعدة الشات الفردي في `migrations/20261213145500_phase3_direct_chat.sql` اتشغلت واختبارات RLS بتاعتها نجحت على Postgres محلي حقيقي (PGlite ‏17.5 و19.0) مع rollback وإعادة تطبيق، واتطبّقت عن بُعد على `mesup-dev` في 2026-12-13 (Postgres 17.12، مرة واحدة في SQL Editor بنتيجة Success، من كوميت `d043e7652cadc66e4d2bc4d8957648a083448e6c`): 6 جداول منتج كلها RLS، و11 سياسة، وpublication الـRealtime فيها `auth_spike_messages` و`messages` و`user_inbox`، ومنح `anon` صفر، و7 RPCs كلها security definer، و`profiles`/`conversations`/`messages` صفر صفوف، ومستخدمو المصادقة 2 والتسجيل OFF، من غير أي معرفات شخصية. ملحوظة شفافية: حافظة المتصفح ما كانتش متاحة، فالنص الكامل اتنقل واتفخصت بدايته ونهايته عند السطر 661؛ التحقق البنيوي طابق المتوقع، والاختبار الحي بالحسابين لسه مطلوب؛ Realtime الحي غير مثبت. سجل ربط Telegram الخاص يفضل في Cloudflare D1 عبر binding في الـWorker.

التفاصيل في [Spike المصادقة](../docs/auth-spike.md) و[تحضير المرحلة الثالثة محليًا](../docs/phase3-local-preparation.md)، وتعليمات تطبيق المرحلة الثالثة في [تطبيق المرحلة الثالثة](../docs/phase3-apply.md). مفيش secret key أو `service_role` أو JWT secret أو كلمة سر قاعدة بيانات تدخل الـWorker أو الواجهة أو Git في الـSpike.

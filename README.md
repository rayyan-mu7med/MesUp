# MesUp

MesUp تطبيق مراسلة فوري على الويب، بهويته وتصميمه الخاص.

## الحالة الحالية

المشروع في **المرحلة الأولى: التأسيس المحلي**. فيه واجهة ترحيب عربية RTL ثابتة وهيكل Worker ضيق واختبارات وCI، لكن لسه مفيش تسجيل دخول أو محادثات أو Supabase أو بوت Telegram أو نشر.

الاتجاه المعتمد:

- واجهة ويب عربية تدعم RTL.
- React وTypeScript وVite للواجهة الثابتة، وSupabase اتجاه الحسابات وقاعدة البيانات والتحديثات الفورية والتخزين.
- Cloudflare Worker ضيق لربط Telegram وتوصيل أكواد MesUp بعد إثبات طريقة الجلسة في المرحلة الثانية.
- علامة أولية زرقاء بحرف M في شاشة الترحيب، والهوية البصرية الكاملة مرحلة لاحقة.

## التشغيل والفحص

محتاج Node.js 22 أو أحدث وnpm. من جذر المستودع:

```bash
npm ci
npm run dev      # واجهة الويب محليًا
npm run check    # تنسيق وفحص وأنواع واختبارات وبناء الويب والWorker
```

أوامر منفصلة عند الحاجة: `npm run typecheck` و`npm run test` و`npm run build`. بناء Worker في المرحلة دي `wrangler deploy --dry-run`، يعني بيتحقق من الحزمة من غير نشر.

## هيكلة المستودع

```text
.
├── apps/
│   └── web/                  # واجهة الويب
│       ├── public/           # ملفات عامة ثابتة
│       └── src/
│           ├── app/          # نقطة البداية والتوجيه والتخطيط العام
│           ├── components/   # مكوّنات واجهة مشتركة
│           ├── features/     # auth, chats, messages, profile, settings
│           ├── lib/          # اتصال بالخدمات وأدوات الواجهة
│           └── styles/       # الأنماط ومتغيرات التصميم
├── services/
│   └── telegram-otp/         # خدمة الخادم للربط وأكواد OTP وبوت Telegram
├── supabase/
│   ├── migrations/           # تغييرات قاعدة البيانات
│   └── functions/            # دوال الخادم عند الحاجة
├── packages/
│   └── shared/               # أنواع وثوابت مشتركة فعلًا بين الأجزاء
└── docs/                     # المعمارية وفلو OTP وخارطة الطريق
```

CI في `.github/workflows/ci.yml` بيشغّل `npm ci` ثم `npm run check` بصلاحية قراءة فقط، من غير أسرار أو نشر.

## التوثيق

- [خطة التنفيذ](docs/implementation-plan.md)
- [القرارات المعمارية](docs/decisions.md)
- [المعمارية](docs/architecture.md)
- [الاعتمادية وحصص الاستخدام](docs/reliability-and-quotas.md)
- [فلو Telegram OTP](docs/telegram-otp.md)
- [خارطة الطريق](docs/roadmap.md)

## متغيرات البيئة

راجع [`.env.example`](.env.example) لأسماء المتغيرات فقط. القيم الحقيقية والأسرار لا تدخل Git أبدًا، وأسرار الخادم لا تدخل كود الواجهة.

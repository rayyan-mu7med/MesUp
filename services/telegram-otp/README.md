# Telegram OTP Service

خدمة Cloudflare Worker مستقلة هتكون مسؤولة عن ربط حساب MesUp بحساب Telegram وتوصيل أكواد MesUp عبر البوت، بالطريقة اللي يثبتها spike المصادقة في المرحلة الثانية.

- `src/`: كود الخدمة والبوت والـwebhook.
- `test/`: اختبارات الخدمة؛ في التأسيس اختبارات دخان وحدود المسارات فقط.

المرحلة الأولى هيكل TypeScript فقط: `GET /health` يثبت إن Worker يتبني ويشتغل، وكل مسارات الحساب وOTP والـwebhook والرسائل غير موجودة وترجع 404. مفيش توكن أو بوت أو نشر، و`npm run build` هنا dry-run فقط.

راجع [فلو Telegram OTP](../../docs/telegram-otp.md) قبل التنفيذ.

/**
 * Minimal Telegram Bot API client: sendMessage only.
 *
 * The bot token appears in the request URL because that is how the Bot API
 * works, and nowhere else: it is never logged, and provider error bodies
 * (which can echo request data) are never read into errors or logs.
 */

export interface TelegramClient {
  sendMessage(input: {
    chatId: number | string;
    text: string;
    replyMarkup?: unknown;
    signal?: AbortSignal;
  }): Promise<void>;
}

export function createTelegramClient(botToken: string, fetchFn: typeof fetch): TelegramClient {
  return {
    async sendMessage(input) {
      const response = await fetchFn(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: input.chatId,
          text: input.text,
          ...(input.replyMarkup === undefined ? {} : { reply_markup: input.replyMarkup }),
        }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (!response.ok) throw new Error("telegram_delivery_failed");
      const payload: unknown = await response.json().catch(() => null);
      if (
        typeof payload !== "object" ||
        payload === null ||
        (payload as Record<string, unknown>).ok !== true
      ) {
        throw new Error("telegram_delivery_failed");
      }
    },
  };
}

/** Safe Arabic bot copy. Failures never say which check failed or whether
 * an account or link exists. */
export const BOT_MESSAGES = {
  startFromMesUp:
    "أهلًا بيك في MesUp. عشان تربط حسابك، ابدأ من تطبيق MesUp واضغط رابط الربط من هناك.",
  shareContact:
    "عشان نتأكد إن الرقم اللي كتبته في MesUp هو رقم حساب Telegram ده، اضغط الزر اللي تحت وشارك رقم هاتفك. مش هنستخدمه غير للربط وتوصيل أكواد الدخول.",
  shareContactButton: "مشاركة رقم الهاتف",
  linked: "تمام، اتربط حساب Telegram ده بـMesUp. ارجع لـMesUp واطلب كود الدخول، هيوصلك هنا.",
  linkFailed:
    "ما قدرناش نكمّل الربط من المحاولة دي. ارجع لـMesUp وابدأ محاولة جديدة، واتأكد إنك بتستخدم نفس الرقم ونفس حساب Telegram.",
} as const;

export function otpMessage(otp: string): string {
  return `كود دخول MesUp هو: ${otp}\nما تشاركش الكود ده مع أي حد. فريق MesUp عمره ما هيطلبه منك.`;
}

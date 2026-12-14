import { describe, expect, it } from "vitest";
import { handleRequest, SEND_SMS_HOOK_PATH } from "../src/index";

describe("telegram-otp foundation Worker", () => {
  it("reports only its foundation health", async () => {
    const response = await handleRequest(new Request("https://mesup.invalid/health"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ service: "MesUp", status: "foundation" });
  });

  it("keeps account, Telegram, and unwired hook routes closed by default", async () => {
    for (const path of ["/otp", "/telegram/webhook", "/messages", SEND_SMS_HOOK_PATH]) {
      const response = await handleRequest(new Request(`https://mesup.invalid${path}`));
      expect(response.status).toBe(404);
    }
  });
});

import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/index";

describe("telegram-otp foundation Worker", () => {
  it("reports only its foundation health", async () => {
    const response = handleRequest(new Request("https://mesup.invalid/health"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ service: "MesUp", status: "foundation" });
  });

  it("does not expose account or OTP routes in phase 1", () => {
    for (const path of ["/otp", "/telegram/webhook", "/messages"]) {
      expect(handleRequest(new Request(`https://mesup.invalid${path}`)).status).toBe(404);
    }
  });
});

import { describe, expect, it } from "vitest";
import { cleanOtpCode, maskPhone, toE164, toLatinDigits } from "./phone";

// Every number here is fabricated.
describe("toE164", () => {
  it("turns an Egyptian national number into E.164, trunk zero or not", () => {
    expect(toE164("20", "01000000000")).toBe("+201000000000");
    expect(toE164("20", "1000000000")).toBe("+201000000000");
    expect(toE164("20", "0100 000-0000")).toBe("+201000000000");
  });

  it("reads Arabic-Indic digits", () => {
    expect(toE164("20", "٠١٠٠٠٠٠٠٠٠٠")).toBe("+201000000000");
    expect(toLatinDigits("۱۲٣٤")).toBe("1234");
  });

  it("lets a full international number win over the country choice", () => {
    expect(toE164("20", "+966500000000")).toBe("+966500000000");
    expect(toE164("20", "00966500000000")).toBe("+966500000000");
  });

  it("accepts a manual calling code with or without its plus", () => {
    expect(toE164("+353", "0850000000")).toBe("+353850000000");
    expect(toE164("353", "850000000")).toBe("+353850000000");
  });

  it("refuses shapes that cannot be a phone number", () => {
    expect(toE164("20", "")).toBeNull();
    expect(toE164("20", "0100")).toBeNull();
    expect(toE164("20", "010000000000000000")).toBeNull();
    expect(toE164("20", "call me")).toBeNull();
    expect(toE164("", "01000000000")).toBeNull();
    expect(toE164("0", "01000000000")).toBeNull();
    expect(toE164("20", "+0123456789")).toBeNull();
  });
});

describe("display helpers", () => {
  it("masks the middle of a number shown back on screen", () => {
    expect(maskPhone("+201000000123")).toBe("+201•••123");
  });

  it("keeps six Latin digits of a login code and nothing else", () => {
    expect(cleanOtpCode("١٢٣٤٥٦")).toBe("123456");
    expect(cleanOtpCode("12 34-56 78")).toBe("123456");
    expect(cleanOtpCode("code")).toBe("");
  });
});

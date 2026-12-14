import { describe, expect, it, vi } from "vitest";
import { formatPhoneInput, normalizeContactPhone } from "../features/auth/phone";
import {
  contactPickerSupported,
  pickPhoneContacts,
  prepareContactBatch,
  splitContactMatches,
} from "./contacts";

// Reserved fictional / fabricated shapes only, never a real number.
describe("normalizeContactPhone", () => {
  it("reads Egyptian local, +20, 0020, trunk-kept and Arabic-Indic", () => {
    for (const value of [
      "01000000000",
      "010 0000 0000",
      "(010) 0000-0000",
      "٠١٠٠٠٠٠٠٠٠٠",
      "+201000000000",
      "+20 100 000 0000",
      "00201000000000",
      "+20 01000000000",
      "0020 010 0000 0000",
    ]) {
      expect(normalizeContactPhone(value), value).toBe("+201000000000");
    }
  });

  it("keeps explicit international as written", () => {
    expect(normalizeContactPhone("+1 (202) 555-0150")).toBe("+12025550150");
    expect(normalizeContactPhone("0044 20 7946 0123")).toBe("+442079460123");
    // Italy's leading zero is part of the number; never touched.
    expect(normalizeContactPhone("+39 06 0000 0000")).toBe("+390600000000");
  });

  it("refuses ambiguous and invalid shapes instead of guessing", () => {
    for (const value of [
      "",
      "1000000000", // Egyptian without trunk zero: could be anywhere
      "201000000000", // no plus
      "5550150",
      "0100000000", // short
      "010000000000", // long
      "01000000000 ext 5",
      "01000000000;5",
      "+20",
      "+0123456789",
      "call me",
      "+2010000000000000",
    ]) {
      expect(normalizeContactPhone(value), value).toBeNull();
    }
  });
});

describe("formatPhoneInput", () => {
  it("groups only the Egyptian local shape and latinizes digits", () => {
    expect(formatPhoneInput("eg", "01000000000")).toBe("010 0000 0000");
    expect(formatPhoneInput("eg", "٠١٠٠٠")).toBe("010 00");
    expect(formatPhoneInput("eg", "+201000000000")).toBe("+201000000000");
    expect(formatPhoneInput("sa", "0500000000")).toBe("0500000000");
  });
});

describe("contact picker", () => {
  it("needs both halves of the API", () => {
    expect(contactPickerSupported({})).toBe(false);
    expect(contactPickerSupported({ contacts: { select: vi.fn() } })).toBe(false);
    expect(
      contactPickerSupported({ contacts: { select: vi.fn() }, ContactsManager: class {} }),
    ).toBe(true);
  });

  it("unsupported, cancel, empty and picked are calm distinct states", async () => {
    await expect(pickPhoneContacts({})).resolves.toEqual({ status: "unsupported" });
    const abort = new Error("cancelled");
    abort.name = "AbortError";
    await expect(
      pickPhoneContacts({
        contacts: {
          select: vi.fn(async () => {
            throw abort;
          }),
        },
        ContactsManager: class {},
      }),
    ).resolves.toEqual({ status: "cancelled" });
    const select = vi.fn(async () => [
      { name: ["سلمى"], tel: ["01000000000"] },
      { name: [], tel: [] },
    ]);
    await expect(
      pickPhoneContacts({ contacts: { select }, ContactsManager: class {} }),
    ).resolves.toEqual({
      status: "picked",
      contacts: [
        { name: "سلمى", telephones: ["01000000000"] },
        { name: "", telephones: [] },
      ],
    });
    expect(select).toHaveBeenCalledWith(["name", "tel"], { multiple: true });
  });
});

describe("batch preparation and matching", () => {
  it("dedupes, lists unreadable by name, caps at 50 and says so", () => {
    const batch = prepareContactBatch([
      { name: "سلمى", telephones: ["01000000000", "+201000000000"] },
      { name: "من غير رقم", telephones: ["123"] },
      ...Array.from({ length: 55 }, (_, i) => ({
        name: `جهة ${i}`,
        telephones: [`+1202555${String(100 + i).padStart(4, "0")}`],
      })),
    ]);
    expect(batch.entries).toHaveLength(50);
    expect(batch.distinctReadable).toBe(56);
    expect(batch.truncated).toBe(true);
    expect(batch.unreadableNames).toEqual(["من غير رقم"]);
    expect(batch.entries[0]).toEqual({ contactName: "سلمى", phoneE164: "+201000000000" });
  });

  it("persists nothing and unmatched carries no number or reason", () => {
    localStorage.clear();
    const { entries } = prepareContactBatch([
      { name: "سلمى", telephones: ["01000000000"] },
      { name: "رشا", telephones: ["+12025550150"] },
    ]);
    const split = splitContactMatches(entries, [
      { matchedIndex: 1, userId: "u1", username: "salma", displayName: "سلمى" },
      { matchedIndex: 1, userId: "dupe", username: "x", displayName: "x" },
      { matchedIndex: 9, userId: "outside", username: "x", displayName: "x" },
    ]);
    expect(split.matched).toEqual([
      { contactName: "سلمى", userId: "u1", username: "salma", displayName: "سلمى" },
    ]);
    expect(split.unmatchedNames).toEqual(["رشا"]);
    expect(JSON.stringify(split)).not.toContain("+20");
    expect(localStorage.length).toBe(0);
  });
});

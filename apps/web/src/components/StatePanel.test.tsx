import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatePanel } from "./StatePanel";

describe("StatePanel", () => {
  it.each([
    ["loading", "بنحمّل"],
    ["empty", "مفيش محادثات"],
    ["error", "حصلت مشكلة"],
  ] as const)("renders the %s state", (kind, title) => {
    render(<StatePanel kind={kind} title={title} description="تفاصيل واضحة للمستخدم." />);
    expect(screen.getByRole("heading", { name: title })).toBeTruthy();
  });
});

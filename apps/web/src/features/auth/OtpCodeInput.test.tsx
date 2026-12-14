import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { emptyOtpSlots, OtpCodeInput } from "./OtpCodeInput";

function Harness() {
  const [slots, setSlots] = useState<string[]>(emptyOtpSlots);
  return (
    <>
      <OtpCodeInput slots={slots} onChange={setSlots} />
      <output>{slots.map((s) => s || "-").join("")}</output>
    </>
  );
}
const box = (n: number) => screen.getByLabelText(`الكود، رقم ${n} من 6`) as HTMLInputElement;
const value = () => screen.getByRole("status").textContent;

describe("OtpCodeInput", () => {
  it("auto-advances, accepts Arabic-Indic, and shows Latin digits", () => {
    render(<Harness />);
    fireEvent.change(box(1), { target: { value: "١" } });
    expect(value()).toBe("1-----");
    expect(document.activeElement).toBe(box(2));
    fireEvent.change(box(2), { target: { value: "2" } });
    expect(document.activeElement).toBe(box(3));
    fireEvent.change(box(3), { target: { value: "x" } });
    expect(value()).toBe("12----");
  });

  it("paste distributes a full code from any box; autofill too", () => {
    render(<Harness />);
    fireEvent.paste(box(3), { clipboardData: { getData: () => "12 34-56" } });
    expect(value()).toBe("123456");
    fireEvent.change(box(1), { target: { value: "٦٥٤٣٢١" } });
    expect(value()).toBe("654321");
    expect(box(1).getAttribute("autocomplete")).toBe("one-time-code");
  });

  it("backspace clears then walks back, without shifting digits", () => {
    render(<Harness />);
    fireEvent.change(box(1), { target: { value: "123456" } });
    fireEvent.keyDown(box(3), { key: "Backspace" });
    expect(value()).toBe("12-456");
    fireEvent.keyDown(box(3), { key: "Backspace" });
    expect(value()).toBe("1--456");
    expect(document.activeElement).toBe(box(2));
    fireEvent.keyDown(box(2), { key: "ArrowRight" });
    expect(document.activeElement).toBe(box(3));
    fireEvent.keyDown(box(3), { key: "ArrowLeft" });
    expect(document.activeElement).toBe(box(2));
  });

  it("is one labelled LTR group of six", () => {
    render(<Harness />);
    const group = screen.getByRole("group", { name: /كود الدخول/ });
    expect(group.getAttribute("dir")).toBe("ltr");
    expect(group.querySelectorAll("input")).toHaveLength(6);
  });
});

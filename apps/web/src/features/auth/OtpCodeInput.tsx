import { type ClipboardEvent, type KeyboardEvent, useRef } from "react";
import { cleanOtpCode } from "./phone";

/**
 * Rasha's six code boxes over the same real code state. Auto-advance,
 * backspace walks back, paste (and one-time-code autofill, which lands
 * as a full value in the first box) distributes, Arabic-Indic digits
 * are accepted and shown Latin, LTR inside the RTL screen, one group
 * label plus a position label per box. Slots are an array so deleting
 * a middle digit never shifts the others into the wrong place.
 */

export const OTP_LENGTH = 6;
export const emptyOtpSlots = (): string[] => Array.from({ length: OTP_LENGTH }, () => "");

interface OtpCodeInputProps {
  slots: string[];
  onChange(slots: string[]): void;
  disabled?: boolean;
}

export function OtpCodeInput({ slots, onChange, disabled = false }: OtpCodeInputProps) {
  const inputs = useRef<Array<HTMLInputElement | null>>([]);

  const focus = (index: number) => {
    const input = inputs.current[Math.max(0, Math.min(OTP_LENGTH - 1, index))];
    input?.focus();
    input?.select();
  };

  /** Put digits in from a box; a full code always starts at the first. */
  const distribute = (index: number, digits: string) => {
    if (!digits) return;
    const start = digits.length >= OTP_LENGTH ? 0 : index;
    const next = [...slots];
    for (let offset = 0; offset < digits.length && start + offset < OTP_LENGTH; offset += 1) {
      next[start + offset] = digits[offset] ?? "";
    }
    onChange(next);
    focus(Math.min(start + digits.length, OTP_LENGTH - 1));
  };

  const handleChange = (index: number, value: string) => {
    const digits = cleanOtpCode(value);
    if (!digits) {
      const next = [...slots];
      next[index] = "";
      onChange(next);
      return;
    }
    // Typing over a filled box without a selection appends; the new
    // digit is the last one, and it must not spill into the next box.
    const typed =
      digits.length === 2 && slots[index] && digits.startsWith(slots[index])
        ? (digits[1] ?? "")
        : digits;
    distribute(index, typed);
  };

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Backspace") {
      event.preventDefault();
      const next = [...slots];
      if (next[index]) {
        next[index] = "";
        onChange(next);
      } else if (index > 0) {
        next[index - 1] = "";
        onChange(next);
        focus(index - 1);
      }
    } else if (event.key === "Delete") {
      event.preventDefault();
      const next = [...slots];
      next[index] = "";
      onChange(next);
    } else if (event.key === "ArrowLeft") {
      // The boxes are LTR, so left is the previous digit here.
      event.preventDefault();
      focus(index - 1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      focus(index + 1);
    }
  };

  const handlePaste = (index: number, event: ClipboardEvent<HTMLInputElement>) => {
    const digits = cleanOtpCode(event.clipboardData.getData("text"));
    if (!digits) return;
    event.preventDefault();
    distribute(index, digits);
  };

  return (
    <fieldset className="auth-codeboxes" dir="ltr">
      <legend className="u-sr-only">كود الدخول، 6 أرقام</legend>
      {slots.map((slot, index) => (
        <input
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed six positions
          key={index}
          ref={(input) => {
            inputs.current[index] = input;
          }}
          aria-label={`الكود، رقم ${index + 1} من 6`}
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          value={slot}
          disabled={disabled}
          onChange={(event) => handleChange(index, event.target.value)}
          onKeyDown={(event) => handleKeyDown(index, event)}
          onPaste={(event) => handlePaste(index, event)}
          onFocus={(event) => event.target.select()}
        />
      ))}
    </fieldset>
  );
}

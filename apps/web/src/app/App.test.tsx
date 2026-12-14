import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

describe("App", () => {
  beforeEach(() => {
    document.documentElement.dataset.theme = "light";
    localStorage.clear();
  });

  it("splashes with no CTA, then says plainly when the build is unconfigured", async () => {
    vi.useFakeTimers();
    try {
      render(<App />);
      expect(screen.getByRole("heading", { name: "MesUp" })).toBeTruthy();
      expect(screen.getByText("From")).toBeTruthy();
      expect(screen.getByText("MOX")).toBeTruthy();
      expect(screen.queryByText(/بهوية MesUp المستقلة|كلامك يوصل/)).toBeNull();
      expect(screen.queryByRole("button", { name: /ابدأ|ادخل/ })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3200);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(screen.getByText(/تسجيل الدخول غير مهيأ في النسخة دي/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("toggles and remembers the color theme", () => {
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "الوضع الليلي" }));

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("mesup-theme")).toBe("dark");
    expect(screen.getByRole("button", { name: "الوضع النهاري" })).toBeTruthy();
  });
});

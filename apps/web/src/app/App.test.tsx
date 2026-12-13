import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { App } from "./App";

describe("App foundation", () => {
  beforeEach(() => {
    document.documentElement.dataset.theme = "light";
    localStorage.clear();
  });

  it("shows an honest MesUp welcome without fake account actions", () => {
    render(<App />);

    expect(screen.getByRole("heading", { name: /أهلًا بيك في MesUp/ })).toBeTruthy();
    expect(screen.getByText(/تسجيل الدخول والمحادثات لسه مش متاحين/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /تسجيل الدخول|ابدأ/ })).toBeNull();
  });

  it("toggles and remembers the color theme", () => {
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "الوضع الليلي" }));

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("mesup-theme")).toBe("dark");
    expect(screen.getByRole("button", { name: "الوضع النهاري" })).toBeTruthy();
  });
});

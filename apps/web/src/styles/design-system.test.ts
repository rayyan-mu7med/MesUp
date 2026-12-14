import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const css = readFileSync("src/styles/design-system.css", "utf8");

/** The design's 4.5:1 claim, measured on the shipped tokens. */
function tokens(dark: boolean): Record<string, string> {
  const blocks = [...css.matchAll(/(:root(?:\[data-theme="dark"\])?) \{([^}]*)\}/g)];
  const out: Record<string, string> = {};
  for (const [, selector, body] of blocks) {
    if (!dark && selector?.includes("dark")) continue;
    for (const [, name, value] of (body ?? "").matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6});/gi)) {
      if (name && value) out[name] = value;
    }
  }
  return out;
}
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
  const f = (c = 0) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const ratio = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const TEXT_PAIRS: [string, string][] = [
  ["--ds-ink", "--ds-bg"],
  ["--ds-ink", "--ds-card"],
  ["--ds-ink", "--ds-chat-bg"],
  ["--ds-ink", "--ds-bubble-in"],
  ["--ds-ink-2", "--ds-card"],
  ["--ds-muted", "--ds-bg"],
  ["--ds-muted", "--ds-card"],
  ["--ds-muted", "--ds-chat-bg"],
  ["--ds-muted", "--ds-blue-soft"],
  ["--ds-muted", "--ds-bubble-in"],
  ["--ds-primary-text", "--ds-card"],
  ["--ds-primary-text", "--ds-blue-soft"],
  ["--ds-primary-text", "--ds-chat-bg"],
  ["--ds-on-primary", "--ds-primary-fill"],
  ["--ds-on-primary", "--ds-primary-fill-hover"],
  ["--ds-on-primary", "--ds-bubble-out"],
  ["--ds-success-text", "--ds-success-surface"],
  ["--ds-warning-text", "--ds-warning-surface"],
  ["--ds-danger-text", "--ds-danger-surface"],
  ["--ds-danger-text", "--ds-card"],
  ["--ds-gold-text", "--ds-card"],
  ["--ds-cyan-text", "--ds-card"],
];

describe("design tokens", () => {
  it.each([false, true])("every text pair passes 4.5:1 (dark=%s)", (dark) => {
    const t = tokens(dark);
    for (const [fg, bg] of TEXT_PAIRS) {
      expect(t[fg], fg).toBeTruthy();
      expect(t[bg], bg).toBeTruthy();
      expect(ratio(t[fg] ?? "", t[bg] ?? ""), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps Rasha's identity and the 44px target", () => {
    const light = tokens(false);
    const dark = tokens(true);
    expect(light["--ds-blue"]).toBe("#1663e8");
    expect(light["--ds-chat-bg"]).toBe("#eaf1fd");
    expect(dark["--ds-bg"]).toBe("#0b1526");
    expect(dark["--ds-bubble-in"]).toBe("#1a2c4a");
    expect(css).toContain("--ds-target: 44px");
    expect(css).toContain('"Alexandria"');
  });
});

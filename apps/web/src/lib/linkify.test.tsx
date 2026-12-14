import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LinkedText } from "../components/LinkedText";
import { linkifyText } from "./linkify";

const links = (text: string) => linkifyText(text).filter((s) => s.kind === "link");

describe("linkifyText", () => {
  it("links http/https inside Arabic and loses no character", () => {
    const text = "شوف https://example.com/a?b=1 وقولي رأيك";
    const segments = linkifyText(text);
    expect(segments.map((s) => s.text).join("")).toBe(text);
    expect(links(text)).toEqual([
      { kind: "link", text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" },
    ]);
  });

  it("gives sentence punctuation back, Arabic and Latin", () => {
    expect(links("ادخل https://example.com.")[0]?.text).toBe("https://example.com");
    expect(links("ادخل https://example.com، وبعدين")[0]?.text).toBe("https://example.com");
    expect(links("(https://example.com/x)")[0]?.text).toBe("https://example.com/x");
    expect(links("https://example.com/wiki/A_(b) تمام")[0]?.text).toBe(
      "https://example.com/wiki/A_(b)",
    );
    expect(links("https://example.com؟")[0]?.text).toBe("https://example.com");
  });

  it("refuses every other scheme, www, credentials and bare hosts", () => {
    for (const text of [
      "javascript:alert(1)",
      "data:text/html,<b>x</b>",
      "file:///etc/passwd",
      "www.example.com",
      "example.com",
      "https://user:pass@example.com/",
      "https://foo",
      "mailto:a@example.com",
    ]) {
      expect(links(text), text).toEqual([]);
    }
    expect(links("http://localhost:5173/x")).toHaveLength(1);
  });

  it("handles several links and plain text", () => {
    expect(links("https://a.example و https://b.example")).toHaveLength(2);
    expect(linkifyText("كلام عادي")).toEqual([{ kind: "text", text: "كلام عادي" }]);
  });
});

describe("LinkedText", () => {
  it("renders anchors safely and never raw HTML", () => {
    const { container } = render(
      <p>
        <LinkedText text={"<img src=x onerror=alert(1)> https://example.com"} />
      </p>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
    const anchor = screen.getByRole("link", { name: "https://example.com" });
    expect(anchor.getAttribute("href")).toBe("https://example.com/");
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("rel")).toBe("noopener noreferrer");
  });
});

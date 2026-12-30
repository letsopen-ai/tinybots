import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Markdown } from "../src/components/Markdown";

describe("safe Markdown replies", () => {
  it("renders lists, links, code and tables as React elements", () => {
    const text = [
      "Here is a **summary**:",
      "",
      "- First item",
      "- Second item with `inline`",
      "",
      "1. Step one",
      "2. Step two",
      "",
      "[OpenAI](https://openai.com/docs)",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "| Name | Value |",
      "| --- | --- |",
      "| A | 1 |",
      "| B | 2 |",
    ].join("\n");
    const { container } = render(<Markdown text={text} />);
    expect(screen.getByText("summary")).toBeTruthy();
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toContain("First item");
    expect(container.querySelector("code")?.textContent).toBe("inline");
    const link = screen.getByRole("link", { name: "OpenAI" });
    expect(link.getAttribute("href")).toBe("https://openai.com/docs");
    expect(link.getAttribute("rel")).toBe("noreferrer noopener");
    expect(container.querySelector("pre")?.textContent).toContain("const x = 1;");
    expect(container.querySelectorAll("table th")).toHaveLength(2);
    expect(container.querySelectorAll("table td")).toHaveLength(4);
    expect(screen.getByText("A")).toBeTruthy();
  });

  it("never renders raw HTML or unsafe links", () => {
    const payload =
      '<script>window.hacked = true</script><img src=x onerror="alert(1)"> [bad](javascript:alert(1)) [ok](https://example.com)';
    const { container } = render(<Markdown text={payload} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>");
    const links = Array.from(container.querySelectorAll("a"));
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com");
    expect(container.textContent).toContain("javascript:alert(1)");
  });

  it("renders multi-line wrapped link labels as links", () => {
    const { container } = render(<Markdown text={"[hello\nworld](https://example.com)"} />);
    const link = container.querySelector("a");
    expect(link).toBeTruthy();
    expect(link?.getAttribute("href")).toBe("https://example.com");
    expect(link?.getAttribute("rel")).toBe("noreferrer noopener");
    expect(link?.querySelector("br")).toBeTruthy();
    expect(link?.textContent).toBe("helloworld");
  });

  it("renders repeated unclosed brackets in linear time", () => {
    for (const sample of [
      "[".repeat(512 * 1024), // 512 KB of unclosed '['
      "[INFO ".repeat(Math.ceil((512 * 1024) / 6)), // ~512 KB of '[INFO '
    ]) {
      const start = performance.now();
      const { container, unmount } = render(<Markdown text={sample} />);
      const elapsedMs = performance.now() - start;
      expect(container.textContent?.length).toBe(sample.length);
      expect(elapsedMs).toBeLessThan(1500);
      unmount();
    }
  });

  it("renders fenced code blocks with non-word info strings including unclosed fences", () => {
    const cases = [
      { input: "```c++\nint main() {}\n```", language: "c++", code: "int main() {}" },
      { input: "```objective-c\n@interface Foo\n@end\n```", language: "objective-c", code: "@interface Foo\n@end" },
      { input: "```c#\nclass Program {}\n```", language: "c#", code: "class Program {}" },
      { input: "```c++\nint x = 1;", language: "c++", code: "int x = 1;" },
    ];
    for (const { input, language, code } of cases) {
      const { container, unmount } = render(<Markdown text={input} />);
      const codeEl = container.querySelector("pre code");
      expect(codeEl?.getAttribute("data-language")).toBe(language);
      expect(codeEl?.textContent).toBe(code);
      unmount();
    }
  });

  it("renders plain tails in linear time", () => {
    for (const sample of [
      "]".repeat(512 * 1024),
      "plain text ".repeat(Math.ceil((512 * 1024) / 11)),
    ]) {
      const start = performance.now();
      const { container, unmount } = render(<Markdown text={sample} />);
      const elapsedMs = performance.now() - start;
      expect(container.textContent?.length).toBe(sample.length);
      expect(elapsedMs).toBeLessThan(500);
      unmount();
    }
  });

  it("keeps multi-line unsafe links as plain text", () => {
    const cases = [
      "[hello\nworld](javascript:alert(1))",
      "[hello\nworld](data:text/html,<script>)",
      "[hello\nworld](JaVaScRiPt:alert(1))",
    ];
    for (const input of cases) {
      const { container, unmount } = render(<Markdown text={input} />);
      expect(container.querySelector("a")).toBeNull();
      expect(container.querySelector("script")).toBeNull();
      expect(container.textContent).toBe(input.replace("\n", ""));
      unmount();
    }
  });
});

describe("Markdown list marker styles", () => {
  it("keeps bullets and numbers visible despite the CSS preflight reset", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/index.css"), "utf8");
    expect(css).toContain("list-style: disc outside");
    expect(css).toContain("list-style: decimal outside");
  });
});

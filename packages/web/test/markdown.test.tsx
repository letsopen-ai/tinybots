import { describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

  it("opens a raw Markdown table in fullscreen preview and closes it", async () => {
    const user = userEvent.setup();
    const header = "| Col1 | Col2 | Col3 | Col4 | Col5 | Col6 |";
    const sep = "| --- | --- | --- | --- | --- | --- |";
    const rows = Array.from(
      { length: 10 },
      (_, i) => `| R${i + 1}C1 | R${i + 1}C2 | R${i + 1}C3 | R${i + 1}C4 | R${i + 1}C5 | R${i + 1}C6 |`,
    );
    render(<Markdown text={[header, sep, ...rows].join("\n")} />);

    const trigger = screen.getByRole("button", { name: "Fullscreen table preview" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Table" });
    // Raw Markdown headers have no length limit, so they scroll away instead of sticking.
    expect(dialog.classList.contains("tablePreviewNoStickyHeader")).toBe(true);
    const scroll = dialog.querySelector(".tablePreviewScroll");
    expect(scroll).toBeTruthy();
    expect(scroll?.classList.contains("replyTableScroll")).toBe(true);
    expect(within(dialog).getAllByRole("row")).toHaveLength(11);
    expect(within(dialog).getByText("R1C1")).toBeTruthy();
    expect(within(dialog).getByText("R10C6")).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Close table preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens each Markdown table independently when a message has multiple tables", async () => {
    const user = userEvent.setup();
    const text = [
      "| Name | Value |",
      "| --- | --- |",
      "| A | 1 |",
      "| B | 2 |",
      "",
      "Between tables.",
      "",
      "| City | Country |",
      "| --- | --- |",
      "| Kyoto | Japan |",
      "| Lisbon | Portugal |",
    ].join("\n");
    render(<Markdown text={text} />);

    const triggers = screen.getAllByRole("button", { name: "Fullscreen table preview" });
    expect(triggers).toHaveLength(2);

    await user.click(triggers[0]!);
    let dialog = await screen.findByRole("dialog", { name: "Table" });
    expect(within(dialog).getByText("A")).toBeTruthy();
    expect(within(dialog).getByText("B")).toBeTruthy();
    expect(within(dialog).queryByText("Kyoto")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Close table preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(triggers[1]!);
    dialog = await screen.findByRole("dialog", { name: "Table" });
    expect(within(dialog).getByText("Kyoto")).toBeTruthy();
    expect(within(dialog).getByText("Lisbon")).toBeTruthy();
    expect(within(dialog).queryByText("A")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Close table preview" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("Markdown list marker styles", () => {
  it("keeps bullets and numbers visible despite the CSS preflight reset", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/index.css"), "utf8");
    expect(css).toContain("list-style: disc outside");
    expect(css).toContain("list-style: decimal outside");
  });
});

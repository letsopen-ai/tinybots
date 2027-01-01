import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "../src/index.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({
  selectors: selectors!
    .split(",")
    .map((selector) => selector.trim())
    .filter(Boolean),
  body: body!,
}));

function bodies(...selectors: string[]): string[] {
  return rules
    .filter((rule) => selectors.every((selector) => rule.selectors.includes(selector)))
    .map((rule) => rule.body);
}

describe("mobile viewport lock", () => {
  it("sizes the mobile frame from the visual viewport inside the top safe-area padding", () => {
    const heights = bodies(".frame").flatMap((body) =>
      [...body.matchAll(/(?:^|;)\s*height:\s*([^;]+);/g)].map(([, height]) => height!.trim()),
    );
    // --mobile-vh is the full visual viewport height, including the top safe
    // area. .appRoot pads by that inset, so the frame must subtract it or it
    // overflows the document by the inset and the page scrolls to show blank space.
    expect(heights).toContain("calc(var(--mobile-vh, 100dvh) - env(safe-area-inset-top))");
    expect(heights).not.toContain("var(--mobile-vh, calc(100dvh - env(safe-area-inset-top)))");
  });

  it("keeps the padded app root clipped to the viewport", () => {
    const mobileRoot = bodies(".appRoot").find((body) => /(?:^|;)\s*height:\s*100dvh;/.test(body));
    expect(mobileRoot).toBeDefined();
    expect(mobileRoot).toMatch(/padding-top:\s*env\(safe-area-inset-top\);/);
    expect(mobileRoot).toMatch(/overflow:\s*hidden;/);
  });

  it("locks html and body so only the thread scrolls", () => {
    const root = bodies("html", "body").find((body) => /overflow:\s*hidden;/.test(body));
    expect(root).toBeDefined();
    expect(root).toMatch(/overscroll-behavior:\s*none;/);
    const viewport = bodies("body").find((body) => /position:\s*fixed;/.test(body));
    expect(viewport).toBeDefined();
    expect(viewport).toMatch(/inset:\s*0;/);
  });
});

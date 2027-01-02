import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const htmlRaw = readFileSync(resolve(import.meta.dirname, "../index.html"), "utf8");
const themeInitRaw = readFileSync(resolve(import.meta.dirname, "../public/theme-init.js"), "utf8");
const appearanceRaw = readFileSync(resolve(import.meta.dirname, "../src/lib/appearance.ts"), "utf8");
const indexCss = readFileSync(resolve(import.meta.dirname, "../src/index.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);
const tokensCss = readFileSync(
  resolve(import.meta.dirname, "../src/styles/tokens.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

interface CssRule {
  selectors: string[];
  declarations: string;
  /** Enclosing at-rules, outermost first (whitespace normalized). */
  atRules: string[];
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Parse CSS while keeping each rule's enclosing @media / @supports / @layer context. */
function parseRules(source: string): CssRule[] {
  const rules: CssRule[] = [];
  const stack: string[] = [];
  let token = "";
  for (const char of source) {
    if (char === "{") {
      stack.push(normalizeWhitespace(token));
      token = "";
    } else if (char === "}") {
      const prelude = stack.pop() ?? "";
      const declarations = token.trim();
      token = "";
      const insideKeyframes = stack.some((at) => at.startsWith("@keyframes"));
      if (prelude && !prelude.startsWith("@") && !insideKeyframes) {
        rules.push({
          selectors: prelude.split(",").map((selector) => normalizeWhitespace(selector)),
          declarations,
          atRules: [...stack],
        });
      }
    } else {
      token += char;
    }
  }
  return rules;
}

function declarations(block: string): Array<[string, string]> {
  return block.split(";").flatMap((part) => {
    const colon = part.indexOf(":");
    if (colon === -1) return [];
    const name = part.slice(0, colon).trim();
    const value = normalizeWhitespace(part.slice(colon + 1));
    return /^[\w-]+$/.test(name) && value ? [[name, value] as [string, string]] : [];
  });
}

function collectDeclarations(
  rules: CssRule[],
  selector: string,
  predicate: (rule: CssRule) => boolean = () => true,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rule of rules) {
    if (!rule.selectors.includes(selector) || !predicate(rule)) continue;
    for (const [name, value] of declarations(rule.declarations)) result[name] = value;
  }
  return result;
}

function parseMetaContent(html: string, name: string): string | null {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const metaTags = withoutComments.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    const nameMatch = tag.match(/\bname\s*=\s*["']([^"']+)["']/i);
    if (nameMatch?.[1]?.toLowerCase() !== name.toLowerCase()) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i);
    return contentMatch?.[1] ?? null;
  }
  return null;
}

const indexRules = parseRules(indexCss);
const tokenRules = parseRules(tokensCss);
const allCssRules = [...tokenRules, ...indexRules];

describe("iOS standalone PWA status bar", () => {
  it("keeps opaque bootstrap metadata, viewport-fit=cover, and the sampler element in index.html", () => {
    expect(parseMetaContent(htmlRaw, "apple-mobile-web-app-status-bar-style")).toBe("black");
    expect(parseMetaContent(htmlRaw, "apple-mobile-web-app-capable")).toBe("yes");
    expect(parseMetaContent(htmlRaw, "viewport")).toContain("viewport-fit=cover");

    const htmlNoComments = htmlRaw.replace(/<!--[\s\S]*?-->/g, "");
    const bodyMatch = htmlNoComments.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    expect(bodyMatch).not.toBeNull();
    const bodyHtml = bodyMatch?.[1] ?? "";
    expect(bodyHtml).toMatch(
      /<div\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bpwaStatusBar\b[^"']*["'])[^>]*>\s*<\/div>/i,
    );
  });

  it("never uses black-translucent in HTML, pre-paint init, or runtime appearance sync", () => {
    expect(htmlRaw).not.toMatch(/black-translucent/i);
    expect(themeInitRaw).not.toMatch(/black-translucent/i);
    expect(appearanceRaw).not.toMatch(/black-translucent/i);
  });

  it("matches the sampled light and dark status-bar tokens to the html/body canvas", () => {
    const lightRoot = collectDeclarations(
      allCssRules,
      ":root",
      (rule) => rule.atRules.length === 0,
    );
    const darkRoot = collectDeclarations(
      allCssRules,
      ':root[data-scheme="dark"]',
      (rule) => rule.atRules.length === 0,
    );
    const lightBody = collectDeclarations(
      indexRules,
      "body",
      (rule) => rule.atRules.every((at) => at === "@layer base"),
    );
    const darkBody = collectDeclarations(
      indexRules,
      ':where([data-scheme="dark"]) body',
      (rule) => rule.atRules.length === 0,
    );

    expect(lightRoot["--pwa-status-bar-surface"]?.toLowerCase()).toBe("#f3f5f7");
    expect(lightBody["background-color"]).toBe("var(--frost)");
    expect(lightRoot["--frost"]).toBe("var(--tinybot-frost)");
    expect(lightRoot["--tinybot-frost"]?.toLowerCase()).toBe(
      lightRoot["--pwa-status-bar-surface"]?.toLowerCase(),
    );

    expect(darkRoot["--pwa-status-bar-surface"]?.toLowerCase()).toBe("#0b0b0d");
    expect(darkBody["background-color"]?.toLowerCase()).toBe(
      darkRoot["--pwa-status-bar-surface"]?.toLowerCase(),
    );
  });

  it("hides .pwaStatusBar by default and activates the non-painting sampler only in iOS standalone/fullscreen", () => {
    const baseSampler = collectDeclarations(
      indexRules,
      ".pwaStatusBar",
      (rule) => rule.atRules.length === 0,
    );
    expect(baseSampler.display).toBe("none");

    const iosStandaloneSampler = collectDeclarations(
      indexRules,
      ".pwaStatusBar",
      (rule) =>
        rule.atRules.some((at) => at === "@supports (-webkit-touch-callout: none)") &&
        rule.atRules.some(
          (at) =>
            at.startsWith("@media") &&
            at.includes("display-mode: standalone") &&
            at.includes("display-mode: fullscreen"),
        ),
    );

    expect(iosStandaloneSampler.display).toBe("block");
    expect(iosStandaloneSampler.position).toBe("fixed");
    expect(iosStandaloneSampler.top).toBe("0");
    expect(iosStandaloneSampler.left).toBe("0");
    expect(iosStandaloneSampler.right).toBe("0");
    expect(iosStandaloneSampler.height).toBe("11px");
    expect(iosStandaloneSampler["z-index"]).toBe("2147483647");
    expect(iosStandaloneSampler["pointer-events"]).toBe("none");
    expect(iosStandaloneSampler["background-color"]).toBe("var(--pwa-status-bar-surface)");
    expect(iosStandaloneSampler["-webkit-background-clip"]).toBe("text");
    expect(iosStandaloneSampler["background-clip"]).toBe("text");
  });

  it("preserves existing mobile safe-area-inset-top padding and frame height subtraction", () => {
    const mobileAppRoot = collectDeclarations(indexRules, ".appRoot", (rule) =>
      rule.atRules.includes("@media (max-width: 800px)"),
    );
    const mobileFrame = collectDeclarations(indexRules, ".frame", (rule) =>
      rule.atRules.includes("@media (max-width: 800px)"),
    );

    expect(mobileAppRoot["padding-top"]).toBe("env(safe-area-inset-top)");
    expect(mobileFrame.height).toBe("calc(var(--mobile-vh, 100dvh) - env(safe-area-inset-top))");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "../src/index.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

interface CssRule {
  selectors: string[];
  declarations: string;
  /** Enclosing at-rules, outermost first. */
  atRules: string[];
}

/** Parse the stylesheet while keeping each rule's enclosing @media / @layer context. */
function parseRules(source: string): CssRule[] {
  const rules: CssRule[] = [];
  const stack: string[] = [];
  let token = "";
  for (const char of source) {
    if (char === "{") {
      stack.push(token.trim());
      token = "";
    } else if (char === "}") {
      const prelude = stack.pop() ?? "";
      const declarations = token.trim();
      token = "";
      const insideKeyframes = stack.some((at) => at.startsWith("@keyframes"));
      if (prelude && !prelude.startsWith("@") && !insideKeyframes) {
        rules.push({
          selectors: prelude.split(",").map((selector) => selector.trim()),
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

const MOBILE = "@media (max-width: 800px)";
const rules = parseRules(css);

function declarations(block: string): Array<[string, string]> {
  return block.split(";").flatMap((part) => {
    const colon = part.indexOf(":");
    if (colon === -1) return [];
    const name = part.slice(0, colon).trim();
    const value = part.slice(colon + 1).trim();
    return /^[\w-]+$/.test(name) && value ? [[name, value] as [string, string]] : [];
  });
}

/** Effective mobile declarations for one exact selector, honoring source order. */
function mobile(selector: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rule of rules) {
    if (!rule.atRules.includes(MOBILE) || !rule.selectors.includes(selector)) continue;
    for (const [name, value] of declarations(rule.declarations)) result[name] = value;
  }
  return result;
}

describe("mobile viewport lock", () => {
  it("sizes the mobile frame from the visual viewport inside the top safe-area padding", () => {
    // --mobile-vh is the full visual viewport height, including the top safe
    // area. .appRoot pads by that inset, so the effective mobile frame must
    // subtract it or it overflows the document by the inset and the page
    // scrolls to show blank space.
    expect(mobile(".frame").height).toBe(
      "calc(var(--mobile-vh, 100dvh) - env(safe-area-inset-top))",
    );
  });

  it("keeps the padded app root clipped to the viewport", () => {
    const root = mobile(".appRoot");
    expect(root.height).toBe("100dvh");
    expect(root["padding-top"]).toBe("env(safe-area-inset-top)");
    expect(root.overflow).toBe("hidden");
    // iOS may pan the visual viewport upward for the keyboard; the shell follows it.
    expect(root.position).toBe("relative");
    expect(root.top).toBe("var(--mobile-vv-top, 0px)");
  });

  it("locks only the mounted app shell so auth and onboarding screens can still scroll", () => {
    for (const selector of ["html:has(.appRoot)", "body:has(.appRoot)"]) {
      expect(mobile(selector).overflow, selector).toBe("hidden");
      expect(mobile(selector)["overscroll-behavior"], selector).toBe("none");
    }
    expect(mobile("body:has(.appRoot)").position).toBe("fixed");
    expect(mobile("body:has(.appRoot)").inset).toBe("0");

    // Sign-in, passkey and onboarding render outside .appRoot; the bare
    // document must keep its normal scrolling there.
    expect(mobile("html").overflow).toBeUndefined();
    expect(mobile("html").position).toBeUndefined();
    expect(mobile("body").overflow).toBeUndefined();
    expect(mobile("body").position).toBeUndefined();
  });
});

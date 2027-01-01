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

const DESKTOP = "@media (min-width: 801px)";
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

/** Effective desktop-width declarations for one exact selector, honoring source order. */
function desktop(selector: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rule of rules) {
    if (!rule.atRules.includes(DESKTOP) || !rule.selectors.includes(selector)) continue;
    for (const [name, value] of declarations(rule.declarations)) result[name] = value;
  }
  return result;
}

describe("desktop viewport lock", () => {
  it("locks the document to the viewport only while the app shell is mounted", () => {
    for (const selector of ["html:has(.appRoot)", "body:has(.appRoot)"]) {
      const rule = desktop(selector);
      expect(rule.height, selector).toBe("100%");
      expect(rule.overflow, selector).toBe("hidden");
      expect(rule["overscroll-behavior"], selector).toBe("none");
    }
    // Fixed positioning removes the body from the document scroller so neither
    // wheel/trackpad overscroll nor focus can move the whole page.
    expect(desktop("body:has(.appRoot)").position).toBe("fixed");
    expect(desktop("body:has(.appRoot)").inset).toBe("0");

    // Sign-in, passkey and onboarding screens render outside .appRoot and must
    // keep normal document scrolling on short windows.
    expect(desktop("html").overflow).toBeUndefined();
    expect(desktop("html").position).toBeUndefined();
    expect(desktop("body").overflow).toBeUndefined();
    expect(desktop("body").position).toBeUndefined();
  });

  it("pins the app root to the dynamic viewport and clips escaping descendants", () => {
    const root = desktop(".appRoot");
    expect(root.position).toBe("relative");
    expect(root.height).toBe("100dvh");
    expect(root.overflow).toBe("hidden");
  });

  it("makes inner scroll panes containing blocks so absolutely positioned labels cannot extend the document", () => {
    // The sidebar renders `.srOnly` ("Working") spans with position:absolute
    // inside rows that can sit below the fold of #deck. Without a positioned
    // scroll pane they resolve against the initial containing block and grow
    // documentElement.scrollHeight past the viewport, letting the whole page
    // scroll. Each inner pane must contain its own descendants.
    for (const selector of ["#deck", "#thread", ".dkScroll", ".content"]) {
      expect(desktop(selector).position, selector).toBe("relative");
    }
    // Sidebar and Deck scroll chaining must stop at their own pane.
    expect(desktop("#deck")["overscroll-behavior"]).toBe("contain");
    expect(desktop(".dkScroll")["overscroll-behavior"]).toBe("contain");
  });
});

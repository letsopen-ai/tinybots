import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentLogo, agentLogoKey, agentToneKey } from "../src/components/AgentLogo";

afterEach(cleanup);

describe("AgentLogo", () => {
  const known: Array<[string, string]> = [
    ["claude", "claude"],
    ["codex", "codex"],
    ["antigravity", "antigravity"],
    ["grok", "grok"],
    ["opencode", "opencode"],
    ["pi", "pi"],
    ["cloud_pi", "pi"],
    ["gemini", "gemini"],
  ];

  it.each(known)("draws %s with its own mark (%s)", (executor, mark) => {
    const { container } = render(<AgentLogo executor={executor} size={13} />);
    const svg = container.querySelector(`svg[data-agent-logo="${mark}"]`);
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("width")).toBe("13");
    expect(svg?.getAttribute("height")).toBe("13");
    // Logos follow the label tint, so one component serves light and dark themes.
    expect(svg?.getAttribute("fill")).toBe("currentColor");
    expect(svg?.querySelectorAll("path").length).toBeGreaterThan(0);
  });

  it.each(known)("keeps a tone class key for %s", (executor) => {
    expect(agentToneKey(executor)).toBe(executor);
    expect(agentLogoKey(` ${executor.toUpperCase()} `)).toBe(agentLogoKey(executor));
  });

  it.each(["auto", "mystery-agent", ""])(
    "falls back to a neutral sparkle for %j instead of a wrong brand",
    (executor) => {
      expect(agentLogoKey(executor)).toBeNull();
      expect(agentToneKey(executor)).toBe("fallback");
      const { container } = render(<AgentLogo executor={executor} className="wkMetaIcon" />);
      expect(container.querySelector("svg[data-agent-logo]")).toBeNull();
      expect(container.querySelector("svg.wkMetaIcon")).toBeTruthy();
    },
  );
});

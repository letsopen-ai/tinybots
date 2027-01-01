import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import App from "../src/App";
import { createAppStore, type AppStore } from "../src/lib/store";
import { CURRENT_TIMING_LARGE } from "./test-helpers";

const stores: AppStore[] = [];
const originalVisualViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");

class FakeVisualViewport {
  width = 390;
  height = 844;
  offsetTop = 0;
  private readonly listeners = new Map<string, Set<() => void>>();

  readonly addEventListener = vi.fn((type: string, listener: () => void) => {
    const listeners = this.listeners.get(type) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  });

  readonly removeEventListener = vi.fn((type: string, listener: () => void) => {
    this.listeners.get(type)?.delete(listener);
  });

  dispatch(type: "resize" | "scroll"): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

function installVisualViewport(): FakeVisualViewport {
  const viewport = new FakeVisualViewport();
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    writable: true,
    value: viewport,
  });
  return viewport;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.destroy();
  if (originalVisualViewport) Object.defineProperty(window, "visualViewport", originalVisualViewport);
  else Reflect.deleteProperty(window, "visualViewport");
  document.documentElement.style.removeProperty("--mobile-vh");
  document.documentElement.style.removeProperty("--mobile-vv-top");
});

describe("mobile visual viewport tracking", () => {
  it("publishes the visual viewport height and upward pan offset on resize and scroll", () => {
    const viewport = installVisualViewport();
    const store = createAppStore({ timing: CURRENT_TIMING_LARGE });
    stores.push(store);
    render(<App store={store} />);
    const style = document.documentElement.style;

    expect(style.getPropertyValue("--mobile-vh")).toBe("844px");
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("0px");

    // iOS shrinks the visual viewport for the keyboard and pans it upward to
    // keep the focused composer visible. Both values must reach the shell.
    act(() => {
      viewport.height = 520;
      viewport.offsetTop = 244;
      viewport.dispatch("resize");
    });
    expect(style.getPropertyValue("--mobile-vh")).toBe("520px");
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("244px");

    act(() => {
      viewport.height = 500.4;
      viewport.offsetTop = 318.6;
      viewport.dispatch("scroll");
    });
    expect(style.getPropertyValue("--mobile-vh")).toBe("500px");
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("319px");

    // Closing the keyboard restores the full viewport and resets the pan offset.
    act(() => {
      viewport.height = 844;
      viewport.offsetTop = 0;
      viewport.dispatch("resize");
    });
    expect(style.getPropertyValue("--mobile-vh")).toBe("844px");
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("0px");
  });

  it("clamps a negative offset and clears the properties and listeners on unmount", () => {
    const viewport = installVisualViewport();
    const store = createAppStore({ timing: CURRENT_TIMING_LARGE });
    stores.push(store);
    const view = render(<App store={store} />);
    const style = document.documentElement.style;

    act(() => {
      viewport.offsetTop = 220;
      viewport.dispatch("resize");
    });
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("220px");

    // Overscroll can briefly report a negative offset; never shift above the top.
    act(() => {
      viewport.offsetTop = -12;
      viewport.dispatch("scroll");
    });
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("0px");

    view.unmount();
    expect(style.getPropertyValue("--mobile-vh")).toBe("");
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("");
    expect(viewport.removeEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
    expect(viewport.removeEventListener).toHaveBeenCalledWith("scroll", expect.any(Function));

    // Even if a late event is dispatched, removed listeners must not republish.
    act(() => {
      viewport.height = 500;
      viewport.offsetTop = 180;
      viewport.dispatch("resize");
      viewport.dispatch("scroll");
    });
    expect(style.getPropertyValue("--mobile-vh")).toBe("");
    expect(style.getPropertyValue("--mobile-vv-top")).toBe("");
  });
});

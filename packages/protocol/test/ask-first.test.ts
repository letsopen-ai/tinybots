import { describe, expect, it } from "vitest";
import { isBrowserApp, stepAllowsAlways } from "../src/ask-first";

describe("Always allow in one app", () => {
  it.each([
    "Safari", "Safari Technology Preview", "com.apple.Safari", "Google Chrome", "Google Chrome Canary", "google-chrome",
    "Google-chrome", "google-chrome-stable", "chrome.exe", "com.google.Chrome.canary", "Chromium", "chromium-browser",
    "org.chromium.Chromium", "Firefox", "firefox-esr", "Firefox Developer Edition", "org.mozilla.firefox", "Navigator",
    "Microsoft Edge", "Microsoft\u200bEdge", "microsoft-edge", "microsoft-edge-dev", "msedge.exe", "com.microsoft.edgemac",
    "Brave Browser", "brave-browser", "com.brave.Browser", "Opera", "Opera GX", "com.operasoftware.Opera", "vivaldi-stable",
    "Arc", "company.thebrowser.Browser", "Dia", "Zen", "app.zen_browser.zen", "Orion", "LibreWolf", "Tor Browser", "Yandex",
    "Yandex Browser", "Internet Explorer", "iexplore.exe", "Samsung Internet", "Web", "org.gnome.Epiphany", "Helium", "Floorp",
    "SigmaOS", "Ladybird", "qutebrowser", "ChatGPT Atlas", "Comet", "DuckDuckGo", "QQ浏览器", "360安全浏览器",
    "\uff27\uff4f\uff4f\uff47\uff4c\uff45 \uff23\uff48\uff52\uff4f\uff4d\uff45",
  ])("is never offered in the browser %s", (app) => {
    expect(isBrowserApp(app)).toBe(true);
    expect(stepAllowsAlways("send", app)).toBe(false);
    expect(stepAllowsAlways("delete", app)).toBe(false);
  });

  it.each([
    "Mail", "Messages", "Finder", "Photos", "Microsoft Outlook", "Slack", "Telegram", "WhatsApp", "Thunderbird", "Notes",
    "Discord", "Signal", "WeChat", "微信", "Nautilus", "File Explorer", "explorer.exe", "ArcGIS Pro", "Spark Mail", "1Password",
  ])("is offered in %s to send or delete, and never to pay or change an account", (app) => {
    expect(stepAllowsAlways("send", app)).toBe(true);
    expect(stepAllowsAlways("delete", app)).toBe(true);
    expect(stepAllowsAlways("pay", app)).toBe(false);
    expect(stepAllowsAlways("account", app)).toBe(false);
  });

  it.each([null, undefined, "", "  "])("is not offered without the name of the app (%s)", (app) => {
    expect(stepAllowsAlways("send", app)).toBe(false);
  });
});

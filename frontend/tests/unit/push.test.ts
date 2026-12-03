import { describe, expect, it } from "vitest";
import { type PushEnv, browserOf, pushHelp } from "../../src/push";

const MAC_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAC_SAFARI_15 =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Safari/605.1.15";
const MAC_SAFARI_17 =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15";
const WIN_FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";

const env = (ua: string, over: Partial<PushEnv> = {}): PushEnv => ({
  ua,
  secure: true,
  serviceWorker: true,
  pushManager: true,
  notification: true,
  ...over,
});

describe("which browser", () => {
  it("tells Chrome, Safari and Firefox apart, and spots a Mac", () => {
    expect(browserOf(MAC_CHROME)).toMatchObject({ name: "chrome", mac: true });
    expect(browserOf(MAC_SAFARI_17)).toMatchObject({ name: "safari", mac: true, safariMajor: 17 });
    expect(browserOf(WIN_FIREFOX)).toMatchObject({ name: "firefox", mac: false });
  });
});

describe("why notifications don't work", () => {
  it("blocked in Chrome on a Mac: the site setting, then the Mac's own setting", () => {
    const help = pushHelp("denied", env(MAC_CHROME));
    expect(help.steps[0]).toMatch(/Site settings/);
    expect(help.steps[1]).toMatch(/System Settings › Notifications › Chrome/);
  });

  it("blocked in Safari points at Safari's website settings", () => {
    expect(pushHelp("denied", env(MAC_SAFARI_17)).steps[0]).toMatch(/Safari › Settings › Websites/);
  });

  it("a private window or a locked-down browser", () => {
    expect(pushHelp("unsupported", env(MAC_CHROME, { serviceWorker: false })).steps[0]).toMatch(/not private/);
  });

  it("an old Safari", () => {
    expect(pushHelp("unsupported", env(MAC_SAFARI_15, { pushManager: false })).why).toMatch(/Safari 16/);
  });

  it("an insecure address", () => {
    expect(pushHelp("unsupported", env(MAC_CHROME, { secure: false })).why).toMatch(/https/);
  });

  it("once on, explains that the network type doesn't matter", () => {
    const steps = pushHelp("subscribed", env(MAC_CHROME)).steps.join(" ");
    expect(steps).toMatch(/Wi-Fi or ethernet doesn't matter/);
    expect(steps).toMatch(/Chrome must be running/);
  });
});

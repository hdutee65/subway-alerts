import { describe, expect, it } from "vitest";
import { skyAt, skyline } from "../../src/views/skyline";

describe("the sky over the city", () => {
  it("follows the sun, winter and summer", () => {
    expect(skyAt(new Date("2026-12-16T12:15:00-05:00"))).toBe("day");
    expect(skyAt(new Date("2026-12-16T07:10:00-05:00"))).toBe("dawn");
    expect(skyAt(new Date("2026-12-16T16:35:00-05:00"))).toBe("dusk"); // sunset is about 4:30
    expect(skyAt(new Date("2026-12-16T19:30:00-05:00"))).toBe("night");
    expect(skyAt(new Date("2026-06-21T19:00:00-04:00"))).toBe("day");
    expect(skyAt(new Date("2026-06-21T20:35:00-04:00"))).toBe("dusk"); // sunset is about 8:30
  });

  it("shows how service is going, and stays out of a screen reader's way", () => {
    const el = skyline("stopped", "#0062cf", new Date("2026-12-16T12:15:00-05:00"));
    expect(el.className).toBe("skyline sky-day is-stopped");
    expect(el.getAttribute("aria-hidden")).toBe("true");
  });
});

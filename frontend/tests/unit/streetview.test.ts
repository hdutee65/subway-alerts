import { describe, expect, it } from "vitest";
import { compassHeading, signedGap, streetViewUrl } from "../../src/streetview";

describe("streetViewUrl", () => {
  it("points the Embed API at the spot, facing the map's way", () => {
    const url = new URL(streetViewUrl(40.748441, -73.985664, -30, "k"));
    expect(url.origin + url.pathname).toBe("https://www.google.com/maps/embed/v1/streetview");
    expect(url.searchParams.get("location")).toBe("40.748441,-73.985664");
    expect(url.searchParams.get("heading")).toBe("330");
    expect(url.searchParams.get("key")).toBe("k");
  });
});

describe("compass", () => {
  it("reads the iPhone's compass heading", () => {
    const e = { webkitCompassHeading: 87, alpha: 10, absolute: false } as unknown as DeviceOrientationEvent;
    expect(compassHeading(e)).toBe(87);
  });
  it("turns Android's absolute alpha into a clockwise heading", () => {
    expect(compassHeading({ alpha: 90, absolute: true } as DeviceOrientationEvent)).toBe(270);
    expect(compassHeading({ alpha: 0, absolute: true } as DeviceOrientationEvent)).toBe(0);
  });
  it("ignores readings that aren't tied to north", () => {
    expect(compassHeading({ alpha: 90, absolute: false } as DeviceOrientationEvent)).toBeNull();
  });
  it("takes the short way round", () => {
    expect(signedGap(10, 350)).toBe(20);
    expect(signedGap(350, 10)).toBe(-20);
    expect(signedGap(180, 0)).toBe(-180);
  });
});

import { describe, expect, it } from "vitest";
import { type MotionFix, addFix, alongLine, hasBoarded, hasLeft, motionOf, walkMinutes } from "../../src/motion";

const T = 1_800_000_000_000;
const M = 1 / 111_320; // a meter of latitude
/** One fix every 2 s for 20 s, going north at this speed. */
const going = (mps: number, more: Partial<MotionFix> = {}): MotionFix[] =>
  Array.from({ length: 11 }, (_, i) => ({ lat: 40.7 + i * 2 * mps * M, lon: -73.95, t: T + i * 2000, ...more }));
const end = T + 20_000;

describe("knowing you're moving", () => {
  it("tells standing, walking and riding apart from the distance covered", () => {
    expect(motionOf(going(0), end).kind).toBe("still");
    expect(motionOf(going(1.4), end).kind).toBe("walking");
    expect(motionOf(going(11), end)).toMatchObject({ kind: "riding" });
  });

  it("doesn't take GPS jitter for walking", () => {
    const jitter = going(0).map((f, i) => ({ ...f, lat: f.lat + (i % 2 ? 8 : 0) * M, accuracy: 15 }));
    expect(motionOf(jitter, end).kind).toBe("still");
  });

  it("uses the phone's own speed, and one wild reading can't win", () => {
    const track = going(0, { speed: 1.3, heading: 90 });
    track[9] = { ...(track[9] as MotionFix), speed: 30 };
    expect(motionOf(track, end)).toMatchObject({ kind: "walking", heading: 90 });
  });

  it("claims nothing with old, rough or too few fixes", () => {
    expect(motionOf(going(10), end + 60_000).kind).toBe("unknown"); // underground
    expect(motionOf(going(10, { accuracy: 500 }), end).kind).toBe("unknown");
    expect(motionOf(going(10).slice(0, 2), end).kind).toBe("unknown");
  });

  it("forgets fixes from more than 20 seconds ago", () => {
    const track = addFix(going(1), { lat: 40.8, lon: -73.95, t: end + 10_000 });
    expect(track[0]?.t).toBe(T + 10_000);
  });
});

describe("what that says about the ride", () => {
  const stops = [40.7, 40.71, 40.72].map((lat) => ({ lat, lon: -73.95 }));
  const riding = { kind: "riding", mps: 10, heading: 0 } as const;
  const walking = { kind: "walking", mps: 1.4, heading: 0 } as const;

  it("measures how far along the line you are", () => {
    const { off, along } = alongLine({ lat: 40.715, lon: -73.949 }, stops);
    expect(off).toBeGreaterThan(70);
    expect(off).toBeLessThan(100);
    expect(Math.round(along / 10)).toBe(167);
  });

  it("knows you got on once you're moving along the line, not before", () => {
    expect(hasBoarded(stops, { lat: 40.704, lon: -73.95 }, riding)).toBe(true);
    expect(hasBoarded(stops, { lat: 40.704, lon: -73.95 }, walking)).toBe(false);
    expect(hasBoarded(stops, { lat: 40.7005, lon: -73.95 }, riding)).toBe(false); // still at the stop
    expect(hasBoarded(stops, { lat: 40.704, lon: -73.96 }, riding)).toBe(false); // some other street
  });

  it("knows you got off once you walk away", () => {
    const stop = stops[2] as { lat: number; lon: number };
    expect(hasLeft(stop, { lat: 40.721, lon: -73.95 }, walking)).toBe(true);
    expect(hasLeft(stop, { lat: 40.721, lon: -73.95 }, riding)).toBe(false);
    expect(hasLeft(stop, stop, walking)).toBe(false);
  });

  it("times a walk by your own pace", () => {
    expect(walkMinutes(800, { kind: "still", mps: 0, heading: null })).toBe(10);
    expect(walkMinutes(800, { ...walking, mps: 1.9 })).toBe(7);
  });
});

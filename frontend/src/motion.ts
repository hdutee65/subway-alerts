// Are you moving, and how? Worked out on the phone from its own location fixes: how fast it
// says it's going, or (when it doesn't say) how far it got in the last few seconds. Nothing
// here is sent anywhere.

import { distanceM } from "./offline/planner";

export interface MotionFix {
  lat: number;
  lon: number;
  t: number; // ms
  speed?: number | null; // meters a second, when the phone knows it
  heading?: number | null; // which way you're going, degrees from north
  accuracy?: number | null; // the fix is good to this many meters
}

export interface Motion {
  /** "unknown": no good fix lately (underground, say), so nothing is claimed. */
  kind: "unknown" | "still" | "walking" | "riding";
  mps: number;
  heading: number | null; // only while moving: standing still it's noise
}

const WINDOW_MS = 20_000; // long enough to see past GPS jitter, short enough to notice you stopped
const SPEEDS_MS = 10_000;
const STALE_MS = 12_000; // fixes come every second or two: a gap this long means we no longer know
const ROUGH_M = 65; // a fix worse than this can "move" a block by itself
const STILL_MPS = 0.5;
const RIDE_MPS = 4.5; // about 10 mph: faster than people walk or jog to a train
const NOWHERE: Motion = { kind: "unknown", mps: 0, heading: null };

/** Keep just the fixes motionOf() needs. */
export function addFix(track: MotionFix[], fix: MotionFix): MotionFix[] {
  return [...track.filter((f) => fix.t - f.t <= WINDOW_MS && f.t < fix.t), fix];
}

export function motionOf(track: MotionFix[], now: number): Motion {
  const good = track.filter((f) => (f.accuracy ?? 0) <= ROUGH_M);
  const last = good[good.length - 1];
  const first = good[0];
  if (!last || !first || now - last.t > STALE_MS) return NOWHERE;
  const said = good
    .filter((f) => last.t - f.t <= SPEEDS_MS && typeof f.speed === "number" && f.speed >= 0)
    .map((f) => f.speed as number)
    .sort((a, b) => a - b);
  let mps: number;
  if (said.length >= 2) {
    mps = said[Math.floor(said.length / 2)] ?? 0; // the middle one: one wild fix can't win
  } else {
    const secs = (last.t - first.t) / 1000;
    if (secs < 8) return NOWHERE;
    const far = distanceM(first.lat, first.lon, last.lat, last.lon);
    mps = far < Math.max(12, last.accuracy ?? 0) ? 0 : far / secs;
  }
  if (mps < STILL_MPS) return { kind: "still", mps: 0, heading: null };
  const heading = typeof last.heading === "number" && last.heading >= 0 ? last.heading : null;
  return { kind: mps >= RIDE_MPS ? "riding" : "walking", mps, heading };
}

/** "18 mph", for a ride. */
export const mph = (mps: number): string => `${Math.round(mps * 2.23694)} mph`;

interface Spot {
  lat: number;
  lon: number;
}

/** Meters from a spot to a line through these points, and how far along it that is (meters). */
export function alongLine(p: Spot, line: Spot[]): { off: number; along: number } {
  let best = { off: Infinity, along: 0 };
  let run = 0;
  const kx = 111_320 * Math.cos((p.lat * Math.PI) / 180);
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as Spot;
    const b = line[i] as Spot;
    const [ax, ay] = [(a.lon - p.lon) * kx, (a.lat - p.lat) * 111_320];
    const [dx, dy] = [(b.lon - a.lon) * kx, (b.lat - a.lat) * 111_320];
    const long = Math.hypot(dx, dy);
    const k = long ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (long * long))) : 0;
    const off = Math.hypot(ax + k * dx, ay + k * dy);
    if (off < best.off) best = { off, along: run + k * long };
    run += long;
  }
  return best;
}

const ON_LINE_M = 350; // stops are joined by straight lines here; the real street or track bends
const LEFT_M = 200;

/**
 * Did you get on without telling the app? True once you're going at vehicle speed along this
 * ride's line, clearly past the stop where you board it.
 */
export function hasBoarded(stops: Spot[], at: Spot, motion: Motion): boolean {
  if (motion.kind !== "riding" || stops.length < 2) return false;
  const { off, along } = alongLine(at, stops);
  return off <= ON_LINE_M && along >= LEFT_M;
}

/** At the end of a ride: you're on foot and away from the platform, so you got off. */
export function hasLeft(stop: Spot, at: Spot, motion: Motion): boolean {
  const far = distanceM(stop.lat, stop.lon, at.lat, at.lon);
  return motion.kind === "walking" && far >= 80 && far <= 600;
}

const EASY_MPS = 80 / 60; // 80 m a minute

/** Minutes left on a walk of this many meters, at the pace you're really walking. */
export function walkMinutes(meters: number, motion: Motion): number {
  const pace = motion.kind === "walking" ? Math.min(2, Math.max(0.8, motion.mps)) : EASY_MPS;
  return Math.max(1, Math.round(meters / pace / 60));
}

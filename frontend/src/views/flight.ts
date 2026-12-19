// The fly-through's numbers: how long each leg takes, where the stops are along the way, and
// how the camera and the buildings keep out of each other's way. No map in here, so all of
// it can be tested.

import type { RouteGeometry } from "./routemap";

type Position = [number, number];

/** The path length unit used along a trip (degrees east at New York's latitude), in meters. */
export const UNIT_M = 84_300;

const span = (a: Position, b: Position) => Math.hypot(b[0] - a[0], (b[1] - a[1]) * 1.32);
const ease = (k: number) => (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);

export interface Leg {
  from: number; // shares (0..1) of the trip's whole length
  to: number;
  start: number; // ms into the flight
  end: number;
  ride: boolean;
}

export interface Flight {
  duration: number;
  meters: number;
  legs: Leg[];
  /** How far along the trip you are (0..1) this many ms into the flight. */
  at(ms: number): number;
}

/** Lengths of a trip's legs, in path units. */
function legLengths(lines: RouteGeometry["lines"]): number[] {
  return lines.features.map((x) => {
    if (x.geometry.type !== "LineString") return 0;
    const c = x.geometry.coordinates as Position[];
    return c.slice(1).reduce((n, p, i) => n + span(c[i] as Position, p), 0);
  });
}

/**
 * Time for each leg. By distance alone a two-block walk would flash by in half a second next
 * to a train ride, so every leg gets long enough to see. Each one eases in and out: the train
 * pulls away from the platform and brakes into your stop.
 */
export function flightPlan(lines: RouteGeometry["lines"]): Flight {
  const lengths = legLengths(lines);
  const total = lengths.reduce((a, b) => a + b, 0) || 1;
  const legs: Leg[] = [];
  let f = 0;
  let t = 0;
  lines.features.forEach((x, i) => {
    const share = (lengths[i] ?? 0) / total;
    const ride = x.properties.kind === "ride";
    const km = ((lengths[i] ?? 0) * UNIT_M) / 1000;
    const ms = ride ? Math.min(36_000, 6000 + km * 1500) : Math.min(9000, 2200 + km * 6000);
    legs.push({ from: f, to: f + share, start: t, end: t + ms, ride });
    f += share;
    t += ms;
  });
  return {
    duration: t,
    meters: total * UNIT_M,
    legs,
    at(ms) {
      const leg = legs.find((l) => ms < l.end) ?? legs[legs.length - 1];
      if (!leg) return 0;
      const k = Math.max(0, Math.min(1, (ms - leg.start) / (leg.end - leg.start)));
      return leg.from + (leg.to - leg.from) * ease(k);
    },
  };
}

/**
 * Where each stop of each ride sits along the trip (0..1). `names` lists each ride's stops in
 * trip order; the drawn curve passes through them at even steps (see smoothLines).
 */
export function stopShares(
  lines: RouteGeometry["lines"],
  names: string[][],
): { leg: number; name: string; at: number; point: Position }[] {
  const lengths = legLengths(lines);
  const total = lengths.reduce((a, b) => a + b, 0) || 1;
  const out: { leg: number; name: string; at: number; point: Position }[] = [];
  let before = 0;
  let ride = -1;
  lines.features.forEach((x, leg) => {
    if (x.properties.kind === "ride" && x.geometry.type === "LineString") {
      ride += 1;
      const stops = names[ride] ?? [];
      const c = x.geometry.coordinates as Position[];
      const every = (c.length - 1) / Math.max(1, stops.length - 1);
      let run = 0;
      c.forEach((p, i) => {
        if (i) run += span(c[i - 1] as Position, p);
        const name = i % every === 0 ? stops[i / every] : undefined;
        if (name !== undefined) out.push({ leg, name, at: (before + run) / total, point: p });
      });
    }
    before += lengths[leg] ?? 0;
  });
  return out;
}

/** Meters from the camera to what it looks at, and how high that puts it. */
export function cameraHeight(zoom: number, pitch: number, lat: number, viewHeight: number, fov = 36.87): number {
  const perPixel = (78271.517 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
  const distance = ((viewHeight / 2) * perPixel) / Math.tan((fov * Math.PI) / 360);
  return distance * Math.cos((pitch * Math.PI) / 180);
}

const SUNSET_DEG = 249; // west-southwest, the side the buildings catch the light on too

/** Where the setting sun is across the screen, in percent; outside 0–100 it's out of view. */
export function sunAcross(bearing: number, aspect: number, fov = 36.87): number {
  const off = ((((SUNSET_DEG - bearing) % 360) + 540) % 360) - 180;
  if (Math.abs(off) > 85) return -400; // behind you
  const edge = Math.tan((fov * Math.PI) / 360) * aspect;
  return Math.round(50 + (50 * Math.tan((off * Math.PI) / 180)) / edge);
}

export const FLY_PITCH = 73;
export const ROOF_MAX_M = 170; // no building is drawn taller than this in flight
export const CLEARANCE_M = 50; // the camera stays at least this far above the tallest of them

/** The closest zoom, up to the one wanted, that keeps the camera above every roof. */
export function safeZoom(want: number, pitch: number, lat: number, viewHeight: number): number {
  const high = cameraHeight(want, pitch, lat, viewHeight);
  const need = ROOF_MAX_M + CLEARANCE_M;
  return high >= need ? want : want - Math.log2(need / high);
}

// Looking down at the train at 90 - pitch degrees, the line of sight climbs this much per
// meter. A building that far from the route and no taller than that can't cross it.
const SIDE_M = 130;
const SIGHT = Math.tan(((90 - FLY_PITCH) * Math.PI) / 180) * 0.9;

/**
 * How tall to draw a building of `height` that stands `away` meters from the route. Right by
 * the track it stays under the line of sight to the train; further out, where it could only
 * get in the way for a moment on a bend, it may rise faster.
 */
export function flightRoof(height: number, away: number): number {
  const side = Math.max(0, away - 10);
  return Math.min(squash(height), SIGHT * Math.min(side, SIDE_M) + 0.7 * Math.max(0, side - SIDE_M));
}

/** Towers keep their order (taller stays taller) but fit under the limit. */
const squash = (h: number) => (h <= 60 ? h : 60 + (ROOF_MAX_M - 60) * (1 - Math.exp(-(h - 60) / 160)));

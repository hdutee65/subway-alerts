// Which train you're on, worked out from where the phone has been.
//
// A train is told apart from walking by speed (faster than any person on foot, held for
// half a minute), and the line by the stations you've gone past: each line's stops in
// order come with the offline schedule, so two stations in a row give the line and the
// way it's going. Lines that share tracks (the 2 and 3, say) can't be told apart this
// way, so then the app asks. Underground the phone often loses GPS between stations; the
// guess picks up again at the next fix.

import { distanceM } from "./offline/planner";

export interface Fix {
  lat: number;
  lon: number;
  /** When, in ms. */
  t: number;
}

export interface NetStations {
  stations: Record<string, { name: string; lat: number; lon: number; routes: string[] }>;
  patterns: Record<string, string[][]>;
}

export interface RideGuess {
  route: string;
  /** The stops in the order the train is going. */
  stops: string[];
  /** Index in `stops` of the last station you went past. */
  at: number;
}

/** Faster than this for a while is a train (or a car), not feet: about 25 km/h. */
export const RIDE_SPEED_MPS = 7;
const WINDOW_MS = 90_000;
const MIN_SPAN_MS = 30_000;
/** Close enough to a station to count as going through it. */
const NEAR_M = 300;

/** Average speed over the last minute and a half of fixes, or 0 if there's too little. */
export function speedMps(track: Fix[]): number {
  const last = track.at(-1);
  if (!last) return 0;
  const recent = track.filter((f) => last.t - f.t <= WINDOW_MS);
  const first = recent[0];
  if (!first || last.t - first.t < MIN_SPAN_MS) return 0;
  return distanceM(first.lat, first.lon, last.lat, last.lon) / ((last.t - first.t) / 1000);
}

/** The station nearest a spot, if one is close. */
export function nearestStation(net: NetStations, p: { lat: number; lon: number }, within = NEAR_M): string | null {
  let best: string | null = null;
  let bestM = within;
  for (const [id, s] of Object.entries(net.stations)) {
    const m = distanceM(p.lat, p.lon, s.lat, s.lon);
    if (m < bestM) {
      best = id;
      bestM = m;
    }
  }
  return best;
}

/** Every station within a short walk: a hub like Times Sq has one per line group. */
export function stationsNear(net: NetStations, p: { lat: number; lon: number }, within = 250): string[] {
  return Object.entries(net.stations)
    .map(([id, s]) => [id, distanceM(p.lat, p.lon, s.lat, s.lon)] as const)
    .filter(([, m]) => m <= within)
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => id);
}

/** Stations gone past, in order, each once in a row. */
export function stationsPassed(net: NetStations, track: Fix[]): string[] {
  const out: string[] = [];
  for (const f of track) {
    const id = nearestStation(net, f);
    if (id && out.at(-1) !== id) out.push(id);
  }
  return out;
}

/**
 * The lines that fit the stations passed, best first. With two or more stations, only
 * lines that stop at them in that order count, and the order gives the direction. With
 * one, every line there fits, both ways: then the rider has to say.
 */
export function guessRides(net: NetStations, passed: string[]): RideGuess[] {
  const last = passed.at(-1);
  if (!last) return [];
  const found: (RideGuess & { score: number })[] = [];
  for (const [route, patterns] of Object.entries(net.patterns)) {
    let best: (RideGuess & { score: number }) | null = null;
    for (const pattern of patterns) {
      const index = new Map(pattern.map((s, i) => [s, i]));
      const hits = passed.map((s) => index.get(s)).filter((i): i is number => i !== undefined);
      if (!index.has(last)) continue;
      if (passed.length === 1) {
        // Only one station so far: either way along the line is possible.
        for (const stops of [pattern, [...pattern].reverse()]) {
          const at = stops.indexOf(last);
          if (at < stops.length - 1) found.push({ route, stops, at, score: 1 });
        }
        best = null;
        break;
      }
      if (hits.length < 2) continue;
      const before = hits.at(-2) ?? 0;
      const now = hits.at(-1) ?? 0;
      if (before === now) continue;
      // The stations have to come in line order, all one way.
      const rising = now > before;
      const inOrder = hits.every((v, i) => i === 0 || (rising ? v > (hits[i - 1] ?? 0) : v < (hits[i - 1] ?? 0)));
      if (!inOrder) continue;
      const stops = rising ? pattern : [...pattern].reverse();
      const at = stops.indexOf(last);
      const score = hits.length;
      if (!best || score > best.score) best = { route, stops, at, score };
    }
    if (best) found.push(best);
  }
  const top = Math.max(0, ...found.map((g) => g.score));
  // One entry per line and direction, the best-fitting ones only.
  const seen = new Set<string>();
  return found
    .filter((g) => g.score === top)
    .filter((g) => {
      const key = `${g.route}|${g.stops.at(-1)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ route, stops, at }) => ({ route, stops, at }));
}

/** Move a confirmed ride along: the furthest stop on its line that you've reached since. */
export function advance(ride: RideGuess, passed: string[]): RideGuess {
  let at = ride.at;
  for (const s of passed) {
    const i = ride.stops.indexOf(s);
    if (i > at) at = i;
  }
  return { ...ride, at };
}

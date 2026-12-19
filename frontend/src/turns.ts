// Turn-by-turn for a walk, worked out here from the street path and the map's own street
// names. The router knows where the sidewalks are, but in New York it calls every one of them
// "the walkway"; so each straight stretch is named after the street it runs along.

import { bearing, distanceM } from "./offline/planner";

type Position = [number, number]; // lon, lat
interface Spot {
  lat: number;
  lon: number;
}
export interface Street {
  name: string;
  line: Position[];
}
interface Stretch {
  at: number; // meters from the start of the walk
  length: number;
  heading: number;
  points: [Position, Position];
}
export interface Turn {
  at: number; // meters from the start of the walk
  by: number; // degrees, negative is left; 0 for the start
  heading: number;
  street: string | null; // null: the map has no name for it
}

const WOBBLE_M = 14; // a path this close to a straight line is one
const SHORT_M = 35; // crossing a street, stepping round a corner: not a stretch of its own
const STRAIGHT_DEG = 35;
const BESIDE_M = 28; // a sidewalk is this close to the middle of its street
const PARALLEL_DEG = 22;
const LOST_M = 45; // further from the path than this, its turns aren't yours

const meters = (a: Position, b: Position) => distanceM(a[1], a[0], b[1], b[0]);
const head = (a: Position, b: Position) => bearing(a[1], a[0], b[1], b[0]);
const diff = (from: number, to: number) => ((to - from + 540) % 360) - 180;

/** How far `p` is from the segment a–b, and how far along it the nearest point is (meters). */
function toSegment(p: Position, a: Position, b: Position): { away: number; along: number } {
  const k = Math.cos((p[1] * Math.PI) / 180) * 111_320;
  const ax = (a[0] - p[0]) * k;
  const ay = (a[1] - p[1]) * 111_320;
  const dx = (b[0] - a[0]) * k;
  const dy = (b[1] - a[1]) * 111_320;
  const len = Math.hypot(dx, dy);
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (len * len))) : 0;
  return { away: Math.hypot(ax + t * dx, ay + t * dy), along: t * len };
}

/** The corners that matter (Douglas–Peucker): indexes into `path`. */
function corners(path: Position[], from = 0, to = path.length - 1): number[] {
  let worst = 0;
  let at = -1;
  for (let i = from + 1; i < to; i++) {
    const { away } = toSegment(path[i] as Position, path[from] as Position, path[to] as Position);
    if (away > worst) [worst, at] = [away, i];
  }
  if (worst <= WOBBLE_M) return [from, to];
  return [...corners(path, from, at).slice(0, -1), ...corners(path, at, to)];
}

function stretches(path: Position[]): Stretch[] {
  const run = [0];
  for (let i = 1; i < path.length; i++)
    run.push((run[i - 1] ?? 0) + meters(path[i - 1] as Position, path[i] as Position));
  const marks = corners(path);
  const all = marks.slice(1).map((to, i): Stretch => {
    const from = marks[i] ?? 0;
    const points: [Position, Position] = [path[from] as Position, path[to] as Position];
    return { at: run[from] ?? 0, length: (run[to] ?? 0) - (run[from] ?? 0), heading: head(...points), points };
  });
  const long = all.filter((s) => s.length >= SHORT_M);
  const kept = long.length ? long : all.slice(0, 1);
  // Two stretches the same way are one: you only crossed over or stepped around something.
  const out: Stretch[] = [];
  for (const s of kept) {
    const last = out.at(-1);
    if (last && Math.abs(diff(last.heading, s.heading)) < STRAIGHT_DEG) {
      last.length = s.at + s.length - last.at;
      if (s.length > meters(...last.points)) last.points = s.points;
      last.heading = s.heading;
    } else out.push({ ...s });
  }
  return out;
}

/** The street a stretch runs along: the closest one going the same way, most of the way. */
export function streetBeside([a, b]: [Position, Position], streets: Street[]): string | null {
  const way = head(a, b);
  const votes = new Map<string, number>();
  for (const k of [0.15, 0.32, 0.5, 0.68, 0.85]) {
    const p: Position = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
    let best: string | null = null;
    let near = BESIDE_M;
    for (const s of streets)
      for (let i = 1; i < s.line.length; i++) {
        const c = s.line[i - 1] as Position;
        const d = s.line[i] as Position;
        const { away } = toSegment(p, c, d);
        if (away >= near) continue;
        const off = Math.abs(diff(way, head(c, d)));
        if (Math.min(off, 180 - off) > PARALLEL_DEG) continue;
        near = away;
        best = s.name;
      }
    if (best) votes.set(best, (votes.get(best) ?? 0) + 1);
  }
  const [top] = [...votes].sort((x, y) => y[1] - x[1]);
  return top && top[1] >= 3 ? top[0] : null;
}

/** Every turn of a walk, the start first. */
export function turnsOf(path: Position[], streets: Street[]): Turn[] {
  if (path.length < 2) return [];
  const list = stretches(path);
  return list.map((s, i) => {
    const before = list[i - 1];
    return {
      at: before ? s.at : 0,
      by: before ? diff(before.heading, s.heading) : 0,
      heading: s.heading,
      street: streetBeside(s.points, streets),
    };
  });
}

export interface WalkProgress {
  left: number; // meters to the end of the walk, along the path
  on: Turn; // the stretch you're on
  next: Turn | null; // null: straight on to the end
  in: number; // meters to the next turn, or to the end
}

/** Where you are on the walk, or null when you're not on its path. */
export function walkProgress(path: Position[], turns: Turn[], here: Spot): WalkProgress | null {
  const p: Position = [here.lon, here.lat];
  let away = Infinity;
  let along = 0;
  let total = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1] as Position;
    const b = path[i] as Position;
    const hit = toSegment(p, a, b);
    if (hit.away < away) [away, along] = [hit.away, total + hit.along];
    total += meters(a, b);
  }
  const first = turns[0];
  if (away > LOST_M || !first) return null;
  const ahead = turns.findIndex((t, i) => i > 0 && t.at > along + 5);
  const next = turns[ahead] ?? null;
  const on = (next ? turns[ahead - 1] : turns.at(-1)) ?? first;
  return { left: total - along, on, next, in: (next ? next.at : total) - along };
}

/** "Turn left on Smith Street". Without a name on the map, just which way. */
export function turnText(turn: Turn): string {
  const side = turn.by < 0 ? "left" : "right";
  const size = Math.abs(turn.by);
  const what = size > 150 ? "Turn around" : size < 60 ? `Bear ${side}` : `Turn ${side}`;
  return turn.street ? `${what} on ${turn.street}` : what;
}

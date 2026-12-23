// The trip planner, running in the browser so it works with no signal (most of the
// subway is underground). A line-by-line port of backend/app/planner.py: same states,
// same costs, same answers. tests/unit/planner.test.ts checks both give the same
// totals on real data. Offline it uses the schedule only: no live trains or alerts.

import type { PlanOption, PlanResponse, PlanStep, PlanStop } from "../api";

export type Direction = "N" | "S";

export interface Subway {
  routes: Record<string, { name: string; color: string; text_color: string; sort: number; mode?: string }>;
  stations: Record<string, { name: string; lat: number; lon: number; routes: string[] }>;
  patterns: Record<string, string[][]>;
  headways: Record<string, Partial<Record<Direction, Record<string, (number | null)[]>>>>;
  run_times: Record<string, Record<string, number>>;
  transfers: [string, string, number][];
  /** LIRR only: day type -> "station|route|direction" -> departure minutes after midnight. */
  timetable?: Record<string, Record<string, number[]>>;
}

/** One network from two feeds (the subway plus the LIRR); ids don't clash. */
export function mergeData(a: Subway, b: Subway): Subway {
  return {
    routes: { ...a.routes, ...b.routes },
    stations: { ...a.stations, ...b.stations },
    patterns: { ...a.patterns, ...b.patterns },
    headways: { ...a.headways, ...b.headways },
    run_times: { ...a.run_times, ...b.run_times },
    transfers: [...a.transfers, ...b.transfers],
    timetable: { ...a.timetable, ...b.timetable },
  };
}

export const TRANSFER_PENALTY_S = 120;
const FEW_TRANSFERS_PENALTY_S = 900; // the "fewest changes" search: a change must save 15 min
const MAX_OPTIONS = 6;
const MAX_SEARCHES = 16;
const MAX_EXCLUDED = 2;
export const MAX_WAIT_S = 15 * 60;
const RAIL_MAX_WAIT_S = 30 * 60;
export const HERE = "@here"; // your location, or a typed place you start from
export const THERE = "@there"; // a typed place you're going to
const WALK_SPEED_MPS = 1.25;
export const DETOUR = 1.3;
const NEARBY_M = 1200; // always consider stations this close
const NEARBY_MAX = 8;
const REACH_LIMIT_M = 8000; // past this, walking to a station isn't a real option

export class PlanError extends Error {}
/** Nowhere near a station this phone knows. */
export class TooFarError extends PlanError {}

export interface RideStep {
  kind: "ride";
  route: string;
  direction: Direction;
  stops: string[];
  wait_s: number;
  ride_s: number;
  offsets: number[]; // seconds after leaving the first stop, one per stop
}
export interface WalkStep {
  kind: "walk";
  from: string;
  to: string;
  walk_s: number;
}
export type Step = RideStep | WalkStep;

export class Itinerary {
  constructor(public steps: Step[]) {}
  get rides(): RideStep[] {
    return this.steps.filter((s): s is RideStep => s.kind === "ride");
  }
  get total_s(): number {
    return this.steps.reduce((t, s) => t + (s.kind === "ride" ? s.wait_s + s.ride_s : s.walk_s), 0);
  }
  get transfers(): number {
    return Math.max(0, this.rides.length - 1);
  }
  get signature(): string {
    return this.rides.map((r) => r.route).join(">");
  }
}

/** Great-circle distance in meters (haversine). */
export function distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dp = (lat2 - lat1) * rad;
  const dl = (lon2 - lon1) * rad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dl / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(a));
}

export const walkSeconds = (meters: number): number => Math.round((meters * DETOUR) / WALK_SPEED_MPS);

/** Compass bearing from one point to another, degrees clockwise from north. */
export function bearing(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const y = Math.sin((lon2 - lon1) * rad) * Math.cos(lat2 * rad);
  const x =
    Math.cos(lat1 * rad) * Math.sin(lat2 * rad) -
    Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos((lon2 - lon1) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

/** Friday's last trains leave early on Saturday, and the schedule files them under Friday:
 * before this hour it's still the day before (see service_day in static.py). */
const DAY_STARTS_S = 3 * 3600;
const DAY_S = 24 * 3600;

/** The big holidays, when the MTA runs its Sunday schedule (see sunday_service in static.py). */
export function sundayService(day: Date): boolean {
  const [month, date, weekday] = [day.getUTCMonth() + 1, day.getUTCDate(), day.getUTCDay()];
  return (
    (month === 1 && date === 1) ||
    (month === 5 && weekday === 1 && date > 24) || // Memorial Day, the last Monday
    (month === 7 && date === 4) ||
    (month === 9 && weekday === 1 && date <= 7) || // Labor Day, the first Monday
    (month === 11 && weekday === 4 && date > 21 && date <= 28) || // Thanksgiving, the fourth Thursday
    (month === 12 && date === 25)
  );
}

const kindOf = (day: Date): string =>
  sundayService(day) || day.getUTCDay() === 0 ? "Sunday" : day.getUTCDay() === 6 ? "Saturday" : "Weekday";

/** What the schedule needs to know about a moment in New York, whatever time zone the phone
 * is set to. `seconds` count from the start of the service day, so 12:30 AM is 24:30. */
export function nyClock(when: Date): { day: string; nextDay: string; hour: number; seconds: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(when);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const hour = part("hour") % 24;
  const seconds = hour * 3600 + part("minute") * 60 + part("second"); // since midnight
  const early = seconds < DAY_STARTS_S;
  const dayAfter = (n: number) =>
    new Date(Date.UTC(part("year"), part("month") - 1, part("day") - (early ? 1 : 0) + n));
  return { day: kindOf(dayAfter(0)), nextDay: kindOf(dayAfter(1)), hour, seconds: early ? seconds + DAY_S : seconds };
}

type State =
  | { kind: "walk"; station: string; ridden: boolean }
  | { kind: "ride"; station: string; route: string; dir: Direction }
  | { kind: "arrive"; station: typeof THERE }; // at the destination place, after the last walk
const keyOf = (s: State): string =>
  s.kind === "walk"
    ? `w|${s.station}|${s.ridden ? 1 : 0}`
    : s.kind === "ride"
      ? `r|${s.station}|${s.route}|${s.dir}`
      : "arrive";

/** Min-heap ordered by cost, then insertion order (like Python's heapq with a counter). */
class Queue {
  private items: [number, number, State][] = [];
  private tie = 0;
  get size(): number {
    return this.items.length;
  }
  push(cost: number, state: State): void {
    const a = this.items;
    a.push([cost, this.tie++, state]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(a[i]!, a[p]!)) break;
      [a[i], a[p]] = [a[p]!, a[i]!];
      i = p;
    }
  }
  pop(): [number, number, State] {
    const a = this.items;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && less(a[l]!, a[m]!)) m = l;
        if (r < a.length && less(a[r]!, a[m]!)) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m]!, a[i]!];
        i = m;
      }
    }
    return top;
  }
}
const less = (x: [number, number, State], y: [number, number, State]) => x[0] < y[0] || (x[0] === y[0] && x[1] < y[1]);

/** A station id, or stations near a point with the walking time to each (see nearby()). */
export type Origin = string | Map<string, number>;
export type Destination = Origin;

export class Planner {
  private edges = new Map<string, [string, Direction, string, number][]>();
  private walks = new Map<string, Map<string, number>>();
  private ordered = new Map<string, number[]>();

  constructor(public data: Subway) {
    for (const [route, hops] of Object.entries(data.run_times)) {
      const positions = (data.patterns[route] ?? []).map((p) => new Map(p.map((stop, i) => [stop, i])));
      for (const [key, secs] of Object.entries(hops)) {
        const [a = "", b = ""] = key.split(">");
        const dir = direction(positions, a, b);
        if (!dir) continue;
        if (!this.edges.has(a)) this.edges.set(a, []);
        this.edges.get(a)!.push([route, dir, b, secs]);
      }
    }
    const addWalk = (a: string, b: string, secs: number) => {
      if (!this.walks.has(a)) this.walks.set(a, new Map());
      const m = this.walks.get(a)!;
      m.set(b, Math.min(secs, m.get(b) ?? 1e9));
    };
    for (const [a, b, secs] of data.transfers) {
      addWalk(a, b, secs);
      addWalk(b, a, secs);
    }
  }

  name(id: string): string {
    if (id === HERE) return "Your location";
    if (id === THERE) return "Destination";
    return this.data.stations[id]?.name ?? id;
  }

  complexOf(station: string): Set<string> {
    const name = this.name(station);
    const out = new Set([station]);
    for (const other of this.walks.get(station)?.keys() ?? []) if (this.name(other) === name) out.add(other);
    return out;
  }

  /** Stations near a point with the walk to each; see Planner.nearby in planner.py. */
  nearby(lat: number, lon: number, limitM = REACH_LIMIT_M): Map<string, number> {
    const byDistance = Object.entries(this.data.stations)
      .map(([id, s]) => [distanceM(lat, lon, s.lat, s.lon), id] as const)
      .sort((x, y) => x[0] - y[0] || (x[1] < y[1] ? -1 : 1));
    const first = byDistance[0];
    if (!first || first[0] > limitM) throw new TooFarError("That's too far from the subway and the LIRR to walk");
    // The radius widens with the distance to the closest station.
    const radius = Math.min(limitM, Math.max(NEARBY_M, first[0] * 1.5 + 500));
    const picked = new Map<string, number>();
    for (const [d, id] of byDistance.slice(0, NEARBY_MAX)) if (d <= radius) picked.set(id, d);
    if (first[0] > NEARBY_M) {
      // Sparse area: the closest subway and the closest LIRR station always make the list.
      for (const rail of [false, true]) {
        const closest = byDistance.find(([, id]) => this.isRailStation(id) === rail);
        if (closest && closest[0] <= limitM && !picked.has(closest[1])) picked.set(closest[1], closest[0]);
      }
    }
    return new Map([...picked].map(([id, d]) => [id, walkSeconds(d)]));
  }

  isRail(route: string): boolean {
    return this.data.routes[route]?.mode === "lirr";
  }

  isRailStation(station: string): boolean {
    return (this.data.stations[station]?.routes ?? []).some((r) => this.isRail(r));
  }

  /** Subway: half the scheduled gap. LIRR: the next train in the timetable once you reach
   * the platform, `elapsed` seconds into the trip (see expected_wait in planner.py). */
  expectedWait(route: string, dir: Direction, when: Date, station = "", elapsed = 0): number | null {
    if (station && this.data.timetable && this.isRail(route)) {
      return this.departures(station, route, dir, new Date(when.getTime() + elapsed * 1000), 1)[0] ?? null;
    }
    const { day, hour } = nyClock(new Date(when.getTime() + elapsed * 1000));
    const headway = this.data.headways[route]?.[dir]?.[day]?.[hour];
    if (headway === null || headway === undefined) return null;
    return Math.min(Math.floor(headway / 2), this.isRail(route) ? RAIL_MAX_WAIT_S : MAX_WAIT_S);
  }

  /** Seconds until the next few scheduled LIRR trains, soonest first: the rest of this
   * service day, then the next one's. */
  departures(station: string, route: string, dir: Direction, when: Date, count = 3): number[] {
    const { day, nextDay, seconds } = nyClock(when);
    const out: number[] = [];
    for (const [i, kind] of [day, nextDay].entries()) {
      const times = this.serviceTimes(kind, `${station}|${route}|${dir}`);
      const now = seconds - i * DAY_S;
      const minute = Math.floor((now + 59) / 60); // trains leave on the minute
      let lo = 0;
      let hi = times.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid]! < minute) lo = mid + 1;
        else hi = mid;
      }
      out.push(...times.slice(lo, lo + count - out.length).map((t) => t * 60 - now));
      if (out.length >= count) break;
    }
    return out;
  }

  /** One day type's departures in the order they run: the ones after midnight last. */
  private serviceTimes(kind: string, key: string): number[] {
    const id = `${kind}|${key}`;
    let times = this.ordered.get(id);
    if (!times) {
      times = (this.data.timetable?.[kind]?.[key] ?? [])
        .map((t) => (t * 60 < DAY_STARTS_S ? t + DAY_S / 60 : t))
        .sort((a, b) => a - b);
      this.ordered.set(id, times);
    }
    return times;
  }

  plan(
    origin: Origin,
    destination: Destination,
    when: Date,
    exclude: Set<string> = new Set(),
    transferPenalty = TRANSFER_PENALTY_S,
  ): Itinerary {
    // To a place: each nearby station ends the trip with a walk of finish.get(station).
    let goals = new Set<string>();
    let finish = new Map<string, number>();
    if (typeof destination === "string") {
      if (!this.data.stations[destination]) throw new PlanError("Unknown station");
      goals = this.complexOf(destination);
    } else {
      finish = destination;
    }
    let origins: Map<string, number>;
    if (typeof origin === "string") {
      if (!this.data.stations[origin]) throw new PlanError("Unknown station");
      if (goals.has(origin)) throw new PlanError("Pick two different stations");
      origins = new Map([...this.complexOf(origin)].map((s) => [s, 0]));
    } else {
      origins = origin;
    }

    const best = new Map<string, number>();
    // Cost isn't time: a penalty makes a trip look worse, not longer. The clock is the real
    // seconds since leaving, and the timetable is read with it (see planner.py).
    const clock = new Map<string, number>();
    const prev = new Map<string, State>();
    const starts = new Map<string, number>();
    const queue = new Queue();
    for (const [station, secs] of origins) {
      const st: State = { kind: "walk", station, ridden: false };
      best.set(keyOf(st), secs);
      clock.set(keyOf(st), secs);
      starts.set(keyOf(st), secs);
      queue.push(secs, st);
    }
    const push = (state: State, secs: number, from: State, penalty = 0) => {
      const k = keyOf(state);
      const cost = best.get(keyOf(from))! + secs + penalty;
      if (cost < (best.get(k) ?? Infinity)) {
        best.set(k, cost);
        clock.set(k, clock.get(keyOf(from))! + secs);
        prev.set(k, from);
        queue.push(cost, state);
      }
    };

    while (queue.size) {
      const [cost, , state] = queue.pop();
      if (cost > (best.get(keyOf(state)) ?? Infinity)) continue; // stale entry
      if (state.kind === "arrive" || goals.has(state.station)) return this.build(state, prev, clock, starts);
      const last = state.kind === "walk" ? finish.get(state.station) : undefined;
      if (last !== undefined) push({ kind: "arrive", station: THERE }, last, state);
      if (state.kind === "walk") {
        for (const [route, dir] of this.edges.get(state.station) ?? []) {
          if (exclude.has(route)) continue;
          const wait = this.expectedWait(route, dir, when, state.station, clock.get(keyOf(state)));
          if (wait === null) continue;
          push({ kind: "ride", station: state.station, route, dir }, wait, state, state.ridden ? transferPenalty : 0);
        }
        for (const [other, secs] of this.walks.get(state.station) ?? []) {
          push({ kind: "walk", station: other, ridden: state.ridden }, secs, state);
        }
      } else if (state.kind === "ride") {
        for (const [r, d, next, secs] of this.edges.get(state.station) ?? []) {
          if (r === state.route && d === state.dir)
            push({ kind: "ride", station: next, route: r, dir: d }, secs, state);
        }
        push({ kind: "walk", station: state.station, ridden: true }, 0, state);
      }
    }
    throw new PlanError("No subway route found between those places right now");
  }

  /**
   * Every reasonable way to go, fastest first: the same search as Planner.options in
   * planner.py (a breadth-first search over which lines to leave out, plus a "fewest
   * changes" search), so offline answers match the server's.
   */
  options(origin: Origin, destination: Destination, when: Date, limit = MAX_OPTIONS): Itinerary[] {
    const attempt = (exclude: Set<string>, penalty = TRANSFER_PENALTY_S): Itinerary | null => {
      try {
        const it = this.plan(origin, destination, when, exclude, penalty);
        const routes = it.rides.map((r) => r.route);
        const uTurn = routes.some((r, i) => i > 0 && r === routes[i - 1]); // the same line twice in a row
        return it.rides.length && !uTurn ? it : null;
      } catch (err) {
        if (!(err instanceof PlanError)) throw err;
        return null;
      }
    };
    const best = this.plan(origin, destination, when);
    if (!best.rides.length)
      throw new PlanError(
        `It's about a ${Math.max(1, Math.round(best.total_s / 60))} min walk, faster than the subway`,
      );
    const found = new Map([[best.signature, best]]);
    const keyOf = (set: Set<string>) => [...set].sort().join(" ");
    const frontier: [Set<string>, Itinerary][] = [[new Set(), best]];
    const seen = new Set([""]);
    let searches = 1;
    while (frontier.length && searches < MAX_SEARCHES) {
      const [leftOut, trip] = frontier.shift()!;
      for (const route of new Set(trip.rides.map((r) => r.route))) {
        const child = new Set([...leftOut, route]);
        if (child.size > MAX_EXCLUDED || seen.has(keyOf(child)) || searches >= MAX_SEARCHES) continue;
        seen.add(keyOf(child));
        searches += 1;
        const alt = attempt(child);
        if (alt) {
          if (!found.has(alt.signature)) found.set(alt.signature, alt);
          frontier.push([child, alt]);
        }
      }
    }
    const few = attempt(new Set(), FEW_TRANSFERS_PENALTY_S);
    if (few && !found.has(few.signature)) found.set(few.signature, few);

    const near = best.total_s * 1.5 + 300;
    const far = best.total_s * 2 + 600;
    const byTime = (a: Itinerary, b: Itinerary) => a.total_s - b.total_s || a.transfers - b.transfers;
    const ranked = [...found.values()].filter((it) => it.total_s <= far).sort(byTime);
    const close = ranked.filter((it) => it.total_s <= near);
    const firsts = new Map<string, Itinerary>();
    for (const it of close) if (!firsts.has(this.shape(it))) firsts.set(this.shape(it), it);
    const picked = [...firsts.values()].slice(0, limit);
    picked.push(...close.filter((it) => !picked.includes(it)).slice(0, limit - picked.length));
    for (const it of ranked) {
      if (picked.length >= limit) break;
      if (!picked.includes(it) && (!firsts.has(this.shape(it)) || it.transfers < best.transfers)) {
        if (!firsts.has(this.shape(it))) firsts.set(this.shape(it), it);
        picked.push(it);
      }
    }
    return picked.sort(byTime);
  }

  /** Where each ride gets on and off, by station name (a complex counts once). */
  shape(it: Itinerary): string {
    return it.rides.map((r) => `${this.name(r.stops[0] ?? "")}>${this.name(r.stops.at(-1) ?? "")}`).join("|");
  }

  terminal(route: string, dir: Direction, station: string): string | null {
    const patterns = (this.data.patterns[route] ?? [])
      .filter((p) => p.includes(station))
      .sort((a, b) => b.length - a.length);
    const p = patterns[0];
    if (!p) return null;
    return (dir === "N" ? p[p.length - 1] : p[0]) ?? null;
  }

  private build(
    goal: State,
    prev: Map<string, State>,
    clock: Map<string, number>,
    starts: Map<string, number>,
  ): Itinerary {
    const path = [goal];
    for (let s = prev.get(keyOf(goal)); s; s = prev.get(keyOf(s))) path.push(s);
    path.reverse();
    const at = (s: State) => clock.get(keyOf(s)) ?? 0;

    let arrive: WalkStep | null = null;
    if (goal.kind === "arrive") {
      // ended with a walk from the last station to the place
      const lastStation = path[path.length - 2]!;
      arrive = { kind: "walk", from: lastStation.station, to: THERE, walk_s: at(goal) - at(lastStation) };
      path.pop();
    }

    const steps: Step[] = [];
    const startCost = starts.get(keyOf(path[0]!));
    if (startCost) steps.push({ kind: "walk", from: HERE, to: path[0]!.station, walk_s: startCost });
    let i = 0;
    while (i < path.length - 1) {
      const here = path[i]!;
      const next = path[i + 1]!;
      if (here.kind === "walk" && next.kind === "walk") {
        steps.push({ kind: "walk", from: here.station, to: next.station, walk_s: at(next) - at(here) });
        i += 1;
      } else if (here.kind === "walk" && next.kind === "ride") {
        const stops = [next.station];
        const offsets = [0];
        let rideS = 0;
        let j = i + 1;
        while (j + 1 < path.length && path[j + 1]!.kind === "ride") {
          rideS += at(path[j + 1]!) - at(path[j]!);
          stops.push(path[j + 1]!.station);
          offsets.push(rideS);
          j += 1;
        }
        steps.push({
          kind: "ride",
          route: next.route,
          direction: next.dir,
          stops,
          wait_s: at(next) - at(here),
          ride_s: rideS,
          offsets,
        });
        i = j;
      } else {
        i += 1; // getting off: no time
      }
    }
    const last = steps[steps.length - 1];
    if (arrive && last?.kind === "walk") {
      // Two walks in a row (a passage to another station, then out to the place) are one walk.
      steps[steps.length - 1] = { kind: "walk", from: last.from, to: THERE, walk_s: last.walk_s + arrive.walk_s };
    } else if (arrive) steps.push(arrive);
    return new Itinerary(steps);
  }

  /** Same shape as GET /api/plan, so the screen draws it the same way. */
  response(
    origin: Origin,
    destination: Destination,
    when = new Date(),
    labels: { from?: string; to?: string } = {},
  ): PlanResponse {
    const now = Math.floor(when.getTime() / 1000);
    const fromName = typeof origin === "string" ? this.name(origin) : (labels.from ?? "Your location");
    const toName = typeof destination === "string" ? this.name(destination) : (labels.to ?? "Destination");
    const options = this.options(origin, destination, when).map((it) => this.option(it, when, fromName, toName));
    return {
      from_name: fromName,
      to_name: toName,
      generated_at: now,
      options: options.sort((a, b) => a.total_minutes - b.total_minutes),
    };
  }

  private stop(id: string, offset = 0): PlanStop {
    const s = this.data.stations[id];
    return { id, name: s?.name ?? id, lat: s?.lat ?? 0, lon: s?.lon ?? 0, offset_s: offset };
  }

  private option(it: Itinerary, when: Date, fromName: string, toName: string): PlanOption {
    const now = Math.floor(when.getTime() / 1000);
    let elapsed = 0;
    let ridden = false;
    const steps: PlanStep[] = it.steps.map((step) => {
      if (step.kind === "walk") {
        elapsed += step.walk_s;
        return {
          kind: "walk",
          minutes: step.walk_s ? Math.max(1, Math.round(step.walk_s / 60)) : 0,
          route: null,
          direction: null,
          toward: null,
          stops: [],
          wait_minutes: 0,
          live: false,
          next_trains: [],
          alerts: [],
          from_name: step.from === HERE ? fromName : this.name(step.from),
          to_name: step.to === THERE ? toName : this.name(step.to),
          to_id: step.to === THERE ? null : step.to, // the last walk (to a place) has no station
        };
      }
      const rail = this.isRail(step.route);
      // First LIRR train: the next few from the timetable, counted from now.
      const upcoming =
        rail && !ridden
          ? this.departures(step.stops[0] ?? "", step.route, step.direction, new Date((now + elapsed) * 1000)).map(
              (s) => Math.floor((elapsed + s) / 60),
            )
          : [];
      ridden = true;
      const departs = now + elapsed + step.wait_s;
      elapsed += step.wait_s + step.ride_s;
      const terminal = this.terminal(step.route, step.direction, step.stops[0] ?? "");
      const line = this.data.routes[step.route];
      return {
        kind: "ride",
        minutes: Math.max(1, Math.round(step.ride_s / 60)),
        route: step.route,
        direction: step.direction,
        toward: terminal ? this.name(terminal) : null,
        stops: step.stops.map((s, i) => this.stop(s, step.offsets[i] ?? 0)),
        wait_minutes: Math.round(step.wait_s / 60),
        departs_at: departs,
        live: false,
        next_trains: upcoming,
        alerts: [],
        mode: rail ? "lirr" : "subway",
        route_name: line?.name ?? null,
        color: line?.color ?? null,
        text_color: line?.text_color ?? null,
        from_name: null,
        to_name: null,
        to_id: null,
      };
    });
    return {
      total_minutes: Math.max(1, Math.round(elapsed / 60)),
      arrive_at: now + elapsed,
      transfers: it.transfers,
      worst_severity: 0,
      steps,
    };
  }
}

function direction(positions: Map<string, number>[], a: string, b: string): Direction | null {
  for (const pos of positions) {
    const pa = pos.get(a);
    const pb = pos.get(b);
    if (pa !== undefined && pb !== undefined) return pa < pb ? "N" : "S";
  }
  return null;
}

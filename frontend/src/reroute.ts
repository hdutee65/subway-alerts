// While a trip is under way: is the rest of it still running, and if not, what's a better way
// from where you'll be able to change? Only decisions live here; go.ts draws and asks.

import type { AlertOut, PlanOption, PlanResponse, PlanStep, TripCheck, TripEnd } from "./api";
import { isElsewhere } from "./bullets";
import type { GoLeg, GoState, GoView } from "./views/go";

const DELAYS = 2; // alert severity (see Severity in alerts.py)
const LATE_S = 8 * 60; // this far behind plan, it's worth looking for another way
const WORTH_S = 5 * 60; // a change of plan should save at least this much
const DELAY_SLACK_S = 10 * 60; // delays make our arrival a guess: a way this much later may still be better

export interface AskedLeg {
  leg: number; // index into the trip's legs
  from: number; // index of the first stop asked about
  route: string;
  direction: "N" | "S";
  stops: string[];
}

/** The train rides still ahead, from where you are on them. Buses aren't covered. */
export function ridesAhead(legs: GoLeg[], state: GoState, view: GoView): AskedLeg[] {
  return legs.flatMap((l, i) => {
    const { step } = l;
    if (
      i < state.leg ||
      l.kind !== "ride" ||
      step.mode === "bus" ||
      !step.route ||
      !step.direction ||
      isElsewhere(step.route)
    )
      return [];
    const from = i === state.leg && view.phase === "ride" ? view.stopIndex : 0;
    const stops = step.stops.slice(from).map((s) => s.id);
    return stops.length > 1 ? [{ leg: i, from, route: step.route, direction: step.direction, stops }] : [];
  });
}

export interface Trouble {
  kind: "closed" | "skips" | "delays" | "late";
  leg: number;
  stop: number; // closed: the last stop you can still reach on that leg
  alert: AlertOut | null;
}

/** The worst thing the check found that you didn't know when you set off. */
export function findTrouble(asked: AskedLeg[], found: TripCheck["legs"], known: ReadonlySet<string>): Trouble | null {
  const all = asked.flatMap((a, i): Trouble[] => {
    const answer = found[i];
    if (!answer) return [];
    const worst = [...answer.alerts].sort((x, y) => y.severity - x.severity)[0] ?? null;
    const last = a.from + a.stops.length - 1;
    if (answer.closed_from !== null)
      return [{ kind: "closed", leg: a.leg, stop: a.from + answer.closed_from, alert: worst }];
    if (answer.skips_yours) return [{ kind: "skips", leg: a.leg, stop: last, alert: worst }];
    const fresh = answer.alerts.find((x) => x.severity >= DELAYS && !known.has(x.id));
    return fresh ? [{ kind: "delays", leg: a.leg, stop: last, alert: fresh }] : [];
  });
  return all.find((t) => t.kind !== "delays") ?? all[0] ?? null;
}

export const isLate = (eta: number, planned: number): boolean => eta - planned >= LATE_S;

export interface ChangeAt {
  from: TripEnd;
  at?: number; // unix seconds you'll be there; left out: now
  keep: number | null; // stay on the ride you're on until this stop
}

/** A stop to plan from: ours by its id, one elsewhere by where it is. */
const endAt = (s: { id: string; name: string; lat: number; lon: number }): TripEnd =>
  isElsewhere(s.id) || !s.id ? { lat: s.lat, lon: s.lon, name: s.name } : s.id;

/**
 * Where a new way can start: where you stand, the station you're waiting at, or, on a train,
 * where you get off (before the closed track, if that's ahead). Null when there's nothing
 * left to change.
 */
export function changeAt(
  legs: GoLeg[],
  state: GoState,
  view: GoView,
  trouble: Trouble,
  here: { lat: number; lon: number } | null,
  now: number,
): ChangeAt | null {
  const leg = legs[state.leg];
  if (!leg || view.phase === "arrived") return null;
  if (view.phase === "walk") {
    const station = leg.target ? endAt(leg.target) : null;
    return here
      ? { from: { lat: here.lat, lon: here.lon }, keep: null }
      : station
        ? { from: station, keep: null }
        : null;
  }
  const stops = leg.step.stops;
  if (view.phase === "wait") return stops[0] ? { from: endAt(stops[0]), keep: null } : null;
  const last = stops.length - 1;
  const cut = trouble.leg === state.leg && trouble.kind !== "late" ? trouble : null;
  // Skipped: the stop before yours. Closed: the last one it reaches, which may be where you
  // are right now. Never one already behind you.
  const want = cut?.kind === "closed" ? cut.stop : cut?.kind === "skips" ? last - 1 : last;
  const off = Math.min(last, Math.max(want, view.stopIndex));
  if (off === last && state.leg === legs.length - 1 && cut?.kind !== "skips") return null; // it ends your trip anyway
  const stop = stops[off];
  if (stop && off === 0) return { from: endAt(stop), keep: null }; // you've only just got on: get off again
  const boarded = state.boardedAt ?? state.waitUntil;
  return stop ? { from: endAt(stop), at: Math.max(now, boarded + stop.offset_s), keep: off } : null;
}

/** Each ride as line, direction and where it lets you off. */
const shape = (steps: PlanStep[]): string =>
  steps
    .filter((s) => s.kind === "ride")
    .map((s) => `${s.route}${s.direction}>${s.stops.at(-1)?.name}`)
    .join(" ");

/**
 * The new way worth showing, or null: a different one that still runs. With closed track any
 * way through will do; otherwise it has to be worth the bother.
 */
export function betterWay(
  options: PlanOption[],
  legs: GoLeg[],
  state: GoState,
  change: ChangeAt,
  trouble: Trouble,
  eta: number,
): PlanOption | null {
  const rest = shape(legs.slice(change.keep === null ? state.leg : state.leg + 1).map((l) => l.step));
  const others = options
    .filter((o) => o.steps.some((s) => s.kind === "ride") && shape(o.steps) !== rest)
    .sort((a, b) => a.arrive_at - b.arrive_at);
  const best = others[0];
  if (!best) return null;
  if (trouble.kind === "closed" || trouble.kind === "skips") return best;
  return best.arrive_at <= eta + (trouble.kind === "delays" ? DELAY_SLACK_S : -WORTH_S) ? best : null;
}

/** The new way as one trip, starting with the rest of the ride you're on. */
export function joinTrip(
  plan: PlanResponse,
  option: PlanOption,
  legs: GoLeg[],
  state: GoState,
  change: ChangeAt,
): { plan: PlanResponse; option: PlanOption; boardedAt: number | null } {
  const riding = legs[state.leg]?.step;
  if (change.keep === null || !riding) return { plan, option, boardedAt: null };
  const boardedAt = state.boardedAt ?? state.waitUntil;
  const stops = riding.stops.slice(0, change.keep + 1);
  const first: PlanStep = {
    ...riding,
    stops,
    departs_at: boardedAt,
    minutes: Math.max(1, Math.round((stops.at(-1)?.offset_s ?? 0) / 60)),
    accessible: [], // these were about where you were going to get off
    elevators: [],
  };
  return {
    plan: { ...plan, generated_at: boardedAt },
    option: {
      ...option,
      steps: [first, ...option.steps],
      transfers: option.steps.filter((s) => s.kind === "ride").length,
      total_minutes: Math.max(1, Math.round((option.arrive_at - boardedAt) / 60)),
    },
    boardedAt,
  };
}

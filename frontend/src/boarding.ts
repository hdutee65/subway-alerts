// Where to stand on the platform so your transfer or exit is right there when you get off.
//
// The MTA doesn't publish which car lines up with which stairs, so this is worked out
// from real coordinates: the direction the train is moving into your stop (from the stop
// before it), and where you're headed next: the platform of the line you change to, or
// the street exit nearest your destination (from the MTA entrances dataset). If that's
// well ahead of the platform's middle, ride near the front; well behind, near the back.
// Otherwise it doesn't matter, and nothing is said. It's a tip, not a promise.

import type { PlanOption, PlanStep } from "./api";
import { bullet } from "./bullets";
import { h } from "./dom";
import { icon } from "./icons";

export type CarSpot = "front" | "back";

export interface BoardingTip {
  spot: CarSpot;
  /** What's there: the next line's route, or null for the exit. */
  route: string | null;
}

const MIN_AHEAD_M = 40; // a train is ~150 m long: closer to the middle than this, no tip
const MAX_REACH_M = 450; // farther than this, it isn't in the station: no tip

interface Point {
  lat: number;
  lon: number;
}

/** Meters east and north of `from`: flat-earth is fine at platform distances. */
function offsetM(from: Point, to: Point): [number, number] {
  const east = (to.lon - from.lon) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const north = (to.lat - from.lat) * 110_540;
  return [east, north];
}

/**
 * How far `target` is ahead of the stop you get off at, along the way the train is going
 * (meters; negative is behind). Null when the train's direction can't be told.
 */
export function aheadM(before: Point, stop: Point, target: Point): number | null {
  const [dx, dy] = offsetM(before, stop);
  const len = Math.hypot(dx, dy);
  if (len < 1) return null;
  const [tx, ty] = offsetM(stop, target);
  return (tx * dx + ty * dy) / len;
}

/** The tip for the ride at `index` in this option, if there is a useful one. */
export function boardingTip(option: PlanOption, index: number): BoardingTip | null {
  const ride = option.steps[index];
  if (!ride || ride.kind !== "ride" || (ride.mode ?? "subway") !== "subway") return null;
  const stops = ride.stops;
  const stop = stops[stops.length - 1];
  const before = stops[stops.length - 2];
  if (!stop || !before) return null;

  // Where you go next: the next train's platform, or the exit the last walk leaves by.
  const rest = option.steps.slice(index + 1);
  const nextRide = rest.find((s): s is PlanStep => s.kind === "ride");
  const walk = rest[0]?.kind === "walk" ? rest[0] : null;
  let target: Point | null = null;
  let route: string | null = null;
  if (nextRide && (nextRide.mode ?? "subway") === "subway" && nextRide.stops[0]) {
    target = nextRide.stops[0];
    route = nextRide.route;
  } else if (!nextRide && walk?.entrance) {
    target = walk.entrance;
  }
  if (!target) return null;
  const [ex, ny] = offsetM(stop, target);
  if (Math.hypot(ex, ny) > MAX_REACH_M) return null;
  const ahead = aheadM(before, stop, target);
  if (ahead === null || Math.abs(ahead) < MIN_AHEAD_M) return null;
  return { spot: ahead > 0 ? "front" : "back", route };
}

/** "Ride near the front: the A is right there when you get off." (see boarding.ts) */
export function carTip(option: PlanOption, index: number): HTMLElement | null {
  const tip = boardingTip(option, index);
  if (!tip) return null;
  return h(
    "span",
    { class: "car-tip", title: "Worked out from where the platforms and exits are; a tip, not a promise" },
    h("span", { class: "car-tip-icon", "aria-hidden": "true" }, icon("train", 20)),
    h("strong", {}, `Ride near the ${tip.spot}`),
    tip.route
      ? h("span", { class: "car-tip-why" }, "Closest to the ", bullet(tip.route, "sm"), " transfer")
      : h("span", { class: "car-tip-why" }, "Closest to your exit"),
  );
}

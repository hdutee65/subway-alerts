// "Start here" / "Go here" from any screen: the trip planner fills that box in, opening
// first if you're somewhere else. Kept in memory only: a stop can say where you are.

import type { LineWay } from "./nearby";

export type TripSide = "from" | "to";
type Fill = (stop: LineWay["stop"], side: TripSide) => void;

let fill: Fill | null = null;
let waiting: Parameters<Fill> | null = null;

export function planWith(stop: LineWay["stop"], side: TripSide): void {
  if (fill) return fill(stop, side);
  waiting = [stop, side];
  location.hash = "#plan";
}

/** The plan screen takes these while it's open. Returns true if one was waiting for it. */
export function onPlanWith(use: Fill, signal: AbortSignal): boolean {
  fill = use;
  signal.addEventListener("abort", () => {
    if (fill === use) fill = null;
  });
  const first = waiting;
  waiting = null;
  if (first) use(...first);
  return !!first;
}

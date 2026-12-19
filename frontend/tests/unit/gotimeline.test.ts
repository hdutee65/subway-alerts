import { describe, expect, it } from "vitest";
import type { DeparturesResponse, PlanStep } from "../../src/api";
import type { GoLeg } from "../../src/views/go";
import { type LegTimes, projectLegs, timesFor } from "../../src/views/gotimeline";

const T0 = 1_800_000_000;
const step = (s: Partial<PlanStep>) => ({ stops: [], wait_minutes: 0, next_trains: [], ...s }) as unknown as PlanStep;
const leg = (kind: "walk" | "ride", start: number, end: number, wait = 0): GoLeg => ({
  kind,
  step: step({ kind, wait_minutes: wait }),
  start: T0 + start * 60,
  end: T0 + end * 60,
  target: null,
});
// Ride until :10, walk 2, wait 3, ride 10, walk 5.
const legs = [leg("ride", 0, 10), leg("walk", 10, 12), leg("ride", 15, 25, 3), leg("walk", 25, 30)];
const mins = (spans: { start: number; end: number }[]) => spans.map((s) => [(s.start - T0) / 60, (s.end - T0) / 60]);
const at = (...m: number[]): LegTimes => ({ at: m.map((x) => T0 + x * 60), live: true });
const none = new Map<number, number>();

describe("the rest of the trip", () => {
  it("keeps the plan's waits when no departures are known", () => {
    expect(mins(projectLegs(legs, 0, T0 + 600, new Map(), none))).toEqual([
      [10, 12],
      [15, 25],
      [25, 30],
    ]);
  });

  it("takes the next departure you can make, so a late bus can cost more than its delay", () => {
    const times = new Map([[2, at(15, 45)]]);
    expect(mins(projectLegs(legs, 0, T0 + 600, times, none))[1]).toEqual([15, 25]);
    // Five minutes late: the :15 is gone by :17, and the next is at :45.
    expect(mins(projectLegs(legs, 0, T0 + 900, times, none))).toEqual([
      [15, 17],
      [45, 55],
      [55, 60],
    ]);
  });

  it("a timetabled train leaves on its time, however early you get there", () => {
    const rail = legs.map((l, i) =>
      i === 2 ? { ...l, step: { ...l.step, mode: "lirr" as const, departs_at: T0 + 15 * 60 } } : l,
    );
    expect(mins(projectLegs(rail, 0, T0 + 480, new Map(), none))[1]).toEqual([15, 25]); // two minutes early
  });

  it("uses the departure you picked while you can still make it", () => {
    const times = new Map([[2, at(15, 25, 35)]]);
    const picks = new Map([[2, T0 + 25 * 60 + 40]]); // picked before the live time moved 40 s
    expect(mins(projectLegs(legs, 0, T0 + 600, times, picks))[1]).toEqual([25, 35]);
    expect(mins(projectLegs(legs, 0, T0 + 1500, times, picks))[1]).toEqual([35, 45]);
  });
});

describe("departures of a ride's own line", () => {
  const data = {
    generated_at: T0,
    stations: [
      {
        boards: [
          { route: "L", direction: "S", minutes: [1], live: true },
          { route: "L", direction: "N", minutes: [4, 9], live: true },
        ],
      },
    ],
    bus_stops: [
      {
        boards: [
          { route: "n22", destination: "Mineola", minutes: [3], live: false },
          { route: "n22", destination: "Jamaica", minutes: [7], live: false },
        ],
      },
    ],
  } as unknown as DeparturesResponse;

  it("matches the line and the direction", () => {
    expect(timesFor(step({ route: "L", direction: "N" }), data)?.at).toEqual([T0 + 240, T0 + 540]);
    expect(timesFor(step({ route: "n22", mode: "bus", toward: "Jamaica" }), data)).toEqual({
      at: [T0 + 420],
      live: false,
    });
    expect(timesFor(step({ route: "G", direction: "N" }), data)).toBeNull();
  });
});

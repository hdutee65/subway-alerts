import { describe, expect, it } from "vitest";
import type { AlertOut, PlanOption, PlanResponse, PlanStep } from "../../src/api";
import { type Trouble, betterWay, changeAt, findTrouble, joinTrip, ridesAhead } from "../../src/reroute";
import { type GoState, goLegs, goView } from "../../src/views/go";

const T0 = 1_800_000_000;
const stops = (...ids: string[]) =>
  ids.map((id, i) => ({ id, name: id, lat: 40.7 + i / 100, lon: -73.95, offset_s: i * 120 }));
const ride = (route: string, ids: string[], more: Partial<PlanStep> = {}): PlanStep =>
  ({
    kind: "ride",
    mode: "subway",
    route,
    direction: "S",
    minutes: (ids.length - 1) * 2,
    wait_minutes: 2,
    next_trains: [],
    alerts: [],
    stops: stops(...ids),
    ...more,
  }) as unknown as PlanStep;
const option = (arrive: number, ...steps: PlanStep[]): PlanOption =>
  ({ arrive_at: T0 + arrive * 60, total_minutes: arrive, transfers: 0, worst_severity: 0, steps }) as PlanOption;
const trip = option(20, ride("L", ["A", "B", "C", "D"]), ride("G", ["D", "E", "F"]));
const plan = { from_name: "A", to_name: "F", generated_at: T0, options: [trip] } as PlanResponse;
const legs = goLegs(plan, trip, "F");
const aboard: GoState = { leg: 0, boardedAt: T0 + 120, waitUntil: T0 + 120 };
const waiting: GoState = { leg: 0, boardedAt: null, waitUntil: T0 + 120 };
const delay = (id: string): AlertOut => ({ id, severity: 2, header: "[L] trains are delayed" }) as unknown as AlertOut;
const ok = { closed_from: null, skips_yours: false, alerts: [] };
const at = (state: GoState, minutes: number) => goView(legs, state, T0 + minutes * 60);

describe("trouble on a trip under way", () => {
  it("asks only about what's still ahead of you", () => {
    expect(ridesAhead(legs, aboard, at(aboard, 5)).map((a) => [a.route, a.from, a.stops])).toEqual([
      ["L", 1, ["B", "C", "D"]],
      ["G", 0, ["D", "E", "F"]],
    ]);
  });

  it("puts closed track before delays, and counts stops from the start of the ride", () => {
    const asked = ridesAhead(legs, aboard, at(aboard, 5));
    expect(
      findTrouble(
        asked,
        [
          { ...ok, alerts: [delay("x")] },
          { ...ok, closed_from: 1 },
        ],
        new Set(),
      ),
    ).toMatchObject({ kind: "closed", leg: 1, stop: 1 });
    expect(findTrouble(asked, [{ ...ok, closed_from: 1 }, ok], new Set())).toMatchObject({ leg: 0, stop: 2 });
  });

  it("stays quiet about delays you knew of when you set off", () => {
    const asked = ridesAhead(legs, aboard, at(aboard, 5));
    const found = [{ ...ok, alerts: [delay("x")] }, ok];
    expect(findTrouble(asked, found, new Set(["x"]))).toBeNull();
    expect(findTrouble(asked, found, new Set())).toMatchObject({ kind: "delays", leg: 0 });
  });
});

describe("where a new way starts", () => {
  const closed = (leg: number, stop: number): Trouble => ({ kind: "closed", leg, stop, alert: null });

  it("is the station you wait at, or where you stand on a walk", () => {
    expect(changeAt(legs, waiting, at(waiting, 1), closed(0, 1), null, T0)).toEqual({ from: "A", keep: null });
  });

  it("is the last stop the train reaches, never one behind you", () => {
    const now = T0 + 5 * 60; // past B
    expect(changeAt(legs, aboard, at(aboard, 5), closed(0, 2), null, now)).toEqual({
      from: "C",
      at: T0 + 360,
      keep: 2,
    });
  });

  it("is where you are when the closed track starts right there", () => {
    const now = T0 + 5 * 60; // at or just past B, and nothing runs from B
    expect(changeAt(legs, aboard, at(aboard, 5), closed(0, 1), null, now)).toEqual({ from: "B", at: now, keep: 1 });
    expect(changeAt(legs, aboard, at(aboard, 2.5), closed(0, 0), null, T0 + 150)).toEqual({ from: "A", keep: null });
  });

  it("is your own stop when the trouble is on the next train", () => {
    expect(changeAt(legs, aboard, at(aboard, 5), closed(1, 0), null, T0 + 300)).toMatchObject({ from: "D", keep: 3 });
  });

  it("is nowhere when this train already takes you all the way", () => {
    const last: GoState = { leg: 1, boardedAt: T0 + 600, waitUntil: T0 + 600 };
    const late: Trouble = { kind: "late", leg: 1, stop: 0, alert: null };
    expect(changeAt(legs, last, at(last, 11), late, null, T0 + 660)).toBeNull();
  });
});

describe("the new way", () => {
  const change = { from: "D", at: T0 + 480, keep: 3 };
  const same = option(20, ride("G", ["D", "E", "F"]));
  const bus = option(26, ride("B62", ["D", "F"], { mode: "bus" }));
  const closed: Trouble = { kind: "closed", leg: 1, stop: 0, alert: null };

  it("is never the trip you're already on", () => {
    expect(betterWay([same, bus], legs, aboard, change, closed, T0 + 1200)).toBe(bus);
    expect(betterWay([same], legs, aboard, change, closed, T0 + 1200)).toBeNull();
  });

  it("has to be worth changing for when nothing is closed", () => {
    const late: Trouble = { ...closed, kind: "late" };
    expect(betterWay([bus], legs, aboard, change, late, T0 + 28 * 60)).toBeNull();
    expect(betterWay([bus], legs, aboard, change, late, T0 + 40 * 60)).toBe(bus);
  });

  it("keeps you on your train until the change", () => {
    const joined = joinTrip({ ...plan, generated_at: T0 + 480 }, bus, legs, aboard, change);
    const now = goLegs(joined.plan, joined.option, "F");
    expect(now.map((l) => l.step.route)).toEqual(["L", "B62"]);
    expect([now[0]?.start, now[0]?.end]).toEqual([T0 + 120, T0 + 480]);
    expect(now[1]?.start).toBe(T0 + 600); // two minutes' wait after getting off
    expect(joined.boardedAt).toBe(T0 + 120);
    expect(joined.option.transfers).toBe(1);
  });
});

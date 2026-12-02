import { describe, expect, it } from "vitest";
import type { PlanOption, PlanResponse, PlanStep } from "../../src/api";
import {
  type GoState,
  departureChoices,
  goEta,
  goLegs,
  goPosition,
  goSegments,
  goView,
  nearStop,
} from "../../src/views/go";

const stop = (id: string, lat: number, offset_s: number) => ({ id, name: id, lat, lon: -73.95, offset_s });
const step = (s: Partial<PlanStep>): PlanStep =>
  ({ minutes: 5, stops: [], wait_minutes: 0, live: false, next_trains: [], alerts: [], ...s }) as unknown as PlanStep;

const T0 = 1_800_000_000;
// Walk 4 min to A, wait 2 min, ride A→B→C→D (2 min apart), walk 3 min.
const option: PlanOption = {
  total_minutes: 15,
  arrive_at: T0 + 15 * 60,
  transfers: 0,
  worst_severity: 0,
  steps: [
    step({ kind: "walk", minutes: 4 }),
    step({
      kind: "ride",
      route: "G",
      minutes: 6,
      wait_minutes: 2,
      stops: [stop("A", 40.7, 0), stop("B", 40.71, 120), stop("C", 40.72, 240), stop("D", 40.73, 360)],
    }),
    step({ kind: "walk", minutes: 3 }),
  ],
};
const plan = { from_name: "Home", to_name: "Office", generated_at: T0, options: [option] } as PlanResponse;
const legs = goLegs(plan, option, { lat: 40.731, lon: -73.95, name: "Office" });

describe("GO mode timing", () => {
  it("plans each step from the departure", () => {
    expect(legs.map((l) => [l.kind, l.start - T0, l.end - T0])).toEqual([
      ["walk", 0, 240],
      ["ride", 360, 720],
      ["walk", 720, 900],
    ]);
    expect(legs[0]?.target?.id).toBe("A");
    expect(legs[2]?.target?.name).toBe("Office");
  });

  const onTrain = (boardedAt: number | null): GoState => ({ leg: 1, boardedAt, waitUntil: T0 + 360 });

  it("waits on the platform until you board, even when the train is due", () => {
    expect(goView(legs, onTrain(null), T0 + 300).phase).toBe("wait");
    expect(goView(legs, onTrain(null), T0 + 360 + 60).phase).toBe("wait");
  });

  it("counts stops by the clock once on the train", () => {
    const board = T0 + 400;
    expect(goView(legs, onTrain(board), board + 30)).toMatchObject({ phase: "ride", stopIndex: 0, stopsLeft: 3 });
    const v = goView(legs, onTrain(board), board + 250);
    expect(v).toMatchObject({ stopIndex: 2, stopsLeft: 1 });
    expect(v.nextStop?.id).toBe("D");
    expect(goView(legs, onTrain(board), board + 400).stopsLeft).toBe(0);
  });

  it("assumes you boarded at the planned time if you never tap", () => {
    expect(goView(legs, onTrain(null), T0 + 360 + 130)).toMatchObject({ phase: "ride", stopIndex: 1 });
  });

  it("lets GPS move you forward but never back", () => {
    const board = T0 + 400;
    expect(goView(legs, onTrain(board), board + 10, "C").stopIndex).toBe(2);
    expect(goView(legs, onTrain(board), board + 250, "A").stopIndex).toBe(2);
  });

  it("says you've arrived after the last step", () => {
    expect(goView(legs, { leg: 3, boardedAt: null, waitUntil: 0 }, T0).phase).toBe("arrived");
  });

  it("finds the station you're at within 150 m", () => {
    expect(nearStop(legs[1]!, 40.7201, -73.9505)?.id).toBe("C");
    expect(nearStop(legs[1]!, 40.715, -73.95)).toBeNull();
  });
});

describe("GO mode arrival and progress", () => {
  const arrive = T0 + 900; // the plan's arrival
  const wait = (waitUntil: number): GoState => ({ leg: 1, boardedAt: null, waitUntil });

  it("keeps the planned arrival while you're on time", () => {
    const s: GoState = { leg: 0, boardedAt: null, waitUntil: T0 };
    expect(goEta(legs, s, goView(legs, s, T0 + 60), T0 + 60)).toBe(arrive);
  });

  it("pushes the arrival back for a slow walk or a later train, and in for an earlier one", () => {
    const s: GoState = { leg: 0, boardedAt: null, waitUntil: T0 };
    expect(goEta(legs, s, goView(legs, s, T0 + 300), T0 + 300)).toBe(arrive + 60); // walk took 5 min, not 4
    expect(goEta(legs, wait(T0 + 360 + 480), goView(legs, wait(T0 + 840), T0 + 300), T0 + 300)).toBe(arrive + 480);
    expect(goEta(legs, wait(T0 + 300), goView(legs, wait(T0 + 300), T0 + 250), T0 + 250)).toBe(arrive - 60);
    const late: GoState = { leg: 1, boardedAt: T0 + 420, waitUntil: T0 + 360 };
    expect(goEta(legs, late, goView(legs, late, T0 + 500), T0 + 500)).toBe(arrive + 60);
  });

  it("splits the trip into walk, wait and ride pieces", () => {
    expect(goSegments(legs).map((s) => [s.kind, s.start - T0, s.end - T0])).toEqual([
      ["walk", 0, 240],
      ["wait", 240, 360],
      ["ride", 360, 720],
      ["walk", 720, 900],
    ]);
  });

  it("puts you on the bar where you are", () => {
    const s: GoState = { leg: 0, boardedAt: null, waitUntil: T0 };
    expect(goPosition(legs, goView(legs, s, T0), s, T0)).toBe(0);
    expect(goPosition(legs, goView(legs, wait(T0 + 360), T0 + 300), wait(T0 + 360), T0 + 300)).toBeCloseTo(240 / 900);
    const riding: GoState = { leg: 1, boardedAt: T0 + 360, waitUntil: T0 + 360 };
    expect(goPosition(legs, goView(legs, riding, T0 + 610), riding, T0 + 610)).toBeCloseTo(600 / 900); // at C
    const done: GoState = { leg: 3, boardedAt: null, waitUntil: 0 };
    expect(goPosition(legs, goView(legs, done, T0), done, T0)).toBe(1);
  });

  it("lists the trains you can catch, marking missed ones and your pick", () => {
    const ride = step({ kind: "ride", next_trains: [8, 1, 16, 8] });
    expect(departureChoices(ride, T0, T0 + 480, T0 + 300)).toEqual([
      { at: T0 + 60, missed: true, picked: false },
      { at: T0 + 480, missed: false, picked: true },
      { at: T0 + 960, missed: false, picked: false },
    ]);
    expect(departureChoices(step({ kind: "ride" }), T0, T0, T0)).toEqual([]);
  });
});

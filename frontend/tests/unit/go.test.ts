import { describe, expect, it } from "vitest";
import type { PlanOption, PlanResponse, PlanStep } from "../../src/api";
import { type GoState, goLegs, goView, nearStop } from "../../src/views/go";

const stop = (id: string, lat: number, offset_s: number) => ({
  id,
  name: id,
  lat,
  lon: -73.95,
  offset_s,
});
const step = (s: Partial<PlanStep>): PlanStep =>
  ({
    minutes: 5,
    stops: [],
    wait_minutes: 0,
    live: false,
    next_trains: [],
    alerts: [],
    ...s,
  }) as unknown as PlanStep;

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
      stops: [
        stop("A", 40.7, 0),
        stop("B", 40.71, 120),
        stop("C", 40.72, 240),
        stop("D", 40.73, 360),
      ],
    }),
    step({ kind: "walk", minutes: 3 }),
  ],
};
const plan = {
  from_name: "Home",
  to_name: "Office",
  generated_at: T0,
  options: [option],
} as PlanResponse;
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

  const onTrain = (boardedAt: number | null): GoState => ({
    leg: 1,
    boardedAt,
    waitUntil: T0 + 360,
  });

  it("waits on the platform until you board, even when the train is due", () => {
    expect(goView(legs, onTrain(null), T0 + 300).phase).toBe("wait");
    expect(goView(legs, onTrain(null), T0 + 360 + 60).phase).toBe("wait");
  });

  it("counts stops by the clock once on the train", () => {
    const board = T0 + 400;
    expect(goView(legs, onTrain(board), board + 30)).toMatchObject({
      phase: "ride",
      stopIndex: 0,
      stopsLeft: 3,
    });
    const v = goView(legs, onTrain(board), board + 250);
    expect(v).toMatchObject({ stopIndex: 2, stopsLeft: 1 });
    expect(v.nextStop?.id).toBe("D");
    expect(goView(legs, onTrain(board), board + 400).stopsLeft).toBe(0);
  });

  it("assumes you boarded at the planned time if you never tap", () => {
    expect(goView(legs, onTrain(null), T0 + 360 + 130)).toMatchObject({
      phase: "ride",
      stopIndex: 1,
    });
  });

  it("lets GPS move you forward but never back", () => {
    const board = T0 + 400;
    expect(goView(legs, onTrain(board), board + 10, "C").stopIndex).toBe(2);
    expect(goView(legs, onTrain(board), board + 250, "A").stopIndex).toBe(2);
  });

  it("says you've arrived after the last step", () => {
    expect(
      goView(legs, { leg: 3, boardedAt: null, waitUntil: 0 }, T0).phase,
    ).toBe("arrived");
  });

  it("finds the station you're at within 150 m", () => {
    expect(nearStop(legs[1]!, 40.7201, -73.9505)?.id).toBe("C");
    expect(nearStop(legs[1]!, 40.715, -73.95)).toBeNull();
  });
});

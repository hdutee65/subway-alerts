import { describe, expect, it } from "vitest";
import type { PlanOption, PlanStep } from "../../src/api";
import { aheadM, boardingTip } from "../../src/boarding";

const stop = (id: string, lat: number, lon: number) => ({ id, name: id, lat, lon, offset_s: 0 });
const step = (s: Partial<PlanStep>): PlanStep =>
  ({ minutes: 5, stops: [], wait_minutes: 0, live: false, next_trains: [], alerts: [], ...s }) as unknown as PlanStep;
const option = (steps: PlanStep[]): PlanOption => ({
  total_minutes: 20,
  arrive_at: 0,
  transfers: 1,
  worst_severity: 0,
  steps,
});

// A train heading north along a line of longitude, stopping at B.
const northbound = step({ kind: "ride", route: "L", stops: [stop("A", 40.7, -73.95), stop("B", 40.71, -73.95)] });

describe("where to stand on the train", () => {
  it("measures how far a point is ahead along the way the train is going", () => {
    const a = { lat: 40.7, lon: -73.95 };
    const b = { lat: 40.71, lon: -73.95 };
    expect(aheadM(a, b, { lat: 40.711, lon: -73.95 })).toBeCloseTo(110.5, 0);
    expect(aheadM(a, b, { lat: 40.709, lon: -73.95 })).toBeCloseTo(-110.5, 0);
    expect(aheadM(a, a, b)).toBeNull();
  });

  it("says front when the next line's platform is ahead, back when it's behind", () => {
    const ahead = step({ kind: "ride", route: "A", stops: [stop("C", 40.7112, -73.95), stop("D", 40.72, -73.95)] });
    expect(boardingTip(option([northbound, step({ kind: "walk", minutes: 2 }), ahead]), 0)).toEqual({
      spot: "front",
      route: "A",
    });
    const behind = step({ kind: "ride", route: "A", stops: [stop("C", 40.7088, -73.95), stop("D", 40.72, -73.95)] });
    expect(boardingTip(option([northbound, behind]), 0)).toEqual({ spot: "back", route: "A" });
  });

  it("uses the exit nearest your destination at the end of the trip", () => {
    const out = step({ kind: "walk", minutes: 4, entrance: { lat: 40.7093, lon: -73.95, kind: "stairs", side: null } });
    expect(boardingTip(option([northbound, out]), 0)).toEqual({ spot: "back", route: null });
  });

  it("says nothing near the middle, far away, or for buses", () => {
    const middle = step({ kind: "ride", route: "A", stops: [stop("C", 40.7101, -73.9502), stop("D", 40.72, -73.95)] });
    expect(boardingTip(option([northbound, middle]), 0)).toBeNull();
    const far = step({ kind: "ride", route: "A", stops: [stop("C", 40.72, -73.95), stop("D", 40.73, -73.95)] });
    expect(boardingTip(option([northbound, far]), 0)).toBeNull();
    const bus = step({ ...northbound, mode: "bus" });
    expect(boardingTip(option([bus, middle]), 0)).toBeNull();
    expect(boardingTip(option([northbound]), 0)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import type { LiveTrain, PlanOption, PlanStep } from "../../src/api";
import { dueLabel, minutesNow } from "../../src/views/departures";
import { trainFeatures } from "../../src/views/routemap";

describe("departure board countdown", () => {
  it("counts down from when the board was fetched, never below zero", () => {
    const fetched = 1_000_000;
    expect(minutesNow(5, fetched, fetched + 30_000)).toBe(5);
    expect(minutesNow(5, fetched, fetched + 61_000)).toBe(4);
    expect(minutesNow(1, fetched, fetched + 5 * 60_000)).toBe(0);
    expect(dueLabel(0)).toBe("Now");
    expect(dueLabel(3)).toBe("3");
  });
});

describe("live trains on the map", () => {
  const ride = (route: string, direction: "N" | "S") =>
    ({ kind: "ride", route, direction, color: "#0039A6", stops: [] }) as unknown as PlanStep;
  const option = { steps: [ride("A", "N")] } as unknown as PlanOption;
  const train = (route: string, direction: "N" | "S"): LiveTrain => ({
    trip_id: `${route}${direction}`,
    route,
    direction,
    lat: 40.7,
    lon: -74,
    next_stop: "A27",
    eta_s: 30,
    at_station: false,
  });

  it("keeps the trip's lines and marks the ones going its way", () => {
    const fc = trainFeatures([train("A", "N"), train("A", "S"), train("L", "N")], option);
    expect(fc.features.map((f) => [f.properties.route, f.properties.mine])).toEqual([
      ["A", 1],
      ["A", 0],
    ]);
    expect(fc.features[0]?.properties.color).toBe("#0039A6");
    expect(fc.features[0]?.geometry.coordinates).toEqual([-74, 40.7]);
  });
});

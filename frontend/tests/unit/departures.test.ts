import { describe, expect, it } from "vitest";
import type { BusStop, LiveTrain, PlanOption, PlanStep } from "../../src/api";
import { busBoards, dueLabel, minutesNow } from "../../src/views/departures";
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

describe("bus boards", () => {
  const stop = (boards: BusStop["boards"]): BusStop => ({
    code: "BS1",
    name: "Broadway/W 42 St",
    lat: 40.75,
    lon: -73.98,
    direction: "SW",
    walk_minutes: 2,
    boards,
  });
  const open = () => undefined;
  const board = (extra: Partial<BusStop["boards"][number]>): BusStop["boards"][number] => ({
    route: "M7",
    destination: "W Village",
    color: null,
    text_color: null,
    minutes: [],
    live: false,
    every_minutes: 8,
    agency: "MTA",
    ...extra,
  });

  it("shows nothing when there are no stops", () => {
    expect(busBoards([], Date.now(), open)).toBeNull();
  });

  it("without live times, says how often the bus comes", () => {
    const text = busBoards([stop([board({})])], Date.now(), open)?.textContent ?? "";
    expect(text).toContain("heading southwest");
    expect(text).toContain("W Village");
    expect(text).toContain("every 8 min");
    expect(text).toContain("~8 min");
  });

  it("labels live MTA times and NICE's timetable", () => {
    const now = Date.now();
    const live = busBoards([stop([board({ minutes: [3, 12], live: true })])], now, open)?.textContent ?? "";
    expect(live).toContain("Live");
    expect(live).toContain("3");
    const nice =
      busBoards([stop([board({ route: "n6", minutes: [20], agency: "NICE" })])], now, open)?.textContent ?? "";
    expect(nice).toContain("NICE · Timetable");
  });
});

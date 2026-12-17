import { isBus } from "../../src/bullets";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { AlertOut, LineStatus } from "../../src/api";
import { type Subway, mergeData } from "../../src/offline/planner";
import { groupTrouble, linesNear, nearbyLines } from "../../src/views/status";

const read = (name: string) =>
  JSON.parse(readFileSync(resolve(__dirname, `../../../backend/app/data/${name}`), "utf8")) as Subway;
const net = mergeData(read("subway.json"), read("lirr.json"));

const alert = (id: string): AlertOut => ({
  id,
  type: "Suspended",
  severity: 3,
  header: "No trains",
  description: "",
  routes: [],
  active_now: true,
  periods: [],
});
const line = (route: string, severity: number, ids: string[]): LineStatus => ({
  route,
  status: severity === 3 ? "Suspended" : "Delays",
  severity,
  alerts: ids.map(alert),
});

describe("status rows", () => {
  it("puts lines hit by the same alert in one row", () => {
    const rows = groupTrouble([line("E", 3, ["q"]), line("F", 3, ["q", "x"]), line("A", 2, ["a"])]);
    expect(rows.map((g) => g.map((l) => l.route))).toEqual([["E", "F"], ["A"]]);
  });

  it("keeps lines apart when their state differs, even with the same alert", () => {
    const rows = groupTrouble([line("N", 3, ["n"]), line("Q", 2, ["n"])]);
    expect(rows).toHaveLength(2);
  });
});

describe("lines near you", () => {
  it("takes subway lines from nearby stations and MTA buses from nearby stops", () => {
    const board = (route: string, mode: "subway" | "lirr") => ({
      route,
      direction: "N" as const,
      toward: null,
      mode,
      color: null,
      text_color: null,
      minutes: [3],
      live: true,
    });
    const bus = (route: string, agency: string) => ({
      route,
      destination: "",
      color: null,
      text_color: null,
      minutes: [],
      live: false,
      every_minutes: null,
      agency,
    });
    const near = nearbyLines({
      generated_at: 0,
      stations: [
        { id: "LI", name: "Nostrand Avenue", lat: 0, lon: 0, walk_minutes: 4, boards: [board("LI1", "lirr")] },
        {
          id: "A",
          name: "Nostrand Av",
          lat: 0,
          lon: 0,
          walk_minutes: 6,
          boards: [board("A", "subway"), board("C", "subway")],
        },
      ],
      bus_stops: [
        {
          code: "1",
          name: "",
          lat: 0,
          lon: 0,
          direction: null,
          walk_minutes: 2,
          boards: [bus("B44-SBS", "MTA"), bus("n6", "NICE")],
        },
        { code: "2", name: "", lat: 0, lon: 0, direction: null, walk_minutes: 3, boards: [bus("B44-SBS", "MTA")] },
      ],
    });
    expect([...near.subway]).toEqual(["A", "C"]);
    expect(near.buses).toEqual(["B44-SBS"]); // once, and no NICE (not in the MTA alert feed)
    expect(near.place).toBe("Nostrand Av"); // the subway station, not the LIRR one
  });
});

describe("lines near a point (from the station list)", () => {
  it("in the city: the lines at the stations a short walk away", () => {
    const near = linesNear(net, 40.718, -73.958); // by Bedford Av
    expect(near?.subway.has("L")).toBe(true);
    expect(near?.subway.has("J")).toBe(false);
    expect(near?.lirr).toEqual([]);
  });

  it("out on Long Island: the LIRR branches, no subway lines", () => {
    const near = linesNear(net, 40.7684, -73.5251); // Hicksville, a few blocks from the station
    expect(near?.place).toBe("Hicksville");
    expect([...(near?.subway ?? [])]).toEqual([]);
    expect(near?.lirr.sort()).toEqual(["LI10", "LI4", "LI5"].sort());
  });

  it("far from everything: still the closest station", () => {
    const near = linesNear(net, 41.1, -73.0); // out in Long Island Sound
    expect(near?.place).toBeTruthy();
    expect(near!.subway.size + near!.lirr.length).toBeGreaterThan(0);
  });
});

describe("bus names", () => {
  it("knows the Bronx express buses are buses", () => {
    expect(isBus("BxM2")).toBe(true);
    expect(isBus("Bx12")).toBe(true);
    expect(isBus("B")).toBe(false); // the B train
  });
});

import { describe, expect, it } from "vitest";
import type { AlertOut, LineStatus } from "../../src/api";
import { groupTrouble, nearbyLines } from "../../src/views/status";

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

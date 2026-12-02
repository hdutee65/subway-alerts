import { describe, expect, it } from "vitest";
import type { AlertOut, LineStatus } from "../../src/api";
import { groupTrouble } from "../../src/views/status";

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

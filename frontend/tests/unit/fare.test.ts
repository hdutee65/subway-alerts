import { describe, expect, it } from "vitest";
import type { PlanOption, PlanStep } from "../../src/api";
import { fareLabel, tripFare } from "../../src/fare";

const ride = (route: string, extra: Partial<PlanStep> = {}): PlanStep =>
  ({ kind: "ride", minutes: 10, route, mode: "subway", stops: [], ...extra }) as unknown as PlanStep;
const walk = { kind: "walk", minutes: 5, stops: [] } as unknown as PlanStep;
const trip = (...steps: PlanStep[]): PlanOption =>
  ({ total_minutes: 30, arrive_at: 0, transfers: 0, worst_severity: 0, steps }) as PlanOption;
const bus = (route: string, agency = "MTA") => ride(route, { mode: "bus", agency });

describe("tripFare", () => {
  it("charges one fare for the subway, however many trains", () => {
    expect(fareLabel(tripFare(trip(walk, ride("A"), walk, ride("L"))))).toBe("$3.00");
  });
  it("gives one free transfer between the subway and a local bus", () => {
    expect(fareLabel(tripFare(trip(bus("B44"), ride("2"))))).toBe("$3.00");
  });
  it("charges again after the free transfer is used", () => {
    expect(tripFare(trip(bus("B44"), bus("B41"), bus("B6"))).dollars).toBe(6);
  });
  it("prices express buses on their own", () => {
    expect(tripFare(trip(bus("QM2"))).dollars).toBe(7.25);
  });
  it("names the LIRR and NICE fares instead of guessing them", () => {
    const t = trip(bus("n20H", "NICE"), ride("Hempstead", { mode: "lirr" }), ride("E"));
    expect(fareLabel(tripFare(t))).toBe("$3.00 + NICE fare + LIRR ticket");
  });
  it("is empty for a walk", () => {
    expect(fareLabel(tripFare(trip(walk)))).toBe("");
  });
});

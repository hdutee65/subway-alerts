import { beforeEach, describe, expect, it } from "vitest";
import type { PlanOption, PlanStep } from "../../src/api";
import { applyPrefs, customized, stepFree } from "../../src/views/tripprefs";

const ride = (mode: "subway" | "lirr" | "bus", accessible?: boolean[]): PlanStep =>
  ({ kind: "ride", mode, accessible, minutes: 10, stops: [], next_trains: [], alerts: [] }) as unknown as PlanStep;
const option = (minutes: number, ...steps: PlanStep[]): PlanOption => ({
  total_minutes: minutes,
  arrive_at: 0,
  transfers: steps.length - 1,
  worst_severity: 0,
  steps,
});

const subway = option(30, ride("subway", [false, true]));
const bus = option(35, ride("bus"));
const easy = option(40, ride("subway", [true, true]));
const prefs = (over: Partial<{ stepFree: boolean; subway: boolean; lirr: boolean; bus: boolean }> = {}) => ({
  stepFree: over.stepFree ?? false,
  modes: { subway: over.subway ?? true, lirr: over.lirr ?? true, bus: over.bus ?? true },
});

describe("trip preferences", () => {
  beforeEach(() => localStorage.clear());

  it("keeps every option, in order, by default", () => {
    expect(applyPrefs([subway, bus, easy], prefs())).toEqual({ options: [subway, bus, easy], hidden: 0 });
    expect(customized(prefs())).toBe(false);
  });

  it("leaves out trips that use a kind of transit you turned off", () => {
    expect(applyPrefs([subway, bus, easy], prefs({ bus: false }))).toEqual({ options: [subway, easy], hidden: 1 });
  });

  it("shows everything rather than nothing when every trip is left out", () => {
    expect(applyPrefs([bus], prefs({ bus: false }))).toEqual({ options: [bus], hidden: 0 });
  });

  it("puts step-free trips first only when both ends are step-free", () => {
    expect(stepFree(easy)).toBe(true);
    expect(stepFree(subway)).toBe(false);
    expect(stepFree(bus)).toBe(false); // no data is not the same as step-free
    expect(applyPrefs([subway, bus, easy], prefs({ stepFree: true })).options[0]).toBe(easy);
  });
});

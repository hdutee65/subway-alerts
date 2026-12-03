import { describe, expect, it } from "vitest";
import type { PlanOption, PlanResponse, PlanStep } from "../../src/api";
import { dayAndTime, optionTags, planArriveBy, sortOptions } from "../../src/views/plan";

const walk = (minutes: number): PlanStep =>
  ({
    kind: "walk",
    minutes,
    stops: [],
    wait_minutes: 0,
    live: false,
    next_trains: [],
    alerts: [],
  }) as unknown as PlanStep;
const ride = (route: string): PlanStep =>
  ({
    kind: "ride",
    route,
    minutes: 10,
    stops: [],
    wait_minutes: 2,
    live: false,
    next_trains: [],
    alerts: [],
  }) as unknown as PlanStep;
const option = (total: number, transfers: number, walking: number, arrive = 0): PlanOption => ({
  total_minutes: total,
  arrive_at: arrive,
  transfers,
  worst_severity: 0,
  steps: [walk(walking), ...Array.from({ length: transfers + 1 }, (_, i) => ride(String(i + 1)))],
});

describe("route choice tags", () => {
  it("names what each alternative beats the fastest at", () => {
    expect(optionTags([option(30, 2, 8), option(34, 0, 9), option(36, 2, 2)])).toEqual([
      "Fastest",
      "No transfers",
      "Less walking",
    ]);
  });

  it("gives no tag to an option that is only slower", () => {
    expect(optionTags([option(30, 1, 5), option(33, 1, 6)])).toEqual(["Fastest", ""]);
  });
});

describe("sorting the ways to go", () => {
  const cards = [option(30, 2, 8), option(34, 0, 9), option(36, 2, 2), option(40, 0, 4)].map((o) => ({ option: o }));
  const totals = (key: Parameters<typeof sortOptions>[1]) => sortOptions(cards, key).map((c) => c.option.total_minutes);

  it("by time, changes or walking; ties go to the faster trip", () => {
    expect(totals("fastest")).toEqual([30, 34, 36, 40]);
    expect(totals("changes")).toEqual([34, 40, 30, 36]);
    expect(totals("walking")).toEqual([36, 40, 30, 34]);
  });
});

describe("arrive by", () => {
  // A fake planner where every trip takes 40 minutes from whenever you leave.
  const fake = (calls: (number | undefined)[]) => async (_o: unknown, _t: unknown, at?: number) => {
    calls.push(at);
    const start = at ?? Math.floor(Date.now() / 1000);
    return {
      from_name: "A",
      to_name: "B",
      generated_at: start,
      options: [option(40, 0, 3, start + 40 * 60)],
    } as PlanResponse;
  };

  it("finds a departure that lands just before the deadline", async () => {
    const target = Math.floor(Date.now() / 1000) + 3 * 3600;
    const calls: (number | undefined)[] = [];
    const plan = await planArriveBy("A", "B", target, fake(calls));
    expect(plan.late).toBeUndefined();
    expect(plan.arrive_by).toBe(target);
    const arrive = plan.options[0]?.arrive_at ?? 0;
    expect(arrive).toBeLessThanOrEqual(target);
    expect(target - arrive).toBeLessThan(6 * 60);
    expect(calls.length).toBeLessThanOrEqual(4);
  });

  it("says so when even leaving now is too late", async () => {
    const target = Math.floor(Date.now() / 1000) + 10 * 60;
    const plan = await planArriveBy("A", "B", target, fake([]));
    expect(plan.late).toBe(true);
  });
});

describe("elevator return times", () => {
  it("adds the weekday when it isn't today", () => {
    const now = new Date(2026, 10, 30, 17, 0).getTime() / 1000; // Mon Nov 30, 5 PM
    expect(dayAndTime(now + 3600, now)).not.toMatch(/^[A-Z][a-z]{2} /);
    expect(dayAndTime(new Date(2026, 11, 1, 17, 0).getTime() / 1000, now)).toMatch(/^Tue /);
  });
});

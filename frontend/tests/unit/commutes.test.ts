import { describe, expect, it } from "vitest";
import { nextWatch } from "../../src/views/commutes";

// Tuesday 1 Dec 2026, in New York time (UTC-5).
const at = (hhmm: string) => new Date(`2026-12-01T${hhmm}:00-05:00`);
const weekdays = { days: [0, 1, 2, 3, 4], start: "08:00", end: "09:00", lead_minutes: 15 };

describe("when we next watch a commute", () => {
  it("is now from the lead time before the start until the end", () => {
    expect(nextWatch(weekdays, at("07:45"))).toBe("now");
    expect(nextWatch(weekdays, at("08:59"))).toBe("now");
  });

  it("is later today, tomorrow, or the next day it runs", () => {
    expect(nextWatch(weekdays, at("06:00"))).toBe("today 7:45 AM");
    expect(nextWatch(weekdays, at("09:30"))).toBe("tomorrow 7:45 AM");
    expect(nextWatch({ ...weekdays, days: [5] }, at("09:30"))).toBe("Sat 7:45 AM");
  });

  it("is nothing without days", () => {
    expect(nextWatch({ ...weekdays, days: [] }, at("08:00"))).toBeNull();
  });
});

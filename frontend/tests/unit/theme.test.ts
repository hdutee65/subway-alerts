import { afterEach, describe, expect, it } from "vitest";
import { getTheme, isDark, setTheme } from "../../src/theme";
import { serviceSummary } from "../../src/views/plan";

afterEach(() => setTheme("system"));

describe("theme", () => {
  it("starts on automatic and remembers a choice", () => {
    expect(getTheme()).toBe("system");
    setTheme("dark");
    expect(getTheme()).toBe("dark");
    expect(isDark()).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
    setTheme("light");
    expect(isDark()).toBe(false);
    setTheme("system");
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });
});

describe("serviceSummary", () => {
  const line = (route: string, severity: number) => ({ route, status: "", severity, alerts: [] });
  it("lists suspended first, then delays, and counts planned work", () => {
    const { bad, planned } = serviceSummary([line("A", 2), line("B", 0), line("C", 3), line("D", 1)]);
    expect(bad.map((l) => l.route)).toEqual(["C", "A"]);
    expect(planned).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import {
  agoLabel,
  base64UrlToBytes,
  describeDays,
  formatTime,
  formatWindow,
  severityClass,
  splitBullets,
} from "../../src/format";

describe("describeDays", () => {
  it("names common patterns", () => {
    expect(describeDays([4, 3, 2, 1, 0])).toBe("Weekdays");
    expect(describeDays([5, 6])).toBe("Weekends");
    expect(describeDays([0, 1, 2, 3, 4, 5, 6])).toBe("Every day");
  });
  it("lists other days in order", () => {
    expect(describeDays([2, 0, 0])).toBe("Mon, Wed");
  });
});

describe("times", () => {
  it("formats 12-hour times", () => {
    expect(formatTime("07:30")).toBe("7:30 AM");
    expect(formatTime("00:05")).toBe("12:05 AM");
    expect(formatTime("12:00")).toBe("12:00 PM");
    expect(formatTime("18:45")).toBe("6:45 PM");
    expect(formatWindow("07:30", "08:30")).toBe("7:30 AM – 8:30 AM");
  });
  it("describes feed age", () => {
    const now = 1_800_000_000_000;
    expect(agoLabel(now / 1000 - 20, now)).toBe("just now");
    expect(agoLabel(now / 1000 - 180, now)).toBe("3 min ago");
    expect(agoLabel(now / 1000 - 7200, now)).toBe("2 h ago");
  });
});

describe("splitBullets", () => {
  it("turns [F] markers into route parts", () => {
    expect(splitBullets("Uptown [F] trains are delayed")).toEqual(["Uptown ", { route: "F" }, " trains are delayed"]);
  });
  it("handles adjacent bullets and the SIR", () => {
    expect(splitBullets("[A][D] slow, [SIR] ok")).toEqual([{ route: "A" }, { route: "D" }, " slow, ", { route: "SI" }, " ok"]);
  });
  it("leaves plain text alone", () => {
    expect(splitBullets("no bullets [here]")).toEqual(["no bullets [here]"]);
  });
});

describe("misc", () => {
  it("clamps severity", () => {
    expect(severityClass(0)).toBe("good");
    expect(severityClass(3)).toBe("suspended");
    expect(severityClass(9)).toBe("suspended");
  });
  it("decodes base64url VAPID keys", () => {
    expect([...base64UrlToBytes("AQID_w")]).toEqual([1, 2, 3, 255]);
  });
});

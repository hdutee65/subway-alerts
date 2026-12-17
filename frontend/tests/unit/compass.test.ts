import { describe, expect, it } from "vitest";
import { compassPoint, distanceLabel, paceLabel, turnHint } from "../../src/views/compass";
import { untilLabel } from "../../src/views/plan";

describe("walking guide text", () => {
  it("names compass points", () => {
    expect(compassPoint(0)).toBe("north");
    expect(compassPoint(44)).toBe("northeast");
    expect(compassPoint(181)).toBe("south");
    expect(compassPoint(-90)).toBe("west");
    expect(compassPoint(350)).toBe("north");
  });

  it("says which way to turn", () => {
    expect(turnHint(90, 100)).toBe("Straight ahead");
    expect(turnHint(0, 45)).toBe("Bear right");
    expect(turnHint(0, 270)).toBe("Turn left");
    expect(turnHint(350, 80)).toBe("Turn right"); // wraps past north
    expect(turnHint(0, 180)).toBe("Turn around");
  });

  it("rounds distances", () => {
    expect(distanceLabel(3)).toBe("50 ft");
    expect(distanceLabel(234)).toBe("750 ft");
    expect(distanceLabel(1530)).toBe("1.0 mi");
  });

  it("says whether you'll make the train", () => {
    expect(paceLabel(300)).toEqual({ text: "5 min to spare", tone: "good" });
    expect(paceLabel(60).tone).toBe("tight");
    expect(paceLabel(-60).tone).toBe("late");
  });

  it("counts down to a stop", () => {
    expect(untilLabel(1000 + 4 * 60, 1000)).toBe("in 4 min");
    expect(untilLabel(1010, 1000)).toBe("now");
    expect(untilLabel(900, 1000)).toBe("");
  });
});

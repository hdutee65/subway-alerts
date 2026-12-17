import { describe, expect, it } from "vitest";
import { firstPick, leaveFor } from "../../src/views/linesheet";

const T = 1_800_000_000;
const inMin = (m: number) => T + m * 60;

describe("when to leave for a train or bus", () => {
  it("takes the walk off the time it comes", () => {
    expect(leaveFor(inMin(22), 12, T)).toEqual({ leave: inMin(10), state: "later" });
    expect(leaveFor(inMin(12), 12, T).state).toBe("now");
    expect(leaveFor(inMin(4), 12, T).state).toBe("missed");
  });

  it("starts on what you tapped, else the first you can walk to", () => {
    const ats = [inMin(4), inMin(22), inMin(51)];
    expect(firstPick(ats, 12, T)).toBe(inMin(22));
    expect(firstPick(ats, 12, T, inMin(51) + 60)).toBe(inMin(51)); // a live time that moved a minute
    expect(firstPick([inMin(4)], 12, T)).toBe(inMin(4)); // nothing reachable: still say when it comes
    expect(firstPick([], 12, T)).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { entranceFeatures, entranceLabel, isStepFree } from "../../src/entrances";

describe("entranceLabel", () => {
  it("leaves plain stairs unlabeled", () => {
    expect(entranceLabel("stairs", true, true)).toBe("");
  });
  it("names elevators, escalators and ramps", () => {
    expect(entranceLabel("elevator", true, true)).toBe("Elevator");
    expect(entranceLabel("escalator", true, true)).toBe("Escalator");
    expect(entranceLabel("ramp", true, true)).toBe("Ramp");
  });
  it("says when you can only go one way", () => {
    expect(entranceLabel("stairs", false, true)).toBe("Exit only");
    expect(entranceLabel("elevator", false, true)).toBe("Elevator · exit only");
    expect(entranceLabel("stairs", true, false)).toBe("Way in only");
  });
});

describe("entranceFeatures", () => {
  it("turns rows into points with lon first", () => {
    const geo = entranceFeatures({
      entrances: { "101": [[40.88, -73.89, "elevator", 1, 1], [40.89, -73.9, "stairs", 0, 1]] },
    });
    expect(geo.features).toHaveLength(2);
    expect(geo.features[0]?.geometry.coordinates).toEqual([-73.89, 40.88]);
    expect(geo.features[0]?.properties.stepFree).toBe(1);
    expect(geo.features[1]?.properties).toMatchObject({ stepFree: 0, label: "Exit only" });
  });
  it("counts elevators and ramps as step-free", () => {
    expect(isStepFree("elevator")).toBe(true);
    expect(isStepFree("ramp")).toBe(true);
    expect(isStepFree("escalator")).toBe(false);
  });
});

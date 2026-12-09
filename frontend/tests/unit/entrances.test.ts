import { describe, expect, it } from "vitest";
import { entranceFeatures, entranceLabel } from "../../src/entrances";

describe("entrances", () => {
  it("names only the entrances that aren't plain stairs", () => {
    expect(entranceLabel("stairs", true, true)).toBe("");
    expect(entranceLabel("elevator", true, true)).toBe("Elevator");
    expect(entranceLabel("stairs", false, true)).toBe("Exit only");
    expect(entranceLabel("escalator", true, false)).toBe("Escalator · way in only");
  });

  it("turns the MTA file into map points, elevators and ramps marked step-free", () => {
    const geo = entranceFeatures({
      entrances: {
        "631": [
          [40.752, -73.977, "elevator", 1, 1],
          [40.753, -73.978, "stairs", 0, 1],
        ],
      },
    }) as { features: { properties: { stepFree: number; label: string }; geometry: { coordinates: number[] } }[] };
    expect(geo.features).toHaveLength(2);
    expect(geo.features[0]?.geometry.coordinates).toEqual([-73.977, 40.752]);
    expect(geo.features[0]?.properties).toMatchObject({ stepFree: 1, label: "Elevator" });
    expect(geo.features[1]?.properties).toMatchObject({ stepFree: 0, label: "Exit only" });
  });
});

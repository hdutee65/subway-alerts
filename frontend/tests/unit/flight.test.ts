import { describe, expect, it } from "vitest";
import {
  CLEARANCE_M,
  FLY_PITCH,
  ROOF_MAX_M,
  cameraHeight,
  flightPlan,
  flightRoof,
  safeZoom,
  stopShares,
} from "../../src/views/flight";
import { routeGap, tilesAround } from "../../src/views/citymesh";
import { type RouteGeometry, smoothLines } from "../../src/views/routemap";

const line = (kind: string, coordinates: [number, number][]) => ({
  type: "Feature" as const,
  properties: { kind },
  geometry: { type: "LineString" as const, coordinates },
});
const trip = {
  type: "FeatureCollection",
  features: [
    line("walk", [
      [-73.98, 40.75],
      [-73.98, 40.752],
    ]),
    line("ride", [
      [-73.98, 40.752],
      [-73.98, 40.77],
      [-73.97, 40.79],
    ]),
  ],
} as RouteGeometry["lines"];

describe("the fly-through never goes through a building", () => {
  it("keeps the camera above every roof, on any phone", () => {
    for (const height of [480, 667, 844, 932, 1366])
      for (const want of [16, 17, 18]) {
        const zoom = safeZoom(want, FLY_PITCH, 40.75, height);
        expect(cameraHeight(zoom, FLY_PITCH, 40.75, height)).toBeGreaterThanOrEqual(ROOF_MAX_M + CLEARANCE_M - 0.01);
        expect(zoom).toBeLessThanOrEqual(want);
      }
  });

  it("leaves the ground bare under the track and keeps towers under the limit", () => {
    expect(flightRoof(381, 0)).toBe(0);
    expect(flightRoof(381, 60)).toBeLessThan(15); // in the way: kept below the line of sight
    expect(flightRoof(381, 900)).toBeLessThan(ROOF_MAX_M);
    expect(flightRoof(381, 900)).toBeGreaterThan(flightRoof(150, 900)); // taller stays taller
    expect(flightRoof(12, 900)).toBe(12);
  });

  it("measures from the route to the building's outline", () => {
    const block = [
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 20 },
      { x: 0, y: 20 },
    ];
    expect(routeGap([{ x: 10, y: 10 }], block)).toBe(0); // straight through it
    expect(routeGap([{ x: 50, y: 10 }], block)).toBe(30);
    expect(
      routeGap(
        [
          { x: 500, y: 10 },
          { x: 10, y: 25 },
        ],
        block,
      ),
    ).toBe(5);
  });

  it("loads the nearest tiles first", () => {
    const tiles = tilesAround([-73.98, 40.75], 2600);
    expect(tiles[0]).toEqual({ x: 4825, y: 6157 });
    expect(tiles.length).toBeGreaterThan(6);
  });
});

describe("the fly-through's timing", () => {
  it("gives a short walk time to be seen and stops at each change", () => {
    const plan = flightPlan(trip);
    const [walk, ride] = plan.legs;
    expect(walk && walk.end - walk.start).toBeGreaterThan(2200);
    expect(ride?.end).toBe(plan.duration);
    expect(plan.at(0)).toBe(0);
    expect(plan.at(plan.duration)).toBeCloseTo(1);
    // Slow near the platform, quick in between.
    const t = ride?.start ?? 0;
    expect(plan.at(t + 100) - plan.at(t)).toBeLessThan(plan.at(t + 4000) - plan.at(t + 3900));
  });

  it("puts each stop where the drawn line passes it", () => {
    const smooth = smoothLines(trip);
    const stops = stopShares(smooth, [["A", "B", "C"]]);
    expect(stops.map((s) => s.name)).toEqual(["A", "B", "C"]);
    expect(stops[1]?.point[1]).toBeCloseTo(40.77);
    expect(stops[2]?.at).toBeCloseTo(1);
  });
});

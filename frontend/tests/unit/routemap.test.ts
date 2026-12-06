import { describe, expect, it } from "vitest";
import type { PlanOption, PlanStep } from "../../src/api";
import { routeGeometry, streetWalks, tail } from "../../src/views/routemap";

const stop = (id: string, lat: number, lon: number) => ({ id, name: id, lat, lon, offset_s: 0 });
const step = (s: Partial<PlanStep>): PlanStep =>
  ({ minutes: 5, stops: [], wait_minutes: 0, live: false, next_trains: [], alerts: [], ...s }) as unknown as PlanStep;

// Walk from a typed place to Bedford Av, L to Union Sq, 4 to Grand Central, walk to a place.
const option: PlanOption = {
  total_minutes: 30,
  arrive_at: 0,
  transfers: 1,
  worst_severity: 0,
  steps: [
    step({ kind: "walk", minutes: 4 }),
    step({
      kind: "ride",
      route: "L",
      color: "#A7A9AC",
      stops: [stop("L08", 40.717, -73.957), stop("L06", 40.719, -73.98), stop("L03", 40.735, -73.99)],
    }),
    step({ kind: "walk", minutes: 2 }),
    step({
      kind: "ride",
      route: "4",
      color: "#00933C",
      stops: [stop("635", 40.735, -73.991), stop("631", 40.752, -73.977)],
    }),
    step({ kind: "walk", minutes: 3 }),
  ],
};

describe("trip map geometry", () => {
  const geo = routeGeometry(
    option,
    { lat: 40.715, lon: -73.955, name: "Home" },
    { lat: 40.754, lon: -73.98, name: "Office" },
  );
  const lines = geo.lines.features;

  it("draws each train through its stops, in its color, with walks between", () => {
    expect(lines.map((f) => f.properties.kind)).toEqual(["walk", "ride", "walk", "ride", "walk"]);
    expect(lines[1]?.properties.color).toBe("#A7A9AC");
    expect(lines[1]?.geometry.coordinates).toHaveLength(3);
    expect(lines[2]?.geometry.coordinates).toEqual([
      [-73.99, 40.735],
      [-73.991, 40.735],
    ]);
  });

  it("marks where you get on and off, and both ends", () => {
    const roles = geo.stops.features.map((f) => f.properties.role);
    expect(roles.filter((r) => r === "board")).toHaveLength(2);
    expect(roles).toContain("start");
    expect(roles).toContain("end");
  });

  it("names a station you change trains at once", () => {
    const same = structuredClone(option);
    for (const st of same.steps)
      for (const s of st.stops) if (s.id === "L03" || s.id === "635") s.name = "14 St-Union Sq";
    const names = routeGeometry(same, "L08", "631").stops.features.map((f) => f.properties.name);
    expect(names.filter((n) => n === "14 St-Union Sq")).toHaveLength(1);
  });

  it("fits every point in the bounds", () => {
    expect(geo.bounds).toEqual([
      [-73.991, 40.715],
      [-73.955, 40.754],
    ]);
  });

  it("starts at the first station when the trip starts at one", () => {
    const fromStation = routeGeometry(option, "L08", "631");
    expect(fromStation.lines.features.map((f) => f.properties.kind)).toEqual(["ride", "walk", "ride"]);
  });
});

describe("entrances on the trip map", () => {
  it("walks to the entrance and starts the last walk from the exit", () => {
    const withDoors: PlanOption = {
      ...option,
      steps: option.steps.map((s, i) =>
        i === 0
          ? { ...s, to_id: "L08", entrance: { lat: 40.7178, lon: -73.9575, kind: "stairs", side: "north" } }
          : i === option.steps.length - 1
            ? { ...s, to_id: null, entrance: { lat: 40.7525, lon: -73.9772, kind: "stairs", side: "west" } }
            : s,
      ),
    };
    const geo = routeGeometry(
      withDoors,
      { lat: 40.715, lon: -73.955, name: "Home" },
      { lat: 40.754, lon: -73.98, name: "Office" },
    );
    const walks = geo.lines.features.filter((f) => f.properties.kind === "walk");
    expect(walks[0]?.geometry.coordinates).toEqual([
      [-73.955, 40.715],
      [-73.9575, 40.7178],
    ]);
    expect(walks[walks.length - 1]?.geometry.coordinates).toEqual([
      [-73.9772, 40.7525],
      [-73.98, 40.754],
    ]);
    expect(geo.stops.features.filter((f) => f.properties.role === "entrance")).toHaveLength(2);
  });
});

describe("tracing the route in", () => {
  it("cuts the lines at a share of their total length, in trip order", async () => {
    const { traced } = await import("../../src/views/routemap");
    const line = (coords: [number, number][]) => ({
      type: "Feature" as const,
      properties: { kind: "ride" },
      geometry: { type: "LineString" as const, coordinates: coords },
    });
    const lines = {
      type: "FeatureCollection" as const,
      features: [
        line([
          [0, 0],
          [1, 0],
        ]),
        line([
          [1, 0],
          [2, 0],
        ]),
      ],
    };
    expect(traced(lines, 0).features).toHaveLength(0);
    const half = traced(lines, 0.25).features;
    expect(half).toHaveLength(1);
    expect(half[0]?.geometry.coordinates).toEqual([
      [0, 0],
      [0.5, 0],
    ]);
    expect(traced(lines, 1)).toEqual(lines);
  });
});

describe("flying along the trip", () => {
  it("knows where you are, on which line, heading which way", async () => {
    const { pathSampler, turnToward } = await import("../../src/views/routemap");
    const sample = pathSampler({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { kind: "ride", color: "#ff0000" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [0, 1],
            ],
          },
        },
        {
          type: "Feature",
          properties: { kind: "ride", color: "#00ff00" },
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 1],
              [1, 1],
            ],
          },
        },
      ],
    });
    const start = sample(0);
    expect(start.color).toBe("#ff0000");
    expect(Math.round(start.heading)).toBe(0); // north
    const later = sample(0.9);
    expect(later.color).toBe("#00ff00");
    expect(Math.round(later.heading)).toBe(90); // east
    expect(sample(1).at).toEqual([1, 1]);
    expect(turnToward(350, 10, 0.5)).toBeCloseTo(0); // the short way round
  });
});

describe("smooth lines for the map and the fly-through", () => {
  it("curves through every stop of a ride and leaves walks straight", async () => {
    const { smoothLines } = await import("../../src/views/routemap");
    const geo = routeGeometry(option, { lat: 40.72, lon: -73.96 }, "631");
    const smooth = smoothLines(geo.lines, 4);
    for (const [i, x] of geo.lines.features.entries()) {
      const before = x.geometry.coordinates as [number, number][];
      const after = smooth.features[i]!.geometry.coordinates as [number, number][];
      if (x.properties.kind === "ride" && before.length > 2) {
        expect(after.length).toBe((before.length - 1) * 4 + 1);
        // Every 4th point is a stop, exactly where it was.
        before.forEach((p, k) => {
          expect(after[k * 4]![0]).toBeCloseTo(p[0], 9);
          expect(after[k * 4]![1]).toBeCloseTo(p[1], 9);
        });
      } else {
        expect(after).toEqual(before);
      }
    }
  });

  it("gives compass headings between two points", async () => {
    const { headingBetween } = await import("../../src/views/routemap");
    expect(headingBetween([-73.99, 40.7], [-73.99, 40.8])).toBeCloseTo(0); // north
    expect(headingBetween([-73.99, 40.7], [-73.89, 40.7])).toBeCloseTo(90); // east
    expect(headingBetween([-73.99, 40.7], [-73.99, 40.6])).toBeCloseTo(180); // south
  });
});

describe("subway network lines", () => {
  it("draws each route stop to stop once, in its color, and leaves the LIRR out", async () => {
    const { subwayLines } = await import("../../src/views/routemap");
    const at = (lon: number) => ({ lat: 40.7, lon });
    const net = subwayLines({
      routes: { L: { color: "A7A9AC" }, LI1: { color: "#00985F", mode: "lirr" } },
      stations: { a: at(1), b: at(2), c: at(3) },
      patterns: {
        L: [
          ["a", "b", "c"],
          ["c", "b", "a"],
        ],
        LI1: [["a", "c"]],
      },
    });
    expect(net.features).toHaveLength(1); // the return trip is the same track
    expect(net.features[0]?.properties).toEqual({ route: "L", color: "#A7A9AC" });
    expect(net.features[0]?.geometry.coordinates).toEqual([
      [1, 40.7],
      [2, 40.7],
      [3, 40.7],
    ]);
  });
});

describe("live train requests", () => {
  it("splits a long list of lines so each request fits the server's limit", async () => {
    const { routeBatches } = await import("../../src/views/routemap");
    const all = "1 2 3 4 5 6 6X 7 7X A C E B D F FX M G J Z L N Q R W GS FS H SI".split(" ");
    const batches = routeBatches(all);
    expect(batches.flat()).toEqual(all);
    for (const b of batches) expect(b.join(",").length).toBeLessThanOrEqual(60);
    expect(routeBatches(["L"])).toEqual([["L"]]);
  });
});

describe("fly-through comet tail", () => {
  const lines = {
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: { kind: "walk" },
        geometry: {
          type: "LineString" as const,
          coordinates: [
            [0, 0],
            [1, 0],
          ] as [number, number][],
        },
      },
      {
        type: "Feature" as const,
        properties: { kind: "ride" },
        geometry: {
          type: "LineString" as const,
          coordinates: [
            [1, 0],
            [3, 0],
          ] as [number, number][],
        },
      },
    ],
  };
  it("runs from one share of the trip to another, across legs", () => {
    const c = tail(lines, 0.25, 0.5).geometry.coordinates as [number, number][];
    expect(c[0]?.[0]).toBeCloseTo(0.75);
    expect(c[c.length - 1]?.[0]).toBeCloseTo(1.5);
  });
  it("starts at the beginning when the share is below zero", () => {
    const c = tail(lines, -0.1, 0.1).geometry.coordinates as [number, number][];
    expect(c[0]).toEqual([0, 0]);
  });
});

describe("streetWalks", () => {
  const walk = (a: [number, number], b: [number, number]) => ({
    type: "FeatureCollection" as const,
    features: [
      {
        type: "Feature" as const,
        properties: { kind: "walk" },
        geometry: { type: "LineString" as const, coordinates: [a, b] },
      },
    ],
  });
  it("swaps a straight walk for the street path, keeping its ends", async () => {
    const lines = walk([-73.9858, 40.7482], [-73.9907, 40.7501]);
    const changed = await streetWalks(lines, async () => ({
      coordinates: [
        [-73.9858, 40.7482],
        [-73.9883, 40.7492],
        [-73.9907, 40.7501],
      ],
    }));
    expect(changed).toBe(true);
    expect(lines.features[0]?.geometry.coordinates).toHaveLength(5);
  });
  it("keeps the straight line when the router fails or the walk is tiny", async () => {
    const lines = walk([-73.9858, 40.7482], [-73.9907, 40.7501]);
    expect(await streetWalks(lines, () => Promise.reject(new Error("offline")))).toBe(false);
    const tiny = walk([-73.9858, 40.7482], [-73.9859, 40.7482]);
    let asked = false;
    await streetWalks(tiny, async () => ((asked = true), { coordinates: [] }));
    expect(asked).toBe(false);
  });
});

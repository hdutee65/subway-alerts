import { describe, expect, it } from "vitest";
import { advance, guessRides, nearestStation, speedMps, stationsPassed, type NetStations } from "../../src/riding";

// A line of stations ~1 km apart going north. "X" and "Y" share A-B-C; only X goes on to D.
const at = (i: number) => ({ lat: 40.7 + i * 0.009, lon: -74 });
const net: NetStations = {
  stations: {
    A: { name: "Alpha", ...at(0), routes: ["X", "Y"] },
    B: { name: "Bravo", ...at(1), routes: ["X", "Y"] },
    C: { name: "Charlie", ...at(2), routes: ["X", "Y"] },
    D: { name: "Delta", ...at(3), routes: ["X"] },
    E: { name: "Echo", lat: 40.7, lon: -73.98, routes: ["Y"] },
  },
  patterns: { X: [["A", "B", "C", "D"]], Y: [["E", "A", "B", "C"]] },
};

describe("speedMps", () => {
  it("is train speed for 1 km a minute, and 0 with too little track", () => {
    expect(speedMps([{ ...at(0), t: 0 }, { ...at(1), t: 60_000 }])).toBeCloseTo(16.7, 0);
    expect(speedMps([{ ...at(0), t: 0 }, { ...at(1), t: 10_000 }])).toBe(0);
  });
});

describe("stationsPassed", () => {
  it("lists each station once, in order", () => {
    const track = [0, 0, 1, 1, 2].map((i, n) => ({ ...at(i), t: n * 1000 }));
    expect(stationsPassed(net, track)).toEqual(["A", "B", "C"]);
    expect(nearestStation(net, { lat: 41, lon: -74 })).toBeNull();
  });
});

describe("guessRides", () => {
  it("asks when lines share the stations, with the direction from their order", () => {
    const g = guessRides(net, ["A", "B"]);
    expect(g.map((r) => r.route).sort()).toEqual(["X", "Y"]);
    for (const r of g) expect(r.stops[r.at]).toBe("B");
    expect(g.find((r) => r.route === "X")?.stops.at(-1)).toBe("D");
  });
  it("knows the way you're going: southbound reverses the line", () => {
    const [x] = guessRides(net, ["C", "B"]).filter((r) => r.route === "X");
    expect(x?.stops.at(-1)).toBe("A");
    expect(x?.stops[x.at + 1]).toBe("A");
  });
  it("names the one line when only one fits", () => {
    expect(guessRides(net, ["C", "D"]).map((r) => r.route)).toEqual(["X"]);
  });
  it("offers both ways on every line from a single station", () => {
    const g = guessRides(net, ["B"]);
    expect(g).toHaveLength(4);
  });
});

describe("advance", () => {
  it("moves a confirmed ride to the furthest stop reached, never back", () => {
    const [x] = guessRides(net, ["A", "B"]).filter((r) => r.route === "X");
    if (!x) throw new Error("no guess");
    expect(advance(x, ["A", "D"]).at).toBe(3);
    expect(advance({ ...x, at: 3 }, ["B"]).at).toBe(3);
  });
});

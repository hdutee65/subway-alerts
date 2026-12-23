import { afterEach, describe, expect, it } from "vitest";
import type { DeparturesResponse, PlanOption, PlanStep } from "../../src/api";
import { routeLabel, setRoutes, vehicleOf } from "../../src/bullets";
import { fareLabel, tripFare } from "../../src/fare";
import { clockTime, setClock } from "../../src/format";
import { stopShares } from "../../src/views/flight";
import { payLink, timesFor } from "../../src/views/gotimeline";
import { routeGeometry, smoothLines } from "../../src/views/routemap";

const HARLEM = "x:us-ny-MetroNorth_2";
const stop = (id: string, name: string, lat: number, lon: number) => ({ id, name, lat, lon, offset_s: 0 });
const ride: PlanStep = {
  kind: "ride",
  minutes: 38,
  route: HARLEM,
  direction: null,
  toward: "Grand Central",
  mode: "other",
  agency: "Metro-North Railroad",
  agency_url: "https://mta.info/mnr",
  stops: [
    stop("x:74", "White Plains", 41.03, -73.77),
    stop("x:56", "Harlem-125 St", 40.8, -73.94),
    stop("x:1", "Grand Central", 40.75, -73.98),
  ],
  wait_minutes: 5,
  live: false,
  next_trains: [9],
  alerts: [],
  from_name: null,
  to_name: null,
  to_id: null,
};
const option: PlanOption = { total_minutes: 46, arrive_at: 0, transfers: 0, worst_severity: 0, steps: [ride] };

afterEach(() => setClock(undefined));

describe("lines outside New York", () => {
  it("go by their name, never their id", () => {
    expect(routeLabel("x:gb_Jubilee")).toBe("Jubilee"); // before any answer named it
    setRoutes({
      [HARLEM]: { name: "Harlem", color: "#0039A6", text_color: "#fff", sort: 1, label: "Harlem", vehicle: "train" },
    });
    expect(routeLabel(HARLEM)).toBe("Harlem");
    expect(vehicleOf(HARLEM)).toBe("train");
    expect(vehicleOf("Bx12")).toBe("bus");
  });

  it("have their own fares, not the subway's", () => {
    expect(fareLabel(tripFare(option))).toBe("Metro-North Railroad fare");
    expect(payLink(ride)?.href).toBe("https://mta.info/mnr");
    expect(payLink({ ...ride, agency_url: null })).toBeNull();
  });

  it("take live times only from the train with your sign", () => {
    const board = (toward: string, minutes: number[]) => ({
      route: HARLEM,
      direction: "N" as const,
      toward,
      mode: "other" as const,
      color: null,
      text_color: null,
      minutes,
      live: true,
    });
    const data: DeparturesResponse = {
      generated_at: 1000,
      stations: [
        {
          id: "x:74",
          name: "White Plains",
          lat: 41,
          lon: -73,
          walk_minutes: 1,
          boards: [board("Southeast", [2]), board("Grand Central", [6, 11])],
        },
      ],
    };
    expect(timesFor(ride, data)).toEqual({ at: [1360, 1660], live: true });
    expect(timesFor({ ...ride, toward: "Wassaic" }, data)).toBeNull();
  });

  it("are drawn along their real track, with every stop still on it", () => {
    const track: [number, number][] = [
      [-73.77, 41.03],
      [-73.8, 40.9],
      [-73.94, 40.8],
      [-73.95, 40.78],
      [-73.98, 40.75],
    ];
    const geo = routeGeometry({ ...option, steps: [{ ...ride, track }] }, "a", "b");
    const lines = smoothLines(geo.lines);
    expect(lines.features[0]?.geometry.coordinates).toEqual(track);
    const names = [ride.stops.map((s) => s.name)];
    expect(stopShares(lines, names).map((s) => [s.name, s.point])).toEqual([
      ["White Plains", track[0]],
      ["Harlem-125 St", track[2]],
      ["Grand Central", track[4]],
    ]);
  });
});

describe("the clock", () => {
  it("is the one where the trip is", () => {
    const noon = Date.UTC(2026, 11, 23, 12) / 1000;
    expect(clockTime(noon)).toBe("7:00 AM");
    setClock("Asia/Tokyo");
    expect(clockTime(noon)).toBe("9:00 PM");
    setClock("Not/AZone");
    expect(clockTime(noon)).toBe("7:00 AM");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Board, DeparturesResponse } from "../../src/api";
import { onTimeNote, rememberRide } from "../../src/ontime";
import { catchable, nearLines } from "../../src/views/nearby";
import { spotPicker } from "../../src/views/spot";

const board = (route: string, direction: "N" | "S", toward: string, minutes: number[]): Board => ({
  route,
  direction,
  toward,
  mode: "subway",
  color: null,
  text_color: null,
  minutes,
  live: true,
});
const station = (id: string, walk: number, boards: Board[]) => ({
  id,
  name: id,
  lat: 40.7,
  lon: -73.9,
  walk_minutes: walk,
  boards,
});

describe("lines near you", () => {
  it("shows each line once, at its closest station, with both directions", () => {
    const data: DeparturesResponse = {
      generated_at: 0,
      stations: [
        station("far", 9, [board("L", "N", "8 Av", [1]), board("G", "S", "Church Av", [2])]),
        station("close", 2, [board("L", "N", "8 Av", [6]), board("L", "S", "Canarsie", [3])]),
      ],
      bus_stops: [
        {
          code: "BS1",
          name: "Bedford Av",
          lat: 40.7,
          lon: -73.9,
          direction: "S",
          walk_minutes: 1,
          boards: [
            {
              route: "B62",
              destination: "Downtown",
              color: null,
              text_color: null,
              minutes: [],
              live: false,
              every_minutes: 10,
              agency: "MTA",
            },
          ],
        },
      ],
    };
    const lines = nearLines(data);
    expect(lines.map((l) => l.route)).toEqual(["B62", "L", "G"]); // closest first
    expect(lines[1]?.ways.map((w) => [w.toward, w.stop.id])).toEqual([
      ["Canarsie", "close"],
      ["8 Av", "close"],
    ]);
  });

  it("says which one you can make only when it isn't simply the next", () => {
    expect(catchable([2, 9, 15], 6)).toBe(9);
    expect(catchable([7, 9], 6)).toBeNull();
    expect(catchable([1, 3], 6)).toBeNull(); // none of the ones we know
  });
});

describe("did it come on time", () => {
  beforeEach(() => localStorage.clear());
  it("says nothing until there are a few answers, then counts yours", () => {
    rememberRide("n22", "ok");
    rememberRide("n22", "late");
    expect(onTimeNote("n22")).toBeNull();
    rememberRide("n22", "ok");
    expect(onTimeNote("n22")).toBe("On time for 2 of your last 3 rides");
    expect(onTimeNote("Q27")).toBeNull();
  });
  it("shrugs off something else stored there", () => {
    localStorage.setItem("on-time", '{"n22":["ok","??",3],"x":5}');
    expect(onTimeNote("n22")).toBeNull();
  });
});

describe("picking a spot on the map", () => {
  it("looks up the middle of the map once it settles, and goes there", async () => {
    vi.useFakeTimers();
    const answers: Record<string, unknown> = {
      "/api/places/at": { name: "76 Nottingham Road", detail: "New Hyde Park", lat: 40.757, lon: -73.679 },
      "/api/departures/near": { generated_at: 0, stations: [], bus_stops: [] },
    };
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      asked.push(`${init?.method ?? "GET"} ${url}`);
      return Promise.resolve(new Response(JSON.stringify(answers[url]), { status: 200 }));
    });
    const went: unknown[] = [];
    const spot = spotPicker((p) => went.push(p), vi.fn(), vi.fn());
    document.body.append(spot.pin, spot.sheet);
    const on: Record<string, () => void> = {};
    let zoom = 11;
    spot.watch({
      getCenter: () => ({ lat: 40.7571, lng: -73.679 }),
      getZoom: () => zoom,
      on: (type, fn) => (on[type] = fn),
    });
    on.moveend?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(asked).toEqual([]); // too far out to mean any one spot
    zoom = 16;
    on.movestart?.();
    on.moveend?.();
    await vi.advanceTimersByTimeAsync(500);
    // The spot goes in the body, never in the URL.
    expect(asked.sort()).toEqual(["POST /api/departures/near", "POST /api/places/at"]);
    expect(spot.sheet.textContent).toContain("Near 76 Nottingham Road");
    expect(spot.sheet.textContent).toContain("No stations or bus stops around here");
    spot.sheet.querySelector<HTMLButtonElement>(".spot-go")?.click();
    expect(went).toEqual([{ name: "76 Nottingham Road", lat: 40.7571, lon: -73.679 }]);
    document.body.replaceChildren();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

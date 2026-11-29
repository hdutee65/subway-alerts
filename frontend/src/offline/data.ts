// Loads the schedule data (about 90 KB) the browser planner needs. It is a build asset
// next to the app, so the service worker keeps a copy and planning works with no signal.
import subwayUrl from "../../../backend/app/data/subway.json?url";
import type { StationsResponse } from "../api";
import { Planner, type Subway } from "./planner";

let cache: Promise<Planner> | null = null;

export function localPlanner(): Promise<Planner> {
  cache ??= fetch(subwayUrl)
    .then((resp) => {
      if (!resp.ok) throw new Error("Couldn't load the offline schedule");
      return resp.json() as Promise<Subway>;
    })
    .then((data) => new Planner(data))
    .catch((err: unknown) => {
      cache = null;
      throw err;
    });
  return cache;
}

/** The station list in the same shape as GET /api/stations, built from the local data. */
export function localStations(planner: Planner): StationsResponse {
  const { routes, stations, patterns } = planner.data;
  return {
    routes,
    stations: Object.fromEntries(Object.entries(stations).map(([id, s]) => [id, { name: s.name, routes: s.routes }])),
    route_stations: Object.fromEntries(Object.keys(routes).map((r) => [r, [...new Set((patterns[r] ?? []).flat())]])),
  };
}

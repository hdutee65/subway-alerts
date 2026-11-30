// Loads the schedule data the browser planner needs: the subway (about 90 KB) and the
// LIRR with its timetable (about 50 KB gzipped). They are build assets next to the app,
// so the service worker keeps a copy and planning works with no signal.
import lirrUrl from "../../../backend/app/data/lirr.json?url";
import subwayUrl from "../../../backend/app/data/subway.json?url";
import type { StationsResponse } from "../api";
import { Planner, type Subway, mergeData } from "./planner";

let cache: Promise<Planner> | null = null;

const load = (url: string) =>
  fetch(url).then((resp) => {
    if (!resp.ok) throw new Error("Couldn't load the offline schedule");
    return resp.json() as Promise<Subway>;
  });

export function localPlanner(): Promise<Planner> {
  cache ??= Promise.all([load(subwayUrl), load(lirrUrl)])
    .then(([subway, lirr]) => new Planner(mergeData(subway, lirr)))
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

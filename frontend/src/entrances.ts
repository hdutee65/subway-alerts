// Subway entrances for the map, from the MTA's open data (the same file the server uses to
// pick the entrance nearest to you). Loaded only once someone zooms in close, so a map seen
// from far away doesn't pay for it.
import entrancesUrl from "../../backend/app/data/entrances.json?url";

type Row = [lat: number, lon: number, kind: string, entry: number, exit: number];
export interface EntranceFile {
  entrances: Record<string, Row[]>;
}

/** Elevators and ramps get you in without stairs. */
export function isStepFree(kind: string): boolean {
  return kind === "elevator" || kind === "ramp";
}

/** What to call an entrance on the map, close up. Plain stairs need no words. */
export function entranceLabel(kind: string, entry: boolean, exit: boolean): string {
  const name =
    kind === "elevator"
      ? "Elevator"
      : kind === "escalator"
        ? "Escalator"
        : kind === "ramp"
          ? "Ramp"
          : kind === "station house"
            ? "Station entrance"
            : "";
  if (!entry && exit) return name ? `${name} · exit only` : "Exit only";
  if (entry && !exit) return name ? `${name} · way in only` : "Way in only";
  return name;
}

interface EntranceFeature {
  type: "Feature";
  properties: { kind: string; label: string; stepFree: 0 | 1; station: string };
  geometry: { type: "Point"; coordinates: [number, number] };
}

/** Every entrance as a GeoJSON point, with its kind, a label and whether it's step-free. */
export function entranceFeatures(file: EntranceFile): {
  type: "FeatureCollection";
  features: EntranceFeature[];
} {
  const features = Object.entries(file.entrances).flatMap(([station, rows]) =>
    rows.map(
      ([lat, lon, kind, entry, exit]): EntranceFeature => ({
        type: "Feature",
        properties: {
          kind,
          label: entranceLabel(kind, entry === 1, exit === 1),
          stepFree: isStepFree(kind) ? 1 : 0,
          station,
        },
        geometry: { type: "Point", coordinates: [lon, lat] },
      }),
    ),
  );
  return { type: "FeatureCollection", features };
}

let cache: Promise<ReturnType<typeof entranceFeatures>> | null = null;

/** The entrances, fetched once and shared by every map. A failed load can be tried again. */
export function loadEntrances(): Promise<ReturnType<typeof entranceFeatures>> {
  cache ??= fetch(entrancesUrl)
    .then((resp) => {
      if (!resp.ok) throw new Error("Couldn't load subway entrances");
      return resp.json() as Promise<EntranceFile>;
    })
    .then(entranceFeatures)
    .catch((err: unknown) => {
      cache = null;
      throw err;
    });
  return cache;
}

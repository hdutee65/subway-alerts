// Subway entrances for the map, from the MTA's open data (the same file the server uses to
// pick the entrance nearest to you). Loaded only once someone zooms in close, so the map
// costs nothing extra from far away.
import entrancesUrl from "../../backend/app/data/entrances.json?url";

type Row = [lat: number, lon: number, kind: string, entry: number, exit: number];
export interface EntranceFile {
  entrances: Record<string, Row[]>;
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

/** Every entrance as a GeoJSON point, with its kind, a label and whether it's step-free. */
export function entranceFeatures(file: EntranceFile): object {
  const features = Object.values(file.entrances).flatMap((rows) =>
    rows.map(([lat, lon, kind, entry, exit]) => ({
      type: "Feature",
      properties: {
        kind,
        label: entranceLabel(kind, !!entry, !!exit),
        stepFree: kind === "elevator" || kind === "ramp" ? 1 : 0,
      },
      geometry: { type: "Point", coordinates: [lon, lat] },
    })),
  );
  return { type: "FeatureCollection", features };
}

let cache: Promise<object> | null = null;

export function loadEntrances(): Promise<object> {
  cache ??= fetch(entrancesUrl)
    .then((resp) => {
      if (!resp.ok) throw new Error("Couldn't load entrances");
      return resp.json() as Promise<EntranceFile>;
    })
    .then(entranceFeatures)
    .catch((err: unknown) => {
      cache = null;
      throw err;
    });
  return cache;
}

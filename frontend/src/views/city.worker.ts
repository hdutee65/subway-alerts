// Fetches and builds the fly-through city's tiles off the main thread.
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { type CityTile, cityMesh, tileUnit } from "./citymesh";
import { groundMesh } from "./groundmesh";

let route: [number, number][] = [];
let url = "";

export type CityAsk = { url: string; route: [number, number][] } | (CityTile & { trip: number });

self.onmessage = async (e: MessageEvent<CityAsk>) => {
  const ask = e.data;
  if ("url" in ask) {
    ({ url, route } = ask);
    return;
  }
  const at = { x: ask.x, y: ask.y, trip: ask.trip };
  try {
    const res = await fetch(url.replace("{z}", "14").replace("{x}", String(ask.x)).replace("{y}", String(ask.y)));
    if (!res.ok) throw new Error("no tile");
    const { layers } = new VectorTile(new PbfReader(new Uint8Array(await res.arrayBuffer())));
    const mesh = cityMesh(layers, ask, route);
    const ground = groundMesh(layers, tileUnit(route[0]?.[1] ?? 40.7));
    const move = [mesh, ground].flatMap((x) => (x ? [x.vertices, x.indices.buffer] : []));
    (self as unknown as Worker).postMessage({ ...at, mesh, ground }, move);
  } catch {
    // a gap in the city, not a broken flight
    (self as unknown as Worker).postMessage({ ...at, mesh: null, ground: null });
  }
};

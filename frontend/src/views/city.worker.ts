// Fetches and builds the fly-through city's tiles off the main thread.
import { type CityTile, cityMesh } from "./citymesh";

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
    const mesh = res.ok ? cityMesh(await res.arrayBuffer(), ask, route) : null;
    const move = mesh ? [mesh.vertices, mesh.indices.buffer] : [];
    (self as unknown as Worker).postMessage({ ...at, mesh }, move);
  } catch {
    (self as unknown as Worker).postMessage({ ...at, mesh: null }); // a gap in the city, not a broken flight
  }
};

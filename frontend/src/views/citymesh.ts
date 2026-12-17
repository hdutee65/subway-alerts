// Turns the map's building outlines into 3D blocks for the fly-through's city. Runs in a
// worker (city.worker.ts), so decoding a few thousand buildings never makes the flight stutter.

import earcut from "earcut";
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { flightRoof } from "./flight";

type Position = [number, number];
interface Spot {
  x: number;
  y: number;
}

export const CITY_ZOOM = 14; // the most detailed building tiles there are
export const VERTEX_BYTES = 16;
const FAR_M = 900; // beyond this from the route, only buildings tall enough to make a skyline
const SKYLINE_M = 22;

export interface CityTile {
  x: number;
  y: number;
}
export interface Mesh {
  vertices: ArrayBuffer;
  indices: Uint32Array<ArrayBuffer>;
}

const EARTH_M = 40_075_016.686;
const tileX = (lon: number) => ((lon + 180) / 360) * 2 ** CITY_ZOOM;
const tileY = (lat: number) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(Math.PI / 4 + r / 2)) / Math.PI) / 2) * 2 ** CITY_ZOOM;
};
/** How many meters across a tile is at this latitude. */
const tileMeters = (lat: number) => (EARTH_M * Math.cos((lat * Math.PI) / 180)) / 2 ** CITY_ZOOM;

/** The building tiles within `meters` of a spot, nearest first. */
export function tilesAround([lon, lat]: Position, meters: number): CityTile[] {
  const cx = tileX(lon);
  const cy = tileY(lat);
  const r = meters / tileMeters(lat);
  const out: (CityTile & { d: number })[] = [];
  for (let x = Math.floor(cx - r); x <= Math.floor(cx + r); x++)
    for (let y = Math.floor(cy - r); y <= Math.floor(cy + r); y++) {
      const d = Math.hypot(Math.max(x - cx, 0, cx - x - 1), Math.max(y - cy, 0, cy - y - 1));
      if (d <= r) out.push({ x, y, d });
    }
  return out.sort((a, b) => a.d - b.d).map(({ x, y }) => ({ x, y }));
}

/** Meters from a point to the nearest edge of a ring, all in meters. Zero inside it. */
function away(p: Spot, ring: Spot[]): number {
  let inside = false;
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j] as Spot;
    const b = ring[i] as Spot;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const k = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(p.x - a.x - k * dx, p.y - a.y - k * dy));
  }
  return inside ? 0 : best;
}

/** Meters from the route (points every few meters) to a building's outline. */
export function routeGap(route: Spot[], ring: Spot[]): number {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const p of ring) {
    x0 = Math.min(x0, p.x);
    x1 = Math.max(x1, p.x);
    y0 = Math.min(y0, p.y);
    y1 = Math.max(y1, p.y);
  }
  let best = Infinity;
  for (const p of route) {
    // The box around it is at least this far: usually enough to skip the real math.
    const box = Math.hypot(Math.max(x0 - p.x, 0, p.x - x1), Math.max(y0 - p.y, 0, p.y - y1));
    if (box < best) best = Math.min(best, away(p, ring));
    if (best === 0) return 0;
  }
  return best;
}

const area = (r: Spot[]) =>
  r.reduce((n, p, i) => {
    const q = r[(i + 1) % r.length] as Spot;
    return n + (p.x * q.y - q.x * p.y);
  }, 0);

/** One tile's buildings as triangles. `route` is the whole trip, a point every ~15 m. */
export function cityMesh(data: ArrayBuffer, tile: CityTile, route: Position[]): Mesh | null {
  const layer = new VectorTile(new PbfReader(new Uint8Array(data))).layers.building;
  if (!layer) return null;
  const lat = route[0]?.[1] ?? 40.7;
  const unit = tileMeters(lat) / layer.extent; // meters per tile unit
  const near = route
    .map(([lon, la]) => ({
      x: (tileX(lon) - tile.x) * layer.extent * unit,
      y: (tileY(la) - tile.y) * layer.extent * unit,
    }))
    .filter((p) => {
      const size = layer.extent * unit;
      return p.x > -2500 && p.y > -2500 && p.x < size + 2500 && p.y < size + 2500;
    });

  const v: number[] = []; // x, y, z, along, nx, ny, nz, seed, top
  const indices: number[] = [];
  let count = 0;
  const point = (
    x: number,
    y: number,
    z: number,
    along: number,
    n: [number, number, number],
    seed: number,
    top: number,
  ) => {
    v.push(x, y, z, along, n[0], n[1], n[2], seed, top);
    return count++;
  };

  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    const height = Number(feature.properties.render_height ?? 8);
    const from = Number(feature.properties.render_min_height ?? 0);
    // Outlines first, each followed by its courtyards (they wind the other way).
    const shapes: Spot[][][] = [];
    for (const ring of feature.loadGeometry()) {
      const open = ring.slice(0, -1); // the last point repeats the first
      if (open.length < 3) continue;
      if (area(open) > 0 || !shapes.length) shapes.push([open]);
      else shapes[shapes.length - 1]?.push(open);
    }
    for (const rings of shapes) {
      const outline = rings[0] as Spot[];
      const gap = routeGap(
        near,
        outline.map((p) => ({ x: p.x * unit, y: p.y * unit })),
      );
      if (gap > FAR_M && height < SKYLINE_M) continue;
      const top = flightRoof(height, gap);
      const base = from > 0 ? flightRoof(from, gap) : 0;
      if (top - base < 1) continue; // under the track: leave the ground bare
      // Same building, same windows every time.
      const first = outline[0] as Spot;
      const seed = Math.abs(Math.round(height * 31 + first.x * 7 + first.y * 13)) % 251;
      for (const ring of rings) {
        let along = 0;
        for (let k = 0; k < ring.length; k++) {
          const a = ring[k] as Spot;
          const b = ring[(k + 1) % ring.length] as Spot;
          const long = Math.hypot(b.x - a.x, b.y - a.y);
          if (!long) continue;
          const n: [number, number, number] = [(b.y - a.y) / long, -(b.x - a.x) / long, 0];
          const end = along + long * unit;
          const p = point(a.x, a.y, base, along, n, seed, top);
          point(b.x, b.y, base, end, n, seed, top);
          point(b.x, b.y, top, end, n, seed, top);
          point(a.x, a.y, top, along, n, seed, top);
          indices.push(p, p + 1, p + 2, p, p + 2, p + 3);
          along = end;
        }
      }
      const flat: number[] = [];
      const holes: number[] = [];
      for (const ring of rings) {
        if (flat.length) holes.push(flat.length / 2);
        for (const p of ring) flat.push(p.x, p.y);
      }
      const start = count;
      for (let k = 0; k < flat.length; k += 2) point(flat[k] ?? 0, flat[k + 1] ?? 0, top, 0, [0, 0, 1], seed, top);
      for (const k of earcut(flat, holes)) indices.push(start + k);
    }
  }
  if (!count) return null;

  // Packed small: x, y, height and distance along the wall (both in tenths of a meter),
  // which way the wall faces, the building's seed, and its roof.
  const vertices = new ArrayBuffer(count * VERTEX_BYTES);
  const view = new DataView(vertices);
  for (let i = 0; i < count; i++) {
    const g = (k: number) => v[i * 9 + k] ?? 0;
    const o = i * VERTEX_BYTES;
    view.setInt16(o, Math.round(g(0)), true);
    view.setInt16(o + 2, Math.round(g(1)), true);
    view.setInt16(o + 4, Math.round(g(2) * 10), true);
    view.setInt16(o + 6, Math.round(Math.min(3200, g(3)) * 10), true);
    view.setInt8(o + 8, Math.round(g(4) * 127));
    view.setInt8(o + 9, Math.round(g(5) * 127));
    view.setInt8(o + 10, Math.round(g(6) * 127));
    view.setUint8(o + 12, g(7));
    view.setInt16(o + 14, Math.round(g(8) * 10), true);
  }
  return { vertices, indices: new Uint32Array(indices) };
}

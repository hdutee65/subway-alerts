// Turns the map's building outlines into 3D blocks for the fly-through's city. Runs in a
// worker (city.worker.ts), so decoding a few thousand buildings never makes the flight stutter.

import earcut from "earcut";
import type { VectorTile } from "@mapbox/vector-tile";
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
const PARAPET_M = 1.1;
const SLAB_M = 3;
const TANK_M = 9; // a water tank on its legs
// What a vertex belongs to.
const BUILDING = 0;
const RAISED = 1;

export interface CityTile {
  x: number;
  y: number;
}
/** A few blocks of a tile, so the ones you can't see can be left out: which of the triangles
 * they are, and the box around them (tile units, and meters up). */
export interface Part {
  from: number;
  count: number;
  box: [west: number, north: number, east: number, south: number];
  top: number;
}
export interface Mesh {
  vertices: ArrayBuffer;
  indices: Uint32Array<ArrayBuffer>;
  parts: Part[];
}
const PARTS = 4; // across a tile, and down: about 450 m each

const EARTH_M = 40_075_016.686;
const tileX = (lon: number) => ((lon + 180) / 360) * 2 ** CITY_ZOOM;
const tileY = (lat: number) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(Math.PI / 4 + r / 2)) / Math.PI) / 2) * 2 ** CITY_ZOOM;
};
/** How many meters across a tile is at this latitude. */
const tileMeters = (lat: number) => (EARTH_M * Math.cos((lat * Math.PI) / 180)) / 2 ** CITY_ZOOM;

/** Meters in one of a tile's own units (it's 4096 of them across). */
export const tileUnit = (lat: number) => tileMeters(lat) / 4096;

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

/** Whether a point is in a ring, and how far it is from the ring's nearest edge. */
function edgeGap(p: Spot, ring: Spot[]): { inside: boolean; gap: number } {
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
  return { inside, gap: best };
}

/** Meters from a point to a ring, all in meters. Zero inside it. */
function away(p: Spot, ring: Spot[]): number {
  const { inside, gap } = edgeGap(p, ring);
  return inside ? 0 : gap;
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
export function cityMesh(layers: VectorTile["layers"], tile: CityTile, route: Position[]): Mesh | null {
  const layer = layers.building;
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

  const v: number[] = []; // x, y, z, along, nx, ny, nz, seed, top, part
  type Blocks = { indices: number[]; box: Part["box"]; top: number };
  const blocks = new Map<number, Blocks>();
  let indices: number[] = []; // of the blocks the building at hand is in
  let count = 0;
  const point = (
    x: number,
    y: number,
    z: number,
    along: number,
    n: [number, number, number],
    seed: number,
    top: number,
    part = BUILDING,
  ) => {
    v.push(x, y, z, along, n[0], n[1], n[2], seed, top, part);
    return count++;
  };

  /** Something standing on a roof: `sides` walls from z0 to z1, narrowing to `tip`, and a lid. */
  const onRoof = (at: Spot, r: number, tip: number, z0: number, z1: number, sides: number, seed: number) => {
    const corner = (k: number, size: number) => {
      const a = ((k + 0.5) / sides) * 2 * Math.PI;
      return { x: at.x + (Math.cos(a) * size) / unit, y: at.y + (Math.sin(a) * size) / unit };
    };
    for (let k = 0; k < sides; k++) {
      const a = ((k + 1) / sides) * 2 * Math.PI;
      const slope = r > tip ? 0.6 : 0;
      const n: [number, number, number] = [
        Math.cos(a) * (1 - slope * 0.3),
        Math.sin(a) * (1 - slope * 0.3),
        slope * 0.6,
      ];
      const p = point(corner(k, r).x, corner(k, r).y, z0, 0, n, seed, z1, RAISED);
      point(corner(k + 1, r).x, corner(k + 1, r).y, z0, 0, n, seed, z1, RAISED);
      point(corner(k + 1, tip).x, corner(k + 1, tip).y, z1, 0, n, seed, z1, RAISED);
      point(corner(k, tip).x, corner(k, tip).y, z1, 0, n, seed, z1, RAISED);
      indices.push(p, p + 1, p + 2, p, p + 2, p + 3);
    }
    if (tip < 1) return;
    const lid = count;
    for (let k = 0; k < sides; k++) point(corner(k, tip).x, corner(k, tip).y, z1, 0, [0, 0, 1], seed, z1, RAISED);
    for (let k = 2; k < sides; k++) indices.push(lid, lid + k - 1, lid + k);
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
      // Right beside the track a building is cut to a low slab: the lot isn't left black, and
      // nothing stands between you and the train.
      const top = Math.max(flightRoof(height, gap), gap > 7 && height > 4 ? SLAB_M : 0);
      const base = from > 0 ? flightRoof(from, gap) : 0;
      if (top - base < 1) continue; // under the track: leave the ground bare
      // Same building, same windows every time.
      const first = outline[0] as Spot;
      const cell = (n: number) => Math.max(0, Math.min(PARTS - 1, Math.floor((n / layer.extent) * PARTS)));
      const id = cell(first.y) * PARTS + cell(first.x);
      let mine = blocks.get(id);
      if (!mine) blocks.set(id, (mine = { indices: [], box: [Infinity, Infinity, -Infinity, -Infinity], top: 0 }));
      indices = mine.indices;
      mine.top = Math.max(mine.top, top + TANK_M);
      for (const { x, y } of outline) {
        const [w, n, e, s] = mine.box;
        mine.box = [Math.min(w, x), Math.min(n, y), Math.max(e, x), Math.max(s, y)];
      }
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
      // The roof sits a little below the top of the walls, which makes them a parapet.
      const deck = Math.max(base, top - PARAPET_M);
      for (let k = 0; k < flat.length; k += 2) point(flat[k] ?? 0, flat[k + 1] ?? 0, deck, 0, [0, 0, 1], seed, top);
      for (const k of earcut(flat, holes)) indices.push(start + k);
      // Wooden water tanks and stair heads, like on real New York roofs: only where there's
      // room for them under the line of sight to the train.
      if (rings.length > 1 || gap > FAR_M || top < 11 || flightRoof(9999, gap) < top + TANK_M) continue;
      const xs = outline.map((p) => p.x);
      const ys = outline.map((p) => p.y);
      const at = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
      const inside = edgeGap(at, outline);
      if (!inside.inside || inside.gap * unit < 4) continue;
      if (seed % 3 === 0) {
        onRoof(at, 0.9, 0.9, deck, deck + 2.6, 4, seed); // legs
        onRoof(at, 2.1, 2.1, deck + 2.6, deck + 6.6, 8, seed);
        onRoof(at, 2.4, 0.1, deck + 6.6, deck + 8.6, 8, seed);
      } else if (seed % 3 === 1) onRoof(at, 3, 3, deck, deck + 3.2, 4, seed);
    }
  }
  if (!count) return null;

  // Packed small: x, y, height and distance along the wall (both in tenths of a meter),
  // which way the wall faces, the building's seed, what part it is, and its roof.
  const vertices = new ArrayBuffer(count * VERTEX_BYTES);
  const view = new DataView(vertices);
  for (let i = 0; i < count; i++) {
    const g = (k: number) => v[i * 10 + k] ?? 0;
    const o = i * VERTEX_BYTES;
    view.setInt16(o, Math.round(g(0)), true);
    view.setInt16(o + 2, Math.round(g(1)), true);
    view.setInt16(o + 4, Math.round(g(2) * 10), true);
    view.setInt16(o + 6, Math.round(Math.min(3200, g(3)) * 10), true);
    view.setInt8(o + 8, Math.round(g(4) * 127));
    view.setInt8(o + 9, Math.round(g(5) * 127));
    view.setInt8(o + 10, Math.round(g(6) * 127));
    view.setUint8(o + 12, g(7));
    view.setUint8(o + 13, g(9));
    view.setInt16(o + 14, Math.round(g(8) * 10), true);
  }
  const all = new Uint32Array([...blocks.values()].reduce((n, b) => n + b.indices.length, 0));
  const parts: Part[] = [];
  let from = 0;
  for (const b of blocks.values()) {
    all.set(b.indices, from);
    parts.push({ from, count: b.indices.length, box: b.box, top: b.top });
    from += b.indices.length;
  }
  return { vertices, indices: all, parts };
}

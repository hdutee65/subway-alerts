// The ground of the fly-through's city: its water, and its streets as ribbons that know how
// far along and how far across each spot is, so citylayer.ts can put lamps and traffic on
// them. Built in the same worker as the buildings (citymesh.ts).

import type { VectorTile } from "@mapbox/vector-tile";
import earcut from "earcut";

interface Spot {
  x: number;
  y: number;
}
export interface Ground {
  vertices: ArrayBuffer;
  indices: Uint32Array<ArrayBuffer>;
  water: number; // how many of the indices are water; the streets come after
}

export const GROUND_BYTES = 16;
const MARGIN_M = 7; // the light of the lamps spills this far past the curb

/** Half the width of each kind of street (meters), narrowest first: wide ones go on top. */
const STREETS: [string, number][] = [
  ["service", 2.2],
  ["minor", 5],
  ["tertiary", 6.2],
  ["secondary", 7.5],
  ["primary", 8.5],
  ["trunk", 9.5],
  ["motorway", 10.5],
];

/** `unit`: meters in one of the tile's own units. */
export function groundMesh(layers: VectorTile["layers"], unit: number): Ground | null {
  const v: number[] = []; // x, y, along (m), across (m), way x, way y, half width (0: water), seed, one-way
  const indices: number[] = [];
  let count = 0;

  const water = layers.water;
  for (let i = 0; water && i < water.length; i++) {
    const f = water.feature(i);
    if (f.type !== 3 || f.properties.class === "swimming_pool" || f.properties.brunnel === "tunnel") continue;
    for (const shape of polygons(f.loadGeometry())) {
      const flat: number[] = [];
      const holes: number[] = [];
      for (const ring of shape) {
        if (flat.length) holes.push(flat.length / 2);
        for (const p of ring.slice(0, -1)) flat.push(p.x, p.y);
      }
      for (const k of earcut(flat, holes)) indices.push(count + k);
      for (let k = 0; k < flat.length; k += 2) {
        v.push(flat[k] ?? 0, flat[k + 1] ?? 0, 0, 0, 0, 0, 0, 0, 0);
        count++;
      }
    }
  }
  const wet = indices.length;

  const roads = layers.transportation;
  for (const [kind, half] of roads ? STREETS : [])
    for (let i = 0; roads && i < roads.length; i++) {
      const f = roads.feature(i);
      const p = f.properties;
      if (f.type !== 2 || p.class !== kind || p.brunnel === "tunnel") continue;
      const oneWay = Number(p.oneway ?? 0);
      for (const raw of f.loadGeometry()) {
        const line = (oneWay < 0 ? [...raw].reverse() : raw).filter(
          (a, k, all) => !k || a.x !== all[k - 1]?.x || a.y !== all[k - 1]?.y,
        );
        if (line.length < 2) continue;
        const first = line[0] as Spot;
        const seed = Math.abs(Math.round(first.x * 7 + first.y * 13 + i)) % 251;
        const wide = half + MARGIN_M;
        let along = 0;
        line.forEach((at, k) => {
          const a = line[k - 1];
          const b = line[k + 1];
          const before = a ? way(a, at) : way(at, b as Spot);
          const after = b ? way(at, b) : before;
          if (a) along += Math.hypot(at.x - a.x, at.y - a.y) * unit;
          // At a bend the edge runs through the corner (a miter), but never far out.
          const mid = { x: before.x + after.x, y: before.y + after.y };
          const len = Math.hypot(mid.x, mid.y) || 1;
          const side = { x: -mid.y / len, y: mid.x / len }; // to the right: y points south
          const reach = Math.min(1.6, 2 / len) * (wide / unit);
          for (const s of [-1, 1]) {
            v.push(at.x + side.x * reach * s, at.y + side.y * reach * s, along, wide * s, after.x, after.y);
            v.push(half, seed, oneWay ? 1 : 0);
          }
          if (b) indices.push(count, count + 1, count + 2, count + 1, count + 3, count + 2);
          count += 2;
        });
      }
    }
  if (!count) return null;

  const vertices = new ArrayBuffer(count * GROUND_BYTES);
  const view = new DataView(vertices);
  for (let i = 0; i < count; i++) {
    const g = (k: number) => v[i * 9 + k] ?? 0;
    const o = i * GROUND_BYTES;
    view.setInt16(o, Math.round(g(0)), true);
    view.setInt16(o + 2, Math.round(g(1)), true);
    view.setInt16(o + 4, Math.round(Math.min(8000, g(2)) * 4), true); // quarter meters
    view.setInt16(o + 6, Math.round(g(3) * 100), true); // centimeters
    view.setInt8(o + 8, Math.round(g(4) * 127));
    view.setInt8(o + 9, Math.round(g(5) * 127));
    view.setUint8(o + 10, Math.round(g(6) * 10)); // tenths of a meter
    view.setUint8(o + 11, g(7));
    view.setUint8(o + 12, g(8));
  }
  return { vertices, indices: new Uint32Array(indices), water: wet };
}

function way(a: Spot, b: Spot): Spot {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
}

/** Rings as shapes: an outline, then its holes (islands), which wind the other way. */
function polygons(rings: Spot[][]): Spot[][][] {
  const out: Spot[][][] = [];
  for (const ring of rings) {
    if (ring.length < 4) continue;
    const area = ring.reduce((n, p, i) => {
      const q = ring[(i + 1) % ring.length] as Spot;
      return n + (p.x * q.y - q.x * p.y);
    }, 0);
    if (area > 0 || !out.length) out.push([ring]);
    else out.at(-1)?.push(ring);
  }
  return out;
}

import type { VectorTile } from "@mapbox/vector-tile";
import { describe, expect, it } from "vitest";
import { inView } from "../../src/views/citylayer";
import { VERTEX_BYTES, cityMesh, tileUnit } from "../../src/views/citymesh";
import { flightRoof, sunAcross } from "../../src/views/flight";
import { GROUND_BYTES, groundMesh } from "../../src/views/groundmesh";

const UNIT = tileUnit(40.7); // meters in one tile unit
type Shape = { type: 2 | 3; properties: Record<string, unknown>; lines: [number, number][][] };
/** A tile with these shapes in it, drawn in meters from its corner. */
const tile = (layers: Record<string, Shape[]>) =>
  Object.fromEntries(
    Object.entries(layers).map(([name, shapes]) => [
      name,
      {
        length: shapes.length,
        extent: 4096,
        feature: (i: number) => ({
          type: shapes[i]!.type,
          properties: shapes[i]!.properties,
          loadGeometry: () => shapes[i]!.lines.map((l) => l.map(([x, y]) => ({ x: x / UNIT, y: y / UNIT }))),
        }),
      },
    ]),
  ) as unknown as VectorTile["layers"];
const square = (x: number, y: number, size: number): [number, number][] => [
  [x, y],
  [x + size, y],
  [x + size, y + size],
  [x, y + size],
  [x, y],
];

describe("the fly-through's buildings", () => {
  // A route straight down the tile, 300 m from its left edge.
  const at = { x: 4824, y: 6158 };
  const lonlat = (x: number, y: number): [number, number] => {
    const n = 2 ** 14;
    const ty = (at.y + y / UNIT / 4096) / n;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * ty))) * 180) / Math.PI;
    return [((at.x + x / UNIT / 4096) / n) * 360 - 180, lat];
  };
  const route = Array.from({ length: 120 }, (_, i) => lonlat(300, i * 15));
  const tallest = (away: number, height: number) => {
    const shape: Shape = { type: 3, properties: { render_height: height }, lines: [square(300 + away, 500, 30)] };
    const mesh = cityMesh(tile({ building: [shape] }), at, route);
    if (!mesh) return 0;
    const view = new DataView(mesh.vertices);
    let top = 0;
    for (let o = 0; o < mesh.vertices.byteLength; o += VERTEX_BYTES)
      top = Math.max(top, view.getInt16(o + 4, true) / 10);
    return top;
  };

  it("never stand taller than the line of sight to the train allows, water tanks included", () => {
    for (const away of [12, 20, 40, 60, 90, 140, 200, 400])
      for (const height of [10, 18, 33, 60, 150, 400])
        expect(tallest(away, height)).toBeLessThanOrEqual(Math.max(3, flightRoof(9999, away)) + 0.5);
  });

  it("leave the track itself clear", () => {
    expect(tallest(-15, 80)).toBe(0); // the line runs right under it
    expect(tallest(3, 80)).toBe(0);
  });

  it("come in blocks that hold every triangle once, each inside its own box", () => {
    const spots = [
      [340, 200],
      [900, 200],
      [340, 1500],
      [1500, 1500],
    ] as const;
    const building = spots.map(([x, y]): Shape => ({
      type: 3,
      properties: { render_height: 200 },
      lines: [square(x, y, 30)],
    }));
    const mesh = cityMesh(tile({ building }), at, route)!;
    expect(mesh.parts).toHaveLength(4);
    let next = 0;
    const view = new DataView(mesh.vertices);
    for (const { from, count, box, top } of mesh.parts) {
      expect(from).toBe(next);
      next = from + count;
      for (const i of mesh.indices.subarray(from, next)) {
        const [x, y, z] = [0, 2, 4].map((o) => view.getInt16(i * VERTEX_BYTES + o, true)) as [number, number, number];
        expect(x).toBeGreaterThanOrEqual(Math.round(box[0]));
        expect(x).toBeLessThanOrEqual(Math.round(box[2]));
        expect(y).toBeGreaterThanOrEqual(Math.round(box[1]));
        expect(y).toBeLessThanOrEqual(Math.round(box[3]));
        expect(z / 10).toBeLessThanOrEqual(top);
      }
    }
    expect(next).toBe(mesh.indices.length);
  });

  it("are left out only when none of the box can show", () => {
    // A plain camera at the origin looking along +z, everything up to 45 degrees off in view:
    // the screen's x and y are the tile's x and height, and w is the tile's y.
    // prettier-ignore
    const camera = [1, 0, 0, 0,  0, 0, 1, 1,  0, 1, 0, 0,  0, 0, 0, 0];
    expect(inView(camera, [-1, 5, 1, 6], 2)).toBe(true); // ahead
    expect(inView(camera, [-1, -6, 1, -5], 2)).toBe(false); // behind
    expect(inView(camera, [20, 5, 21, 6], 2)).toBe(false); // off to the side
    expect(inView(camera, [-50, 5, 50, 6], 2)).toBe(true); // both ends off screen, the middle on it
    expect(inView(camera, [-1, -5, 1, 5], 2)).toBe(true); // you're standing in it
  });
});

describe("the fly-through's ground", () => {
  const road = (props: Record<string, unknown>, line: [number, number][]): Shape => ({
    type: 2,
    properties: { class: "primary", ...props },
    lines: [line],
  });
  const read = (g: NonNullable<ReturnType<typeof groundMesh>>) => {
    const view = new DataView(g.vertices);
    return Array.from({ length: g.vertices.byteLength / GROUND_BYTES }, (_, i) => ({
      y: view.getInt16(i * GROUND_BYTES + 2, true) * UNIT,
      along: view.getInt16(i * GROUND_BYTES + 4, true) / 4,
      across: view.getInt16(i * GROUND_BYTES + 6, true) / 100,
      way: view.getInt8(i * GROUND_BYTES + 8) / 127,
      oneWay: view.getUint8(i * GROUND_BYTES + 12),
    }));
  };

  it("knows how far along and which side of the street each edge is", () => {
    const g = groundMesh(
      tile({
        transportation: [
          road({}, [
            [100, 500],
            [300, 500],
          ]),
        ],
      }),
      UNIT,
    )!;
    const v = read(g);
    expect(v.map((p) => Math.round(p.along))).toEqual([0, 0, 200, 200]);
    // Heading east, the right-hand side (positive) is south: y points south in a tile.
    for (const p of v) expect(Math.sign(p.y - 500)).toBe(Math.sign(p.across));
    expect(g.water).toBe(0);
  });

  it("runs a backwards one-way street the way its traffic goes", () => {
    const g = groundMesh(
      tile({
        transportation: [
          road({ oneway: -1 }, [
            [100, 500],
            [300, 500],
          ]),
        ],
      }),
      UNIT,
    )!;
    expect(read(g).every((p) => p.way === -1 && p.oneWay === 1)).toBe(true);
  });

  it("leaves out tunnels and pools, and draws water before streets", () => {
    const pond = (properties: Record<string, unknown>): Shape => ({ type: 3, properties, lines: [square(0, 0, 50)] });
    expect(groundMesh(tile({ water: [pond({ class: "swimming_pool" })] }), UNIT)).toBeNull();
    expect(
      groundMesh(
        tile({
          transportation: [
            road({ brunnel: "tunnel" }, [
              [0, 0],
              [9, 9],
            ]),
          ],
        }),
        UNIT,
      ),
    ).toBeNull();
    const g = groundMesh(
      tile({
        water: [pond({ class: "river" })],
        transportation: [
          road({}, [
            [0, 0],
            [90, 90],
          ]),
        ],
      }),
      UNIT,
    )!;
    expect([g.water, g.indices.length]).toEqual([6, 12]);
  });
});

it("the sun sets in the west-southwest, wherever the camera looks", () => {
  expect(sunAcross(249, 0.5)).toBe(50);
  expect(sunAcross(244, 0.5)).toBeGreaterThan(50); // turned a little left: the sun is to the right
  expect(sunAcross(254, 0.5)).toBeLessThan(50);
  expect(sunAcross(69, 0.5)).toBeLessThan(-100); // behind you
});

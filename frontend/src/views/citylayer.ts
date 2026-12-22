// The fly-through's 3D city at night, drawn by us into the map's WebGL scene. The map can
// extrude buildings itself, but it builds them again at every zoom step: from a fast, low
// camera they popped in seconds late. Here each tile is built once, ahead of the train.

import type { CustomLayerInterface, Map as MapLibreMap } from "maplibre-gl";
import { CITY_ZOOM, type CityTile, type Mesh, type Part, VERTEX_BYTES, tileUnit, tilesAround } from "./citymesh";
import { GROUND_BYTES, type Ground } from "./groundmesh";
import { multiply } from "./vehicle";

type Position = [number, number];

export interface CityLayer extends CustomLayerInterface {
  /** Its streets and water: goes on the map right under it. */
  ground: CustomLayerInterface;
  /** Load the city around here (nearest first) and let go of what's far behind. */
  look(at: Position): void;
  /** The trip changed shape (the walks found their streets): build again. */
  route(points: Position[]): void;
  show(on: boolean): void;
  stop(): void;
}

const REST_MS = 20; // between frames when only the traffic moves: about 30 a second
const NEAR_M = 2600;
const KEEP_M = 4500;

// Shared by the buildings and the ground, so they sink into the same haze.
const COMMON = `#version 300 es
precision highp float;
float hash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
vec3 inHaze(vec3 c, float far) {
  float haze = 1.0 - exp(-max(0.0, far - 1.4) * 0.26);
  vec3 air = mix(vec3(0.200, 0.135, 0.290), vec3(0.560, 0.300, 0.310), smoothstep(2.0, 9.0, far));
  return mix(c, air, min(haze, 0.88));
}`;

const VERTEX = `#version 300 es
in vec3 a_pos; in float a_along; in vec3 a_normal; in vec2 a_seed; in float a_top;
uniform mat4 u_matrix; uniform float u_center;
out vec2 v_spot; flat out float v_part; out vec3 v_normal; out vec2 v_wall; out float v_seed; out float v_top; out float v_far;
void main() {
  v_normal = a_normal;
  v_wall = vec2(a_along, a_pos.z) * 0.1;
  v_seed = a_seed.x;
  v_part = a_seed.y;
  v_spot = a_pos.xy * 0.45; // about meters
  v_top = a_top * 0.1;
  gl_Position = u_matrix * vec4(a_pos.xy, a_pos.z * 0.1, 1.0);
  v_far = gl_Position.w / u_center;
}`;
const FRAGMENT = `${COMMON}
in vec2 v_spot; flat in float v_part; in vec3 v_normal; in vec2 v_wall; in float v_seed; in float v_top; in float v_far;
uniform float u_show;
out vec4 color;
void main() {
  float own = hash(vec3(v_seed, 3.0, 7.0));
  float tall = smoothstep(12.0, 160.0, v_top);
  vec3 c;
  if (v_part > 0.5) {
    // Water tanks and stair heads: dark wood and brick, warm on the sunset side.
    float dusk = max(0.0, dot(v_normal.xy, normalize(vec2(-0.9, 0.35))));
    c = mix(vec3(0.130, 0.105, 0.145), vec3(0.160, 0.170, 0.270), v_normal.z) + vec3(0.420, 0.200, 0.130) * dusk;
  } else if (v_normal.z > 0.5) {
    // Roofs: tar, gravel or silver paint, in patches, with the last of the sky on them.
    float kind = hash(vec3(v_seed, 23.0, 2.0));
    c = kind < 0.45 ? vec3(0.105, 0.115, 0.200) : kind < 0.8 ? vec3(0.150, 0.150, 0.225) : vec3(0.215, 0.235, 0.345);
    c = mix(c, vec3(0.200, 0.235, 0.390), tall * 0.6);
    float close = 1.0 - smoothstep(0.4, 1.6, fwidth(v_spot.x) + fwidth(v_spot.y));
    vec2 sheet = v_spot / vec2(5.0, 9.0);
    c *= 1.0 + close * (hash(vec3(floor(sheet), v_seed)) - 0.5) * 0.22;
    c += mix(vec3(0.020, 0.018, 0.040), vec3(0.120, 0.055, 0.045), own); // the sky, or the sunset
  } else {
    // Last light from the west, moon from the north-east.
    float dusk = max(0.0, dot(v_normal.xy, normalize(vec2(-0.9, 0.35))));
    float moon = max(0.0, dot(v_normal.xy, normalize(vec2(0.6, -0.8))));
    vec3 wall = mix(vec3(0.085, 0.105, 0.205), vec3(0.120, 0.150, 0.290), own);
    c = wall * (0.75 + 0.45 * moon) + vec3(0.260, 0.120, 0.110) * dusk * (0.35 + 0.65 * smoothstep(0.0, 60.0, v_wall.y));
    // Street light climbing the first floors.
    c += vec3(0.360, 0.200, 0.080) * exp(-v_wall.y / 7.0) * 0.55;
    // Windows: a floor every 3.8 m, one about every 3.2 m along the wall, some lit.
    vec2 cell = vec2(v_wall.x / (2.7 + own * 1.2), v_wall.y / 3.8);
    vec2 id = floor(cell);
    vec2 f = fract(cell);
    float blur = max(fwidth(cell.x), fwidth(cell.y));
    float sharp = 1.0 - smoothstep(0.35, 0.95, blur);
    float edge = clamp(blur, 0.02, 0.3);
    float pane = smoothstep(0.20 - edge, 0.20 + edge, f.x) * smoothstep(0.80 + edge, 0.80 - edge, f.x)
               * smoothstep(0.24 - edge, 0.24 + edge, f.y) * smoothstep(0.78 + edge, 0.78 - edge, f.y);
    float share = mix(0.16, 0.46, hash(vec3(v_seed, 11.0, 5.0)));
    float roll = hash(vec3(id, v_seed));
    float lit = step(roll, share);
    float inside = step(v_wall.y, v_top - 1.2) * step(1.0, v_wall.y);
    vec3 warm = mix(vec3(1.0, 0.74, 0.40), vec3(1.0, 0.90, 0.70), hash(vec3(id.yx, v_seed + 9.0)));
    warm = mix(warm, vec3(0.72, 0.84, 1.0), step(0.86, hash(vec3(id, v_seed + 4.0))));
    float bright = 0.55 + 0.45 * hash(vec3(id, v_seed + 2.0));
    vec3 sharpWindows = mix(c, mix(c * 0.6, warm * bright, lit), pane);
    vec3 farWindows = c + vec3(1.0, 0.80, 0.52) * share * 0.18; // too far to tell them apart
    c = mix(c, mix(farWindows, sharpWindows, sharp), inside);
    // The parapet catches the sky: the outline that makes each building read as one.
    float rim = smoothstep(v_top - 1.15, v_top - 0.85, v_wall.y);
    c = mix(c, mix(vec3(0.230, 0.250, 0.420), vec3(0.860, 0.450, 0.320), dusk), rim * 0.62);
  }
  color = vec4(inHaze(c, v_far), 1.0) * u_show;
}`;

const GROUND_VERTEX = `#version 300 es
in vec2 a_pos; in vec2 a_spot; in vec2 a_way; in vec3 a_street;
uniform mat4 u_matrix; uniform float u_center; uniform vec3 u_origin; uniform vec2 u_face;
out vec2 v_spot; out vec2 v_pos; out float v_away; flat out vec3 v_street; out float v_far;
void main() {
  v_spot = a_spot * vec2(0.25, 0.01);
  v_pos = u_origin.xy + a_pos * u_origin.z;
  v_away = dot(a_way, u_face);
  v_street = vec3(a_street.x * 0.1, a_street.yz);
  gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
  v_far = gl_Position.w / u_center;
}`;
const GROUND_FRAGMENT = `${COMMON}
in vec2 v_spot; in vec2 v_pos; in float v_away; flat in vec3 v_street; in float v_far;
uniform float u_show; uniform float u_time; uniform vec2 u_face;
out vec4 color;
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(vec3(i, 1.0)), hash(vec3(i + vec2(1, 0), 1.0)), f.x),
             mix(hash(vec3(i + vec2(0, 1), 1.0)), hash(vec3(i + vec2(1, 1), 1.0)), f.x), f.y);
}
vec3 water() {
  vec2 right = vec2(-u_face.y, u_face.x);
  float across = dot(v_pos, right), down = dot(v_pos, u_face);
  float px = fwidth(across) + 0.35 * fwidth(down);
  // Ripples, long across the view; the small ones fade before they'd shimmer.
  vec2 drift = vec2(u_time * 0.9, u_time * 0.6);
  float swell = noise(vec2(across / 46.0, down / 30.0) + drift * 0.10);
  float wave = noise(vec2(across / 12.0, down / 5.5) + drift * 0.35);
  float chop = mix(0.5, noise(vec2(across / 4.0, down / 2.2) - drift * 0.7), 1.0 - smoothstep(0.8, 2.6, px));
  float ripple = swell * 0.35 + wave * 0.40 + chop * 0.25;
  // Near, you look down into it; far, it mirrors the sky.
  float sky = smoothstep(0.55, 4.0, v_far);
  vec3 c = mix(vec3(0.035, 0.085, 0.175), vec3(0.420, 0.230, 0.310), sky);
  c *= 0.72 + 0.60 * ripple;
  c += vec3(0.300, 0.150, 0.170) * smoothstep(0.55, 0.85, ripple) * 0.55;
  // The city's lights, drawn out toward you and broken up by the ripples.
  float u = across / 21.0 + (wave - 0.5) * 0.35;
  float lane = floor(u);
  float near = 1.0 - abs(fract(u) - 0.5) * 2.0;
  float lamp = smoothstep(0.35, 0.95, noise(vec2(lane * 7.3, down / 170.0)));
  vec3 tint = hash(vec3(lane, 5.0, 1.0)) > 0.28 ? vec3(1.0, 0.60, 0.32) : vec3(0.42, 0.58, 1.0);
  c += tint * lamp * smoothstep(0.1, 0.9, near) * smoothstep(0.40, 0.70, ripple) * 0.34;
  c += vec3(1.0, 0.80, 0.62) * smoothstep(0.74, 0.90, ripple) * 0.45 * (1.0 - smoothstep(1.2, 4.0, px));
  return c;
}
void main() {
  if (v_street.x < 0.1) { color = vec4(inHaze(water(), v_far), 1.0) * u_show; return; }
  float half_ = v_street.x, seed = v_street.y;
  float s = v_spot.x, y = v_spot.y, off = abs(y);
  bool main_ = half_ > 7.0;
  float big = smoothstep(4.0, 10.0, half_);
  float px = max(fwidth(s), fwidth(y));
  // Asphalt, a paler sidewalk, then nothing but lamplight on the ground.
  vec3 road = mix(vec3(0.082, 0.092, 0.160), vec3(0.110, 0.115, 0.190), big);
  vec3 walk = vec3(0.135, 0.140, 0.225);
  vec3 c = mix(road, walk, smoothstep(half_ - 0.4, half_ + 0.4, off));
  float solid = 1.0 - smoothstep(half_ + 2.6, half_ + 3.4, off);
  vec3 light = vec3(0.0);
  if (half_ > 3.0) {
    // A lamp every 34 m, left and right in turn. Too far to tell apart, their average.
    float k = floor(s / 34.0);
    float side = mod(k, 2.0) < 0.5 ? 1.0 : -1.0;
    vec2 d = vec2(s - (k + 0.5) * 34.0, y - side * (half_ + 0.6));
    vec3 amber = hash(vec3(seed, 1.0, 1.0)) > 0.25 ? vec3(1.0, 0.60, 0.27) : vec3(0.95, 0.80, 0.62);
    float pool = exp(-dot(d, d) / 95.0) * 0.52 + exp(-dot(d, d) / max(1.1, px * px)) * 0.9;
    float even = 0.15 * exp(-off * off / 90.0);
    light += amber * mix(pool, even, smoothstep(5.0, 14.0, px)) * (0.75 + 0.45 * big);
    // Traffic keeps right, or all goes one way on a one-way street. White lights come
    // toward you, red ones drive away.
    if (off < half_) {
      float lane = floor(y / 3.4);
      float dir = v_street.z > 0.5 || y > 0.0 ? 1.0 : -1.0;
      float pace = mix(7.0, 13.0, hash(vec3(lane, seed, 9.0))) * (main_ ? 1.15 : 0.8);
      float run = s * dir - pace * u_time;
      float cell = floor(run / 26.0);
      float here = step(hash(vec3(cell, lane, seed)), mix(0.14, 0.50, big));
      float x = run - (cell + 0.35 + 0.3 * hash(vec3(cell, seed, lane + 2.0))) * 26.0;
      float z = y - (lane + 0.5) * 3.4;
      float away = smoothstep(-0.35, 0.35, v_away * dir);
      float wide = max(1.0, px * 0.8), lng = max(1.7, px * 0.8);
      float dot_ = exp(-x * x / (lng * lng) - z * z / (wide * wide)) * min(1.0, 3.0 / (wide * lng));
      float throw_ = x > 0.0 ? exp(-x / 5.0 - z * z / 2.2) * 0.45 : 0.0;
      vec3 car = mix(vec3(1.0, 0.93, 0.78) * (dot_ * 1.5 + throw_), vec3(1.0, 0.10, 0.07) * dot_ * 1.35 + vec3(1.0, 0.9, 0.7) * throw_ * 0.5, away);
      vec3 stream = mix(vec3(1.0, 0.88, 0.70), vec3(1.0, 0.16, 0.10), away) * mix(0.03, 0.16, big);
      light += mix(car * here, stream, smoothstep(6.0, 14.0, px));
    }
  }
  light *= 1.0 - smoothstep(half_ + 2.0, half_ + 7.0, off);
  // Light adds to whatever is under it; only the street itself covers the ground.
  float clear = exp(-max(0.0, v_far - 1.4) * 0.20);
  color = vec4(inHaze(c, v_far) * solid + light * clear, solid) * u_show;
}`;

const TILE_BOX: Part["box"] = [-300, -300, 4396, 4396]; // a tile's edges, and what sticks out over them

/** Whether any of a box can be on screen. `m` takes a tile to the screen; `top` is in meters. */
export function inView(m: ArrayLike<number>, box: Part["box"] = TILE_BOX, top = 560): boolean {
  const past = [0, 0, 0, 0, 0]; // corners past the left, right, top and bottom edge, and behind you
  for (let i = 0; i < 8; i++) {
    const x = box[i & 1 ? 2 : 0];
    const y = box[i & 2 ? 3 : 1];
    const z = i & 4 ? top : 0;
    const to = (row: number) => (m[row] ?? 0) * x + (m[row + 4] ?? 0) * y + (m[row + 8] ?? 0) * z + (m[row + 12] ?? 0);
    const w = to(3);
    const out = [to(0) < -w, to(0) > w, to(1) > w, to(1) < -w, w <= 0];
    for (let k = 0; k < 5; k++) if (out[k]) past[k] = (past[k] ?? 0) + 1;
  }
  return !past.includes(8); // all eight past the same edge: none of it shows
}

interface Block {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  count: number;
}
interface Tile {
  city: (Block & { parts: Part[] }) | null;
  ground: (Block & { water: number }) | null;
  born: number; // its buildings rise out of the ground when they arrive
}
type Attributes = readonly (readonly [string, number, number, boolean, number])[];

function link(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram | null {
  const prog = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(prog, shader);
  }
  gl.linkProgram(prog);
  if (gl.getProgramParameter(prog, gl.LINK_STATUS)) return prog;
  console.warn("city:", gl.getProgramInfoLog(prog)); // no city; the flight goes on over the map
  return null;
}

export function cityLayer(id: string, points: Position[]): CityLayer {
  let map: MapLibreMap | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let groundProgram: WebGLProgram | null = null;
  let worker: Worker | null = null;
  let trip = points;
  let at: Position | null = null;
  let visible = false;
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  let resting = 0; // the timer for the next frame of traffic
  let risen = 0; // when it was last shown, for a fade-in
  const blocks = new Map<string, Tile | null>(); // null: nothing there, or it didn't load
  const asked = new Set<string>();
  const arrived: [string, Mesh | null, Ground | null][] = []; // built, not on the graphics card yet
  let tripId = 0;
  const key = (t: CityTile) => `${t.x}/${t.y}`;

  const free = (tile: Tile | null | undefined) => {
    for (const block of [tile?.city, tile?.ground]) {
      if (!block || !gl) continue;
      gl.deleteVertexArray(block.vao);
      for (const b of block.buffers) gl.deleteBuffer(b);
    }
  };

  const build = (
    prog: WebGLProgram | null,
    mesh: { vertices: ArrayBuffer; indices: Uint32Array<ArrayBuffer> } | null,
    bytes: number,
    attributes: (gl: WebGL2RenderingContext) => Attributes,
  ): Block | null => {
    if (!gl || !prog || !mesh) return null;
    const vao = gl.createVertexArray();
    const vertices = gl.createBuffer();
    const indices = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    for (const [name, size, type, unit, offset] of attributes(gl)) {
      const place = gl.getAttribLocation(prog, name);
      if (place < 0) continue;
      gl.enableVertexAttribArray(place);
      gl.vertexAttribPointer(place, size, type, unit, bytes, offset);
    }
    gl.bindVertexArray(null);
    return { vao, buffers: [vertices, indices], count: mesh.indices.length };
  };
  const buildTile = (mesh: Mesh | null, ground: Ground | null): Tile => {
    const city = build(program, mesh, VERTEX_BYTES, (g) => [
      ["a_pos", 3, g.SHORT, false, 0],
      ["a_along", 1, g.SHORT, false, 6],
      ["a_normal", 3, g.BYTE, true, 8],
      ["a_seed", 2, g.UNSIGNED_BYTE, false, 12],
      ["a_top", 1, g.SHORT, false, 14],
    ]);
    const under = build(groundProgram, ground, GROUND_BYTES, (g) => [
      ["a_pos", 2, g.SHORT, false, 0],
      ["a_spot", 2, g.SHORT, false, 4],
      ["a_way", 2, g.BYTE, true, 8],
      ["a_street", 3, g.UNSIGNED_BYTE, false, 10],
    ]);
    return {
      city: city && { ...city, parts: mesh?.parts ?? [] },
      ground: under && { ...under, water: ground?.water ?? 0 },
      born: performance.now(),
    };
  };

  /** What both layers need to draw a frame: how far the middle is, and where each tile goes. */
  const view = (main: ArrayLike<number>) => {
    const c = (map as MapLibreMap).getCenter();
    const lat = (c.lat * Math.PI) / 180;
    const cx = (c.lng + 180) / 360;
    const cy = (1 - Math.log(Math.tan(Math.PI / 4 + lat / 2)) / Math.PI) / 2;
    return {
      center: (main[3] ?? 0) * cx + (main[7] ?? 0) * cy + (main[15] ?? 1),
      up: 1 / (40_075_016.686 * Math.cos(lat)), // one meter of height
      show: Math.min(1, (performance.now() - risen) / 900),
      at(k: string, height: number): Float32Array {
        const world = 2 ** CITY_ZOOM;
        const [x = 0, y = 0] = k.split("/").map(Number);
        const s = 1 / world / 4096;
        const model = [s, 0, 0, 0, 0, s, 0, 0, 0, 0, height, 0, x / world, y / world, 0, 1];
        return new Float32Array(multiply(main, model));
      },
    };
  };

  /** The tiles on screen, nearest first: what they hide is then never painted. */
  const seen = (v: ReturnType<typeof view>) => {
    const out: { k: string; tile: Tile; flat: Float32Array; far: number }[] = [];
    for (const [k, tile] of blocks) {
      if (!tile) continue;
      const flat = v.at(k, v.up);
      if (!inView(flat)) continue;
      out.push({ k, tile, flat, far: ((flat[3] ?? 0) + (flat[7] ?? 0)) * 2048 + (flat[15] ?? 0) });
    }
    return out.sort((a, b) => a.far - b.far);
  };
  // Looking a uniform up by name is slow: do it once.
  const places = new Map<string, WebGLUniformLocation | null>();
  const place = (prog: WebGLProgram, name: string) => {
    const k = `${prog === program ? "city" : "ground"} ${name}`;
    let found = places.get(k);
    if (found === undefined) places.set(k, (found = gl?.getUniformLocation(prog, name) ?? null));
    return found;
  };

  /** Streets and water. `behind`: the buildings are already there, so skip what they cover. */
  const drawGround = (v: ReturnType<typeof view>, tiles: ReturnType<typeof seen>, behind: boolean) => {
    if (!gl || !groundProgram || !map) return;
    const prog = groundProgram;
    const meters = tileUnit(map.getCenter().lat);
    const facing = (map.getBearing() * Math.PI) / 180;
    gl.useProgram(prog);
    if (behind) {
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
    } else gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1f(place(prog, "u_show"), v.show);
    gl.uniform1f(place(prog, "u_center"), v.center);
    gl.uniform1f(place(prog, "u_time"), still ? 0 : (performance.now() / 1000) % 1800);
    gl.uniform2f(place(prog, "u_face"), Math.sin(facing), -Math.cos(facing));
    // All the water first: a tile's water reaches a little over its neighbor's streets.
    for (const wet of [true, false])
      for (const { k, tile, flat } of tiles) {
        const g = tile.ground;
        const count = g ? (wet ? g.water : g.count - g.water) : 0;
        if (!g || !count) continue;
        const [x = 0, y = 0] = k.split("/").map(Number);
        gl.uniformMatrix4fv(place(prog, "u_matrix"), false, flat);
        // Where the tile is, in meters, from a spot nearby: small enough to stay exact.
        gl.uniform3f(place(prog, "u_origin"), (x % 8) * 4096 * meters, (y % 8) * 4096 * meters, meters);
        gl.bindVertexArray(g.vao);
        gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, wet ? 0 : g.water * 4);
      }
    gl.bindVertexArray(null);
  };

  const open = () => {
    const tiles = (map?.getSource("openmaptiles") as { tiles?: string[] } | undefined)?.tiles?.[0];
    if (worker || !tiles || !program) return;
    worker = new Worker(new URL("./city.worker.ts", import.meta.url), { type: "module" });
    worker.postMessage({ url: tiles, route: trip });
    worker.onmessage = (e: MessageEvent<CityTile & { trip: number; mesh: Mesh | null; ground: Ground | null }>) => {
      const k = key(e.data);
      if (e.data.trip !== tripId) return; // built for a route that has since changed
      asked.delete(k);
      // Only handed to the graphics card while drawing (see render): the map keeps track of
      // its WebGL state, and expects it to change only then.
      if (e.data.mesh || e.data.ground) arrived.push([k, e.data.mesh, e.data.ground]);
      blocks.set(k, null);
      more();
      map?.triggerRepaint();
    };
  };
  // Two at a time, so the nearest always come first even as the camera moves on.
  const more = () => {
    if (!at || !worker) return;
    for (const t of tilesAround(at, NEAR_M)) {
      if (asked.size >= 2) return;
      const k = key(t);
      if (blocks.has(k) || asked.has(k)) continue;
      asked.add(k);
      worker.postMessage({ ...t, trip: tripId });
    }
  };

  return {
    id,
    type: "custom",
    renderingMode: "3d",
    onAdd(m, context) {
      map = m;
      gl = context as WebGL2RenderingContext;
      program = link(gl, VERTEX, FRAGMENT);
      groundProgram = link(gl, GROUND_VERTEX, GROUND_FRAGMENT);
    },
    render(_, args) {
      if (!gl || !program || !map) return;
      // One a frame, so a busy stretch of city never costs a visible hitch.
      const next = arrived.shift();
      if (next && blocks.has(next[0])) blocks.set(next[0], buildTile(next[1], next[2]));
      if (arrived.length) map.triggerRepaint();
      if (!visible) return;
      const v = view(args.defaultProjectionData.mainMatrix as ArrayLike<number>);
      const tiles = seen(v);
      gl.useProgram(program);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.CULL_FACE);
      if (v.show < 1) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      } else gl.disable(gl.BLEND);
      gl.uniform1f(place(program, "u_show"), v.show);
      gl.uniform1f(place(program, "u_center"), v.center);
      const matrix = place(program, "u_matrix");
      for (const { k, tile, flat } of tiles) {
        if (!tile.city) continue;
        const age = still ? 1 : Math.min(1, (performance.now() - Math.max(tile.born, risen)) / 1100);
        gl.uniformMatrix4fv(matrix, false, v.at(k, v.up * Math.max(0.01, 1 - (1 - age) ** 3)));
        gl.bindVertexArray(tile.city.vao);
        // Block by block, nearest first, and only what's on screen.
        const far = ({ box: [w, n, e, s] }: Part) => ((flat[3] ?? 0) * (w + e) + (flat[7] ?? 0) * (n + s)) / 2;
        const parts = tile.city.parts.filter((p) => inView(flat, p.box, p.top)).sort((a, b) => far(a) - far(b));
        for (const p of parts) gl.drawElements(gl.TRIANGLES, p.count, gl.UNSIGNED_INT, p.from * 4);
      }
      gl.bindVertexArray(null);
      if (v.show >= 1) drawGround(v, tiles, true);
      // The traffic never stops, even when you pause to look. In flight the camera asks for
      // every frame itself; at rest, half as many are plenty for the traffic.
      const rising = v.show < 1 || tiles.some((t) => performance.now() - t.tile.born < 1100);
      if (still) return;
      if (rising) map.triggerRepaint();
      else if (!resting)
        resting = window.setTimeout(() => {
          resting = 0;
          if (visible) map?.triggerRepaint();
        }, REST_MS);
    },
    ground: {
      id: `${id}-ground`,
      type: "custom",
      render(_, args) {
        if (!map || !visible) return;
        // Only while the city fades in: you see through it then, so its streets go first. After
        // that they're drawn behind it (see above), and what a building covers costs nothing.
        const v = view(args.defaultProjectionData.mainMatrix as ArrayLike<number>);
        if (v.show < 1) drawGround(v, seen(v), false);
      },
    },
    onRemove() {
      this.stop();
      for (const tile of blocks.values()) free(tile);
      blocks.clear();
      arrived.length = 0;
      for (const prog of [program, groundProgram]) if (prog) gl?.deleteProgram(prog);
      program = groundProgram = null;
      clearTimeout(resting);
      places.clear();
    },
    look(spot) {
      at = spot;
      open();
      const keep = new Set(tilesAround(spot, KEEP_M).map(key));
      for (const [k, block] of blocks)
        if (!keep.has(k)) {
          free(block);
          blocks.delete(k);
        }
      more();
    },
    route(next) {
      trip = next;
      if (!worker) return;
      worker.postMessage({
        url: (map?.getSource("openmaptiles") as { tiles?: string[] }).tiles?.[0] ?? "",
        route: trip,
      });
      for (const block of blocks.values()) free(block);
      blocks.clear();
      asked.clear();
      arrived.length = 0;
      tripId += 1;
      more();
    },
    show(on) {
      if (on && !visible) risen = performance.now();
      visible = on;
      map?.triggerRepaint();
    },
    stop() {
      worker?.terminate();
      worker = null;
      asked.clear();
    },
  };
}

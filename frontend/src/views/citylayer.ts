// The fly-through's 3D city at night, drawn by us into the map's WebGL scene. The map can
// extrude buildings itself, but it builds them again at every zoom step: from a fast, low
// camera they popped in seconds late. Here each tile is built once, ahead of the train.

import type { CustomLayerInterface, Map as MapLibreMap } from "maplibre-gl";
import { CITY_ZOOM, type CityTile, type Mesh, VERTEX_BYTES, tilesAround } from "./citymesh";
import { multiply } from "./vehicle";

type Position = [number, number];

export interface CityLayer extends CustomLayerInterface {
  /** Load the city around here (nearest first) and let go of what's far behind. */
  look(at: Position): void;
  /** The trip changed shape (the walks found their streets): build again. */
  route(points: Position[]): void;
  show(on: boolean): void;
  stop(): void;
}

const NEAR_M = 2600;
const KEEP_M = 4500;

const VERTEX = `#version 300 es
in vec3 a_pos; in float a_along; in vec3 a_normal; in float a_seed; in float a_top;
uniform mat4 u_matrix; uniform float u_center;
out vec3 v_normal; out vec2 v_wall; out float v_seed; out float v_top; out float v_far;
void main() {
  v_normal = a_normal;
  v_wall = vec2(a_along, a_pos.z) * 0.1;
  v_seed = a_seed;
  v_top = a_top * 0.1;
  gl_Position = u_matrix * vec4(a_pos.xy, a_pos.z * 0.1, 1.0);
  v_far = gl_Position.w / u_center;
}`;
const FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_normal; in vec2 v_wall; in float v_seed; in float v_top; in float v_far;
uniform float u_show;
out vec4 color;
float hash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
void main() {
  float own = hash(vec3(v_seed, 3.0, 7.0));
  float tall = smoothstep(12.0, 160.0, v_top);
  vec3 c;
  if (v_normal.z > 0.5) {
    c = mix(vec3(0.105, 0.130, 0.245), vec3(0.185, 0.225, 0.400), clamp(tall + own * 0.35, 0.0, 1.0));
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
    vec3 farWindows = c + vec3(1.0, 0.80, 0.52) * share * 0.24; // too far to tell them apart
    c = mix(c, mix(farWindows, sharpWindows, sharp), inside);
    // A faint edge where the wall meets the roof.
    c += vec3(0.10, 0.12, 0.22) * smoothstep(v_top - 1.2, v_top, v_wall.y) * 0.6;
  }
  // Haze: the far city sinks into the last of the sunset.
  float haze = 1.0 - exp(-max(0.0, v_far - 1.3) * 0.30);
  c = mix(c, vec3(0.300, 0.185, 0.330), clamp(haze, 0.0, 0.85));
  color = vec4(c, 1.0) * u_show;
}`;

interface Block {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  count: number;
}

export function cityLayer(id: string, points: Position[]): CityLayer {
  let map: MapLibreMap | null = null;
  let gl: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let worker: Worker | null = null;
  let trip = points;
  let at: Position | null = null;
  let visible = false;
  let risen = 0; // when it was last shown, for a fade-in
  const blocks = new Map<string, Block | null>(); // null: nothing there, or it didn't load
  const asked = new Set<string>();
  const arrived: [string, Mesh][] = []; // built, not on the graphics card yet
  let tripId = 0;
  const key = (t: CityTile) => `${t.x}/${t.y}`;

  const free = (block: Block | null | undefined) => {
    if (!block || !gl) return;
    gl.deleteVertexArray(block.vao);
    for (const b of block.buffers) gl.deleteBuffer(b);
  };

  const build = (mesh: Mesh): Block | null => {
    if (!gl || !program) return null;
    const vao = gl.createVertexArray();
    const vertices = gl.createBuffer();
    const indices = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    for (const [name, size, type, unit, offset] of [
      ["a_pos", 3, gl.SHORT, false, 0],
      ["a_along", 1, gl.SHORT, false, 6],
      ["a_normal", 3, gl.BYTE, true, 8],
      ["a_seed", 1, gl.UNSIGNED_BYTE, false, 12],
      ["a_top", 1, gl.SHORT, false, 14],
    ] as const) {
      const place = gl.getAttribLocation(program, name);
      if (place < 0) continue;
      gl.enableVertexAttribArray(place);
      gl.vertexAttribPointer(place, size, type, unit, VERTEX_BYTES, offset);
    }
    gl.bindVertexArray(null);
    return { vao, buffers: [vertices, indices], count: mesh.indices.length };
  };

  const open = () => {
    const tiles = (map?.getSource("openmaptiles") as { tiles?: string[] } | undefined)?.tiles?.[0];
    if (worker || !tiles || !program) return;
    worker = new Worker(new URL("./city.worker.ts", import.meta.url), { type: "module" });
    worker.postMessage({ url: tiles, route: trip });
    worker.onmessage = (e: MessageEvent<CityTile & { trip: number; mesh: Mesh | null }>) => {
      const k = key(e.data);
      if (e.data.trip !== tripId) return; // built for a route that has since changed
      asked.delete(k);
      // Only handed to the graphics card while drawing (see render): the map keeps track of
      // its WebGL state, and expects it to change only then.
      if (e.data.mesh) arrived.push([k, e.data.mesh]);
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
      const prog = gl.createProgram();
      for (const [type, source] of [
        [gl.VERTEX_SHADER, VERTEX],
        [gl.FRAGMENT_SHADER, FRAGMENT],
      ] as const) {
        const shader = gl.createShader(type);
        if (!shader) return;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(prog, shader);
      }
      gl.linkProgram(prog);
      if (gl.getProgramParameter(prog, gl.LINK_STATUS)) program = prog;
    },
    render(_, args) {
      if (!gl || !program || !map) return;
      // One a frame, so a busy stretch of city never costs a visible hitch.
      const next = arrived.shift();
      if (next && blocks.has(next[0])) blocks.set(next[0], build(next[1]));
      if (arrived.length) map.triggerRepaint();
      if (!visible) return;
      const main = args.defaultProjectionData.mainMatrix as ArrayLike<number>;
      const world = 2 ** CITY_ZOOM;
      const c = map.getCenter();
      const lat = (c.lat * Math.PI) / 180;
      const cx = (c.lng + 180) / 360;
      const cy = (1 - Math.log(Math.tan(Math.PI / 4 + lat / 2)) / Math.PI) / 2;
      const center = (main[3] ?? 0) * cx + (main[7] ?? 0) * cy + (main[15] ?? 1);
      const up = 1 / (40_075_016.686 * Math.cos(lat)); // one meter of height
      const show = Math.min(1, (performance.now() - risen) / 900);
      gl.useProgram(program);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.CULL_FACE);
      if (show < 1) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        map.triggerRepaint();
      } else gl.disable(gl.BLEND);
      gl.uniform1f(gl.getUniformLocation(program, "u_show"), show);
      gl.uniform1f(gl.getUniformLocation(program, "u_center"), center);
      const matrix = gl.getUniformLocation(program, "u_matrix");
      for (const [k, block] of blocks) {
        if (!block) continue;
        const [x = 0, y = 0] = k.split("/").map(Number);
        const s = 1 / world / 4096;
        const model = [s, 0, 0, 0, 0, s, 0, 0, 0, 0, up, 0, x / world, y / world, 0, 1];
        gl.uniformMatrix4fv(matrix, false, new Float32Array(multiply(main, model)));
        gl.bindVertexArray(block.vao);
        gl.drawElements(gl.TRIANGLES, block.count, gl.UNSIGNED_INT, 0);
      }
      gl.bindVertexArray(null);
    },
    onRemove() {
      this.stop();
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

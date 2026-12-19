// A little 3D train (or bus) for the fly-through, drawn by us straight into the map's own
// WebGL scene so it sits on the line, turns with it car by car, and passes behind buildings
// properly. It's a model, not a copy of a real car: bigger than life, in its line's color.

import type { CustomLayerInterface, Map as MapLibreMap } from "maplibre-gl";

type Position = [number, number];
export interface Car {
  at: Position;
  heading: number; // degrees clockwise from north
}

export interface VehicleLayer extends CustomLayerInterface {
  /** Put the cars here, front one first; an empty list hides them. */
  place(cars: Car[], color: string, bus: boolean): void;
}

// Meters. About three times life size, or it would be a few pixels long from up here.
const LENGTH = 50;
const WIDTH = 15;
const HEIGHT = 15;
export const CAR_GAP_M = LENGTH + 4;

// Per vertex: position, normal, kind (what it's made of).
const SHELL = 0;
const DARK = 1;
const GLASS = 2;
const HEADLIGHT = 3;
const TAILLIGHT = 4;
const UNIT = 5; // air conditioning on the roof

function box(out: number[], x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, kind: number) {
  const face = (n: number[], a: number[], b: number[], c: number[], d: number[]) => {
    for (const p of [a, b, c, a, c, d]) out.push(...p, ...n, kind);
  };
  face([0, 0, 1], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  face([1, 0, 0], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
  face([-1, 0, 0], [x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]);
  face([0, 1, 0], [x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]);
  face([0, -1, 0], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
}

/** One car, nose toward +x: a rounded metal shell, lit windows, and lamps on its free ends. */
function car(front: boolean, back: boolean): Float32Array {
  const v: number[] = [];
  const L = LENGTH / 2;
  const W = WIDTH / 2;
  // The shell's outline from one side over the roof to the other: y, z, normal y, normal z.
  type Edge = [number, number, number, number];
  const R = 4.5;
  const side: Edge[] = [
    [W, 2.6, 1, 0],
    [W, HEIGHT - R, 1, 0],
  ];
  for (let i = 1; i <= 5; i++) {
    const a = (i / 5) * (Math.PI / 2) * 0.92;
    side.push([W - R + Math.cos(a) * R, HEIGHT - R + Math.sin(a) * R, Math.cos(a), Math.sin(a)]);
  }
  const outline = [...side, ...[...side].reverse().map(([y, z, ny, nz]): Edge => [-y, z, -ny, nz])];
  const tri = (pts: number[][], normals: number[][], kind: number) =>
    pts.forEach((p, i) => v.push(...p, ...(normals[i] as number[]), kind));
  for (let i = 1; i < outline.length; i++) {
    const [y0, z0, b0, c0] = outline[i - 1] as Edge;
    const [y1, z1, b1, c1] = outline[i] as Edge;
    const a = [-L, y0, z0];
    const b = [L, y0, z0];
    const c = [L, y1, z1];
    const d = [-L, y1, z1];
    const n0 = [0, b0, c0];
    const n1 = [0, b1, c1];
    tri([a, b, c, a, c, d], [n0, n0, n1, n0, n1, n1], SHELL);
    for (const x of [-L, L]) {
      const out = [Math.sign(x), 0, 0];
      tri(
        [
          [x, 0, 7],
          [x, y0, z0],
          [x, y1, z1],
        ],
        [out, out, out],
        SHELL,
      ); // the ends
    }
  }
  box(v, -L + 2, L - 2, -W + 1.6, W - 1.6, 0.4, 2.7, DARK); // wheels and shadow under it
  if (!back) box(v, -L - 4, -L, -2.6, 2.6, 3, 11, DARK); // the bellows to the car behind
  const doors = 4;
  const step = (LENGTH - 4) / doors;
  for (let i = 0; i < doors; i++) {
    const x = -L + 2 + i * step;
    box(v, x + 0.9, x + step - 4.2, -W - 0.12, W + 0.12, 6.6, 10, GLASS); // a wide window...
    box(v, x + step - 3.2, x + step - 0.6, -W - 0.12, W + 0.12, 4, 10.2, GLASS); // ...and a door
  }
  for (const x of [-L * 0.55, L * 0.55]) box(v, x - 6, x + 6, -2.8, 2.8, HEIGHT - 0.6, HEIGHT + 0.9, UNIT);
  for (const [on, s] of [
    [front, 1],
    [back, -1],
  ] as const) {
    if (!on) continue;
    const [x0, x1] = s > 0 ? [L, L + 0.3] : [-L - 0.3, -L];
    const [l0, l1] = s > 0 ? [L, L + 0.7] : [-L - 0.7, -L];
    box(v, x0, x1, -W + 1.8, W - 1.8, 7.2, 11.4, GLASS);
    for (const y of [-W + 1.3, W - 4.1]) box(v, l0, l1, y, y + 2.8, 3.8, 5.8, s > 0 ? HEADLIGHT : TAILLIGHT);
  }
  return new Float32Array(v);
}

const VERTEX = `#version 300 es
in vec3 a_pos; in vec3 a_normal; in float a_kind;
uniform mat4 u_matrix; uniform vec2 u_turn;
out vec3 v_normal; flat out int v_kind; out vec3 v_at;
void main() {
  v_normal = vec3(a_normal.x * u_turn.x - a_normal.y * u_turn.y, a_normal.x * u_turn.y + a_normal.y * u_turn.x, a_normal.z);
  v_kind = int(a_kind + 0.5);
  v_at = a_pos;
  gl_Position = u_matrix * vec4(a_pos, 1.0);
}`;
const FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_normal; flat in int v_kind; in vec3 v_at;
uniform vec3 u_color; uniform vec3 u_eye; out vec4 color;
// The sky a shiny surface would mirror: dark street below, a sunset band in the west, dusk above.
vec3 sky(vec3 d) {
  float west = 0.5 + 0.5 * dot(normalize(d.xy + vec2(1e-4)), normalize(vec2(-0.9, -0.35)));
  vec3 band = mix(vec3(0.34, 0.28, 0.46), vec3(1.0, 0.60, 0.40), west * west);
  vec3 up = mix(band, vec3(0.20, 0.25, 0.48), smoothstep(0.05, 0.85, d.z));
  return mix(vec3(0.07, 0.07, 0.13), up, smoothstep(-0.12, 0.06, d.z));
}
void main() {
  vec3 n = normalize(v_normal);
  vec3 seen = sky(reflect(-u_eye, n));
  float light = 0.45 + 0.55 * max(0.0, dot(n, normalize(vec3(-0.5, -0.25, 0.75))));
  vec3 c;
  if (v_kind == 0) {
    // Brushed metal, with the line's color as a broad band low on the sides and along the eaves.
    float detail = 1.0 - smoothstep(0.4, 1.4, fwidth(v_at.x));
    float rib = 1.0 - 0.16 * detail * step(0.82, fract(v_at.x / 2.6)) * smoothstep(12.0, 13.0, v_at.z);
    vec3 metal = (vec3(0.30, 0.33, 0.41) * light + seen * 0.52) * rib;
    float band = smoothstep(2.9, 3.1, v_at.z) - smoothstep(6.0, 6.2, v_at.z)
               + smoothstep(10.6, 10.8, v_at.z) - smoothstep(12.2, 12.4, v_at.z);
    float ends = step(0.9, abs(n.x));
    c = mix(metal, u_color * (0.50 + 0.65 * light) + seen * 0.16, clamp(band + ends, 0.0, 1.0));
  } else if (v_kind == 2) c = mix(vec3(1.0, 0.80, 0.50), vec3(1.0, 0.93, 0.76), smoothstep(5.0, 10.0, v_at.z));
  else if (v_kind == 3) c = vec3(1.0, 0.99, 0.94);
  else if (v_kind == 4) c = vec3(1.0, 0.16, 0.12);
  else if (v_kind == 5) c = vec3(0.16, 0.18, 0.25) * (0.6 + light) + seen * 0.14;
  else c = vec3(0.035, 0.04, 0.06);
  color = vec4(c, 1.0);
}`;

// The light a train throws on the ground: its windows on both sides, its headlights ahead and
// its red lamps behind. One flat quad a car, added to the street.
const BEAM_M = 190;
const GLOW_VERTEX = `#version 300 es
in vec2 a_at; uniform mat4 u_matrix; uniform vec4 u_box; out vec2 v_at;
void main() { v_at = mix(u_box.xy, u_box.zw, a_at); gl_Position = u_matrix * vec4(v_at, 0.5, 1.0); }`;
const GLOW_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_at; uniform vec3 u_color; uniform vec2 u_ends; out vec4 color;
void main() {
  float past = max(0.0, abs(v_at.x) - ${(LENGTH / 2).toFixed(1)});
  float side = max(0.0, abs(v_at.y) - ${(WIDTH / 2).toFixed(1)});
  float spill = exp(-side / 8.0 - past * past / 14.0);
  vec3 c = (vec3(1.0, 0.58, 0.24) * 0.26 + u_color * 0.16) * spill;
  float x = v_at.x - ${(LENGTH / 2).toFixed(1)};
  if (u_ends.x > 0.5 && x > 0.0) {
    float w = 8.0 + x * 0.20;
    c += vec3(1.0, 0.92, 0.74) * exp(-x / 85.0 - v_at.y * v_at.y / (w * w)) * 0.95
       * (1.0 - smoothstep(120.0, ${BEAM_M.toFixed(1)}, x));
  }
  float b = -v_at.x - ${(LENGTH / 2).toFixed(1)};
  if (u_ends.y > 0.5 && b > -1.0) c += vec3(1.0, 0.12, 0.08) * exp(-b * b / 130.0 - v_at.y * v_at.y / 80.0) * 0.6;
  color = vec4(c, 0.0);
}`;

/** a * b for column-major 4x4 matrices, in full precision. */
export function multiply(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out: number[] = [];
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let n = 0;
      for (let k = 0; k < 4; k++) n += (a[k * 4 + r] ?? 0) * (b[c * 4 + k] ?? 0);
      out.push(n);
    }
  return out;
}

const EARTH_M = 40_075_016.686;

interface Shape {
  vao: WebGLVertexArrayObject;
  count: number;
}

/** `size` scales it up for a map seen from higher; `lights` lights the ground around it. */
export function vehicleLayer(id: string, size = 1, lights = false): VehicleLayer {
  let cars: Car[] = [];
  let rgb: [number, number, number] = [1, 1, 1];
  let single = false;
  let map: MapLibreMap | null = null;
  let program: WebGLProgram | null = null;
  let nose: Shape | null = null;
  let middle: Shape | null = null;
  let rear: Shape | null = null;
  let alone: Shape | null = null; // a bus: one car with both ends
  let glow: { program: WebGLProgram; vao: WebGLVertexArrayObject } | null = null;

  const link = (gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram | null => {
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
    console.warn("vehicle:", gl.getProgramInfoLog(prog)); // no vehicle; the flight goes on
    return null;
  };

  const mesh = (gl: WebGL2RenderingContext, prog: WebGLProgram, data: Float32Array) => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    for (const [name, size, offset] of [
      ["a_pos", 3, 0],
      ["a_normal", 3, 12],
      ["a_kind", 1, 24],
    ] as const) {
      const at = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, size, gl.FLOAT, false, 28, offset);
    }
    gl.bindVertexArray(null);
    return { vao, count: data.length / 7 };
  };

  return {
    id,
    type: "custom",
    renderingMode: "3d",
    onAdd(m, context) {
      map = m;
      const gl = context as WebGL2RenderingContext;
      const prog = link(gl, VERTEX, FRAGMENT);
      if (!prog) return;
      program = prog;
      nose = mesh(gl, prog, car(true, false));
      middle = mesh(gl, prog, car(false, false));
      rear = mesh(gl, prog, car(false, true));
      alone = mesh(gl, prog, car(true, true));
      const light = lights ? link(gl, GLOW_VERTEX, GLOW_FRAGMENT) : null;
      if (!light) return;
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
      const at = gl.getAttribLocation(light, "a_at");
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      glow = { program: light, vao };
    },
    render(context, args) {
      if (!program || !cars.length) return;
      const gl = context as WebGL2RenderingContext;
      const main = args.defaultProjectionData.mainMatrix as ArrayLike<number>;
      const last = cars.length - 1;
      const placed = cars.map((c) => {
        // Mercator position (0..1, y down) and how much of it one meter is at this latitude.
        const lat = (c.at[1] * Math.PI) / 180;
        const x = (c.at[0] + 180) / 360;
        const y = (1 - Math.log(Math.tan(Math.PI / 4 + lat / 2)) / Math.PI) / 2;
        const s = size / (EARTH_M * Math.cos(lat));
        const turn = ((90 - c.heading) * Math.PI) / 180; // counterclockwise from east
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);
        const long = single ? 0.8 : 1; // a bus is a shorter car
        // Multiplied here in full precision: on the graphics card, positions this fine
        // against the whole world would jump around by a meter or two.
        // prettier-ignore
        const model = [
          cos * s * long, -sin * s * long, 0, 0,
          -sin * s, -cos * s, 0, 0,
          0, 0, s, 0,
          x, y, 0, 1,
        ];
        return { matrix: new Float32Array(multiply(main, model)), cos, sin };
      });
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.disable(gl.CULL_FACE);
      if (glow) {
        const light = glow.program;
        const at = (name: string) => gl.getUniformLocation(light, name);
        gl.useProgram(light);
        gl.depthMask(false);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.uniform3f(at("u_color"), ...rgb);
        gl.bindVertexArray(glow.vao);
        placed.forEach(({ matrix }, i) => {
          const L = LENGTH / 2;
          gl.uniformMatrix4fv(at("u_matrix"), false, matrix);
          gl.uniform2f(at("u_ends"), i === 0 ? 1 : 0, i === last ? 1 : 0);
          gl.uniform4f(at("u_box"), -L - 30, -44, i === 0 ? L + BEAM_M : L + 24, 44);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        });
      }
      gl.useProgram(program);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.uniform3f(gl.getUniformLocation(program, "u_color"), ...rgb);
      // Toward the camera, in meters east, north and up: what the metal mirrors depends on it.
      const bearing = ((map?.getBearing() ?? 0) * Math.PI) / 180;
      const pitch = ((map?.getPitch() ?? 0) * Math.PI) / 180;
      const flat = Math.sin(pitch);
      gl.uniform3f(
        gl.getUniformLocation(program, "u_eye"),
        -Math.sin(bearing) * flat,
        -Math.cos(bearing) * flat,
        Math.cos(pitch),
      );
      placed.forEach(({ matrix, cos, sin }, i) => {
        const shape = last === 0 ? alone : i === 0 ? nose : i === last ? rear : middle;
        if (!shape || !program) return;
        gl.uniformMatrix4fv(gl.getUniformLocation(program, "u_matrix"), false, matrix);
        gl.uniform2f(gl.getUniformLocation(program, "u_turn"), cos, sin);
        gl.bindVertexArray(shape.vao);
        gl.drawArrays(gl.TRIANGLES, 0, shape.count);
      });
      gl.bindVertexArray(null);
    },
    onRemove() {
      glow = null;
      program = null; // the map's own context goes with it
    },
    place(next, color, bus) {
      cars = next;
      single = bus;
      const hex = /^#?([0-9a-f]{6})$/i.exec(color)?.[1] ?? "2f80ff";
      rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
      map?.triggerRepaint();
    },
  };
}

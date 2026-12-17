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

// Per vertex: position, normal, kind (how to color it), glow.
const BODY = 0;
const TRIM = 1;
const GLASS = 2;
const LAMP = 3;
const ROOF = 4;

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

/** One car, nose toward +x: skirt, body, a band of lit windows, a stripe, a rounded roof. */
function car(front: boolean): Float32Array {
  const v: number[] = [];
  const L = LENGTH / 2;
  const W = WIDTH / 2;
  box(v, -L + 2, L - 2, -W + 2, W - 2, 0.5, 3, GLASS + 10); // wheels and shadow under it
  box(v, -L, L, -W, W, 3, 7, BODY);
  box(v, -L + 0.4, L - 0.4, -W + 0.4, W - 0.4, 7, 11, GLASS + 10); // dark between the windows
  const n = 6;
  const step = (LENGTH - 4) / n;
  for (let i = 0; i < n; i++) {
    const x = -L + 2 + i * step;
    box(v, x + 0.8, x + step - 0.8, -W, W, 7.3, 10.7, GLASS);
  }
  box(v, -L, L, -W, W, 11, 12.6, TRIM);
  box(v, -L + 1, L - 1, -W + 1.4, W - 1.4, 12.6, HEIGHT - 0.8, ROOF);
  box(v, -L + 3, L - 3, -W + 3.4, W - 3.4, HEIGHT - 0.8, HEIGHT, ROOF);
  if (front) {
    box(v, L, L + 0.3, -W + 1.5, W - 1.5, 7, 11, GLASS);
    box(v, L, L + 0.6, -W + 1.2, -W + 4, 4, 6, LAMP);
    box(v, L, L + 0.6, W - 4, W - 1.2, 4, 6, LAMP);
  }
  return new Float32Array(v);
}

const VERTEX = `#version 300 es
in vec3 a_pos; in vec3 a_normal; in float a_kind;
uniform mat4 u_matrix; uniform vec2 u_turn;
out vec3 v_normal; flat out int v_kind; out float v_up;
void main() {
  v_normal = vec3(a_normal.x * u_turn.x - a_normal.y * u_turn.y, a_normal.x * u_turn.y + a_normal.y * u_turn.x, a_normal.z);
  v_kind = int(a_kind + 0.5);
  v_up = a_pos.z;
  gl_Position = u_matrix * vec4(a_pos, 1.0);
}`;
const FRAGMENT = `#version 300 es
precision mediump float;
in vec3 v_normal; flat in int v_kind; in float v_up;
uniform vec3 u_color; out vec4 color;
void main() {
  float sun = max(0.0, dot(normalize(v_normal), normalize(vec3(-0.5, -0.45, 0.75))));
  float light = 0.5 + 0.62 * sun;
  vec3 c;
  if (v_kind == 0) c = u_color * light;
  else if (v_kind == 1) c = mix(u_color, vec3(1.0), 0.18) * light;
  else if (v_kind == 2) c = vec3(1.0, 0.9, 0.66) * (0.92 + 0.08 * sun);
  else if (v_kind == 3) c = vec3(1.0, 0.99, 0.94);
  else if (v_kind == 4) c = mix(vec3(0.86, 0.89, 0.94), u_color, 0.12) * (0.55 + 0.5 * sun);
  else c = vec3(0.07, 0.08, 0.11) * light;
  color = vec4(c, 1.0);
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

/** `size` scales it up for a map seen from higher. */
export function vehicleLayer(id: string, size = 1): VehicleLayer {
  let cars: Car[] = [];
  let rgb: [number, number, number] = [1, 1, 1];
  let single = false;
  let map: MapLibreMap | null = null;
  let program: WebGLProgram | null = null;
  let nose: Shape | null = null;
  let middle: Shape | null = null;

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
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return; // no vehicle; the flight goes on
      program = prog;
      nose = mesh(gl, prog, car(true));
      middle = mesh(gl, prog, car(false));
    },
    render(context, args) {
      if (!program || !cars.length) return;
      const gl = context as WebGL2RenderingContext;
      const main = args.defaultProjectionData.mainMatrix as ArrayLike<number>;
      gl.useProgram(program);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.uniform3f(gl.getUniformLocation(program, "u_color"), ...rgb);
      cars.forEach((c, i) => {
        const shape = i === 0 ? nose : middle;
        if (!shape || !program) return;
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
        const model = [
          cos * s * long, -sin * s * long, 0, 0,
          -sin * s, -cos * s, 0, 0,
          0, 0, s, 0,
          x, y, 0, 1,
        ]; // prettier-ignore
        gl.uniformMatrix4fv(gl.getUniformLocation(program, "u_matrix"), false, new Float32Array(multiply(main, model)));
        gl.uniform2f(gl.getUniformLocation(program, "u_turn"), cos, sin);
        gl.bindVertexArray(shape.vao);
        gl.drawArrays(gl.TRIANGLES, 0, shape.count);
      });
      gl.bindVertexArray(null);
    },
    onRemove() {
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

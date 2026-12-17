// A small walking map drawn as SVG from the app's own station coordinates: you, the
// station to walk to, other stations nearby, distance rings and north. No map tiles,
// so it works offline. With a compass it turns so "up" is the way you're facing.

const SVG = "http://www.w3.org/2000/svg";
const W = 320;
const H = 220;
const CX = W / 2;
const CY = H / 2;
const R = 92; // pixels from the center to the edge of the drawn area
const MAX_LABELS = 6; // more than this and the names pile on top of each other
let uid = 0; // gradient ids must be unique on the page

export interface Place {
  name: string;
  lat: number;
  lon: number;
}

function el<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  ...children: (SVGElement | string)[]
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  for (const c of children) node.append(c);
  return node;
}

/** Meters east and south of `origin` (flat-earth projection; fine over a few km). */
export function project(
  origin: Place | { lat: number; lon: number },
  p: { lat: number; lon: number },
): [number, number] {
  const x = (p.lon - origin.lon) * Math.cos((origin.lat * Math.PI) / 180) * 111_320;
  const y = -(p.lat - origin.lat) * 110_540;
  return [x, y];
}

const FT = 3.28084; // feet in a meter
const FT_STEPS = [250, 500, 1000, 1320, 2640, 5280]; // feet, then a quarter, half and whole mile
const stepLabel = (m: number): string => {
  const ft = Math.round(m * FT);
  return ft <= 1000 ? `${ft} ft` : `${ft / 5280} mi`;
};

/** The ring spacing that fits about two or three rings inside `radiusM`. */
export function ringStep(radiusM: number): number {
  return (FT_STEPS.find((ft) => radiusM * FT < ft * 3.5) ?? 10560) / FT;
}

export interface WalkMap {
  svg: SVGSVGElement;
  update(here: { lat: number; lon: number }, heading: number | null): void;
}

/**
 * `start` is "you" (a live position) or, for a transfer, the station you start from.
 * The scale is fixed from the starting distance so the station visibly gets closer.
 */
export function walkMap(target: Place, start: { lat: number; lon: number }, others: Place[], live: boolean): WalkMap {
  const [tx0, ty0] = project(start, target);
  const radiusM = Math.max(250, Math.hypot(tx0, ty0) * 1.25);
  const px = R / radiusM; // pixels per meter
  const step = ringStep(radiusM);

  const svg = el("svg", {
    viewBox: `0 0 ${W} ${H}`,
    class: "walk-map",
    role: "img",
    "aria-label": `Map: ${target.name} and nearby stations`,
  });
  const id = `wm${++uid}`;
  // Glow, the radar sweep's fading wedge, and a fine grid: all drawn, no images.
  const defs = el(
    "defs",
    {},
    el(
      "radialGradient",
      { id: `${id}-bg`, cx: "50%", cy: "50%", r: "70%" },
      el("stop", { offset: "0", "stop-color": "var(--wm-core)" }),
      el("stop", { offset: "1", "stop-color": "var(--wm-edge)" }),
    ),
    el(
      "linearGradient",
      { id: `${id}-sweep`, x1: "0", y1: "0", x2: "1", y2: "0" },
      el("stop", { offset: "0", "stop-color": "var(--wm-neon)", "stop-opacity": "0" }),
      el("stop", { offset: "1", "stop-color": "var(--wm-neon)", "stop-opacity": "0.35" }),
    ),
    el(
      "pattern",
      { id: `${id}-grid`, width: 16, height: 16, patternUnits: "userSpaceOnUse" },
      el("path", { d: "M16 0H0V16", class: "wm-grid-line" }),
    ),
    el(
      "filter",
      { id: `${id}-glow`, x: "-50%", y: "-50%", width: "200%", height: "200%" },
      el("feGaussianBlur", { stdDeviation: "3", result: "b" }),
      el("feMerge", {}, el("feMergeNode", { in: "b" }), el("feMergeNode", { in: "SourceGraphic" })),
    ),
  );
  // A wedge from the center to past the corners, turning like a radar.
  const reach = Math.hypot(CX, CY) + 10;
  const a = (40 * Math.PI) / 180;
  const sweep = el(
    "g",
    { class: "wm-sweep" },
    el("path", {
      d: `M${CX} ${CY} L${CX + reach} ${CY} A${reach} ${reach} 0 0 0 ${CX + reach * Math.cos(a)} ${CY - reach * Math.sin(a)} Z`,
      fill: `url(#${id}-sweep)`,
    }),
    el("line", { class: "wm-sweep-edge", x1: CX, y1: CY, x2: CX + reach, y2: CY }),
  );
  const world = el("g", { class: "wm-world" });
  const rings = el("g", { class: "wm-rings" });
  for (let m = step; m <= radiusM * 1.6; m += step) {
    rings.append(el("circle", { cx: CX, cy: CY, r: m * px }));
  }
  const stations = el("g", { class: "wm-stations" });
  const pathGlow = el("line", { class: "wm-path-glow", x1: CX, y1: CY, x2: CX, y2: CY, filter: `url(#${id}-glow)` });
  const path = el("line", { class: "wm-path", x1: CX, y1: CY, x2: CX, y2: CY });
  const goal = el("g", { class: "wm-goal" });
  const goalLabel = el("text", { class: "wm-goal-label", y: -16, "text-anchor": "middle" }, target.name);
  goal.append(
    el("circle", { class: "wm-ping", r: 10 }),
    el("circle", { class: "wm-ping wm-ping-2", r: 10 }),
    el("circle", { class: "wm-goal-halo", r: 14 }),
    el("circle", { class: "wm-goal-dot", r: 7, filter: `url(#${id}-glow)` }),
    goalLabel,
  );
  world.append(rings, stations, pathGlow, path, goal);

  const me = el("g", { class: live ? "wm-me" : "wm-me wm-me-station", transform: `translate(${CX} ${CY})` });
  const cone = el("path", { class: "wm-cone", d: "M0 0 L-22 -46 A50 50 0 0 1 22 -46 Z" });
  me.append(
    cone,
    el("circle", { class: "wm-me-pulse", r: 9 }),
    el("circle", { class: "wm-me-dot", r: live ? 8 : 7, filter: `url(#${id}-glow)` }),
  );
  const north = el("g", { class: "wm-north", transform: `translate(${W - 24} 24)` });
  north.append(
    el("circle", { r: 14 }),
    el("path", { d: "M0 -10 L5 4 L0 1 L-5 4 Z" }),
    el("text", { y: 22, "text-anchor": "middle" }, "N"),
  );
  const scale = el(
    "g",
    { class: "wm-scale", transform: `translate(14 ${H - 14})` },
    el("line", { x1: 0, y1: 0, x2: step * px, y2: 0 }),
    el("text", { x: step * px + 6, y: 4 }, stepLabel(step)),
  );
  svg.append(
    defs,
    el("rect", { class: "wm-bg", width: W, height: H, rx: 14, fill: `url(#${id}-bg)` }),
    el("rect", { class: "wm-grid", width: W, height: H, rx: 14, fill: `url(#${id}-grid)` }),
    sweep,
    world,
    me,
    north,
    scale,
  );

  const update = (here: { lat: number; lon: number }, heading: number | null) => {
    const rot = heading === null ? 0 : -heading;
    world.setAttribute("transform", `rotate(${rot} ${CX} ${CY})`);
    north.querySelector("path")?.setAttribute("transform", `rotate(${rot})`);
    cone.style.display = heading === null ? "none" : "";
    const at = (p: { lat: number; lon: number }): [number, number] => {
      const [x, y] = project(here, p);
      return [CX + x * px, CY + y * px];
    };
    const [gx, gy] = at(target);
    goal.setAttribute("transform", `translate(${gx} ${gy})`);
    // Labels stay upright, and go on the side of the dot away from you so they never cover it.
    const screenY = (gx - CX) * Math.sin((rot * Math.PI) / 180) + (gy - CY) * Math.cos((rot * Math.PI) / 180);
    goalLabel.setAttribute("y", screenY > 0 ? "26" : "-16");
    goalLabel.setAttribute("transform", `rotate(${-rot})`);
    for (const line of [path, pathGlow]) {
      line.setAttribute("x2", String(gx));
      line.setAttribute("y2", String(gy));
    }

    stations.replaceChildren();
    // Nearest first; only the closest few get names, the rest are just dots.
    const shown = others
      .map((s) => ({ s, xy: at(s) }))
      .map((o) => ({ ...o, d: Math.hypot(o.xy[0] - CX, o.xy[1] - CY) }))
      .filter((o) => o.d <= Math.hypot(CX, CY))
      .sort((p, q) => p.d - q.d);
    shown.forEach(({ s, xy: [sx, sy] }, i) => {
      stations.append(
        el(
          "g",
          { transform: `translate(${sx} ${sy})` },
          el("circle", { r: 3.5 }),
          i < MAX_LABELS ? el("text", { y: 13, "text-anchor": "middle", transform: `rotate(${-rot})` }, s.name) : "",
        ),
      );
    });
  };
  update(start, null);
  return { svg, update };
}

// A small walking map drawn as SVG from the app's own station coordinates: you, the
// station to walk to, other stations nearby, distance rings and north. No map tiles,
// so it works offline. With a compass it turns so "up" is the way you're facing.

const SVG = "http://www.w3.org/2000/svg";
const W = 320;
const H = 220;
const CX = W / 2;
const CY = H / 2;
const R = 92; // pixels from the center to the edge of the drawn area
const RING_STEPS = [25, 50, 100, 200, 300, 500, 1000, 2000];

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

/** The ring spacing that fits about two or three rings inside `radiusM`. */
export function ringStep(radiusM: number): number {
  return RING_STEPS.find((s) => radiusM / s <= 3) ?? 2000;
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
  const world = el("g", { class: "wm-world" });
  const rings = el("g", { class: "wm-rings" });
  for (let m = step; m <= radiusM * 1.6; m += step) {
    rings.append(el("circle", { cx: CX, cy: CY, r: m * px }));
  }
  const stations = el("g", { class: "wm-stations" });
  const path = el("line", { class: "wm-path", x1: CX, y1: CY, x2: CX, y2: CY });
  const goal = el("g", { class: "wm-goal" });
  const goalLabel = el("text", { class: "wm-goal-label", y: -16, "text-anchor": "middle" }, target.name);
  goal.append(el("circle", { class: "wm-goal-halo", r: 16 }), el("circle", { class: "wm-goal-dot", r: 8 }), goalLabel);
  world.append(rings, stations, path, goal);

  const me = el("g", { class: live ? "wm-me" : "wm-me wm-me-station", transform: `translate(${CX} ${CY})` });
  const cone = el("path", { class: "wm-cone", d: "M0 0 L-22 -46 A50 50 0 0 1 22 -46 Z" });
  me.append(cone, el("circle", { class: "wm-me-dot", r: live ? 8 : 7 }));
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
    el("text", { x: step * px + 6, y: 4 }, step >= 1000 ? `${step / 1000} km` : `${step} m`),
  );
  svg.append(el("rect", { class: "wm-bg", width: W, height: H, rx: 14 }), world, me, north, scale);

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
    path.setAttribute("x2", String(gx));
    path.setAttribute("y2", String(gy));

    stations.replaceChildren();
    for (const s of others) {
      const [sx, sy] = at(s);
      if (Math.hypot(sx - CX, sy - CY) > Math.hypot(CX, CY)) continue; // off the map
      stations.append(
        el(
          "g",
          { transform: `translate(${sx} ${sy})` },
          el("circle", { r: 4 }),
          el("text", { y: 14, "text-anchor": "middle", transform: `rotate(${-rot})` }, s.name),
        ),
      );
    }
  };
  update(start, null);
  return { svg, update };
}

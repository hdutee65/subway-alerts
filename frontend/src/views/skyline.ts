// Our own little New York, drawn: a skyline under the sky as it is outside right now (from
// the sun's real position), with an elevated train running through it. The train is the
// message: it runs when service is good, crawls when there are delays and stands at a red
// signal when a line is suspended. At the end of a trip it pulls in and stops for you.

import { h } from "../dom";

export type Sky = "night" | "dawn" | "day" | "dusk";

/** What the sky over New York looks like at this moment. */
export function skyAt(date: Date): Sky {
  const day = (date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 0)) / 86_400_000;
  const tilt = ((-23.44 * Math.PI) / 180) * Math.cos((2 * Math.PI * (day + 10)) / 365.25);
  const hours = date.getUTCHours() + date.getUTCMinutes() / 60 - 73.98 / 15; // sun time
  const turn = ((((hours - 12 + 36) % 24) - 12) * 15 * Math.PI) / 180; // 0 at noon
  const lat = (40.75 * Math.PI) / 180;
  const up =
    (Math.asin(Math.sin(lat) * Math.sin(tilt) + Math.cos(lat) * Math.cos(tilt) * Math.cos(turn)) * 180) / Math.PI;
  if (up > 8) return "day";
  if (up < -7) return "night";
  return turn < 0 ? "dawn" : "dusk";
}

export type Service = "running" | "slow" | "stopped" | "arrived";

const W = 400;
const H = 130;
const TRACK = 112;

/** Always the same city: a fixed run of numbers, not a new skyline on every visit. */
function numbers(seed: number): () => number {
  let n = seed;
  return () => (n = (n * 16807) % 2147483647) / 2147483647;
}

function towers(seed: number, low: number, high: number, wide: number, windows: boolean): string {
  const next = numbers(seed);
  let path = `M0 ${H}`;
  let lit = "";
  for (let x = 0; x < W;) {
    const w = wide * (0.6 + next() * 0.8);
    const middle = 1 - Math.abs(x / W - 0.62) * 1.5; // taller toward midtown
    const top = H - (low + (high - low) * next() * Math.max(0.25, middle));
    path += `V${top.toFixed(1)}`;
    const roof = next();
    if (roof > 0.86)
      path += `h${(w * 0.42).toFixed(1)}v-9h1v-12h1v12h1v9H${(x + w).toFixed(1)}`; // a spire
    else if (roof > 0.68)
      path += `h${(w * 0.25).toFixed(1)}v-5h${(w * 0.5).toFixed(1)}v5H${(x + w).toFixed(1)}`; // a setback
    else path += `H${(x + w).toFixed(1)}`;
    if (windows)
      for (let wy = top + 5; wy < TRACK - 6; wy += 6)
        for (let wx = x + 3.5; wx < x + w - 4; wx += 5)
          if (next() > 0.62) lit += `M${wx.toFixed(1)} ${wy.toFixed(1)}h2v2.6h-2z`;
    x += w;
  }
  path += `V${H}Z`;
  return windows
    ? `<path class="sky-near" d="${path}"/><path class="sky-lit" d="${lit}"/>`
    : `<path class="sky-far" d="${path}"/>`;
}

const car = (x: number, nose: boolean) => {
  const panes = [4, 12, 20, 28].map((p) => `<rect x="${x + p}" y="3" width="5.5" height="4" rx=".8"/>`).join("");
  return (
    `<path class="sky-car" d="M${x} 1h${nose ? 33 : 37}${nose ? "q4 0 4 5" : ""}V12H${x}z"/>` +
    `<g class="sky-pane">${panes}</g>`
  );
};

let city = "";
const drawn = () =>
  (city ||=
    '<circle class="sky-orb" cx="282" cy="47" r="10"/>' +
    '<path class="sky-stars" d="M30 18h1.4M74 34h1.2M118 14h1.6M163 28h1.2M214 12h1.4M259 31h1.2M371 15h1.5M352 44h1.2M18 48h1.2M140 46h1.2"/>' +
    towers(71, 40, 112, 21, false) +
    towers(29, 34, 92, 25, true));

/** The scene, as a backdrop: the words over it say the same thing for everyone. */
export function skyline(service: Service, color: string, now = new Date()): HTMLElement {
  const box = h("div", { class: `skyline sky-${skyAt(now)} is-${service}`, "aria-hidden": "true" });
  box.style.setProperty("--train", color);
  const posts = Array.from({ length: 14 }, (_, i) => `M${i * 30 + 6} ${TRACK + 3}V${H}`).join("");
  box.innerHTML =
    `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMax slice">${drawn()}` +
    `<path class="sky-posts" d="${posts}"/><path class="sky-track" d="M0 ${TRACK + 1.5}H${W}"/>` +
    `<g class="sky-signal"><path d="M302 ${TRACK}v-15"/><circle cx="302" cy="${TRACK - 17}" r="3.4"/></g>` +
    `<g transform="translate(0 ${TRACK - 12.5})"><g class="sky-train">${car(0, false)}${car(39, false)}${car(78, true)}</g></g></svg>`;
  return box;
}

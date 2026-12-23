import { icon } from "./icons";
import type { RouteInfo } from "./api";
import { h } from "./dom";
import { splitBullets } from "./format";

// Fallback colours so bullets render before /api/stations has loaded.
const FALLBACK: Record<string, string> = {
  "1": "#EE352E",
  "2": "#EE352E",
  "3": "#EE352E",
  "4": "#00933C",
  "5": "#00933C",
  "6": "#00933C",
  "7": "#B933AD",
  A: "#0062CF",
  C: "#0062CF",
  E: "#0062CF",
  B: "#EB6800",
  D: "#EB6800",
  F: "#EB6800",
  M: "#EB6800",
  G: "#799534",
  J: "#8E5C33",
  Z: "#8E5C33",
  L: "#7C858C",
  N: "#F6BC26",
  Q: "#F6BC26",
  R: "#F6BC26",
  W: "#F6BC26",
  GS: "#7C858C",
  FS: "#7C858C",
  H: "#7C858C",
  SI: "#08179C",
};
const DARK_TEXT = new Set(["N", "Q", "R", "W"]);

let routes: Record<string, RouteInfo> = {};

/** Lines outside our own network (Metro-North, Boston, London...): the server marks their ids,
 * which nobody should read; their names come with each answer (see learnLines in api.ts). */
export const isElsewhere = (route: string): boolean => route.startsWith("x:");

export function setRoutes(r: Record<string, RouteInfo>): void {
  routes = { ...routes, ...r };
}

/** LIRR branches are routes "LI1".."LI13" (see backend/scripts/build_lirr.py). */
export const isLirr = (route: string): boolean => /^LI\d+$/.test(route);

/** Buses go by their name: "B62", "Bx12", "M15-SBS", "SIM1", NICE's "n6" (build_buses.py). */
export const isBus = (route: string): boolean => /^(B|BX|BM|BXM|M|Q|QM|S|SIM|X|N)\d/i.test(route);

export function routeColor(route: string): string {
  return routes[route]?.color ?? FALLBACK[route] ?? (isLirr(route) ? "#4D5357" : isBus(route) ? "#0039A6" : "#7C858C");
}

/** "bus", "train", "tram", "ferry": what to call the thing you ride. */
export function vehicleOf(route: string): string {
  return routes[route]?.vehicle ?? (isBus(route) ? "bus" : "train");
}

export function routeLabel(route: string): string {
  if (isElsewhere(route)) return routes[route]?.label ?? route.slice(route.lastIndexOf("_") + 1).replace(/^x:/, "");
  if (isLirr(route)) return "LIRR";
  return route === "GS" || route === "FS" || route === "H" ? "S" : route === "SI" ? "SIR" : route;
}

export function routeName(route: string): string {
  return routes[route]?.name ?? route;
}

export function bullet(route: string, size: "sm" | "md" | "lg" = "md"): HTMLSpanElement {
  const info = routes[route];
  const bg = routeColor(route);
  const fg = info?.text_color ?? (DARK_TEXT.has(route) ? "#000000" : "#FFFFFF");
  const label = routeLabel(route);
  const vehicle = vehicleOf(route);
  const bus = vehicle === "bus";
  const el = h(
    "span",
    { class: `bullet bullet-${size}${bus ? " bullet-bus" : ""}`, "aria-label": `${label} ${vehicle}`, role: "img" },
    bus ? [icon("bus", size === "sm" ? 12 : 15), label] : label,
  );
  el.style.setProperty("--bullet-bg", bg);
  el.style.setProperty("--bullet-fg", fg);
  if (label.length > 1) el.classList.add("bullet-wide");
  if (label.length > 5) el.classList.add("bullet-name");
  return el;
}

/** Alert text with [F]-style markers replaced by drawn bullets. */
export function richText(text: string): (string | HTMLSpanElement)[] {
  return splitBullets(text).map((part) => (typeof part === "string" ? part : bullet(part.route, "sm")));
}

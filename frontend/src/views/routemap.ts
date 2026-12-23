// The whole trip on a real street map, full screen: each train or bus drawn in its line
// color through every stop it makes, glowing, with a flow running along it in the
// direction of travel; walks as dotted lines; 3D buildings; a pulsing dot where you start
// and a pin where you're going; a glass card with the trip. The camera flies in from the
// city to the trip, tilted like a nav app. MapLibre GL draws it with free OpenStreetMap
// tiles from OpenFreeMap (no key, no account). The library is about 1 MB, so it loads
// only when someone opens the map, and the strip map in the trip card still works
// offline. Motion is skipped for people who ask their phone for less of it.

import { isDark } from "../theme";
import type { ExpressionSpecification, FilterSpecification } from "maplibre-gl";
import { type Motion, alongLine } from "../motion";
import { locate, locationAllowed, watchLocation } from "../locate";
import { compassHeading, openStreetView, streetViewReady } from "../streetview";
import { type LineStatus, type LiveTrain, type NearbyBus, type PlanOption, type TripEnd, api } from "../api";
import { bullet, routeColor, vehicleOf, routeName } from "../bullets";
import { h } from "../dom";
import { type IconName, icon } from "../icons";
import { haptic } from "../native";
import { clockTime, directionLabel, severityClass } from "../format";
import { loadEntrances } from "../entrances";
import { localPlanner } from "../offline/data";
import { distanceM } from "../offline/planner";
import { FLY_PITCH, flightPlan, safeZoom, stopShares, sunAcross } from "./flight";
import { cityLayer } from "./citylayer";
import { nightCity } from "./nightcity";
import { type Street, type Turn, type WalkProgress, turnsOf, walkProgress } from "../turns";
import { spotPicker } from "./spot";
import { planWith } from "./planlink";
import { CAR_GAP_M, type Car, vehicleLayer } from "./vehicle";

type Position = [number, number]; // [lon, lat], GeoJSON order

interface Feature {
  type: "Feature";
  properties: Record<string, string | number>;
  geometry: { type: "LineString"; coordinates: Position[] } | { type: "Point"; coordinates: Position };
  track?: Position[]; // a ride's real track, when we have it: drawn instead of a curve through its stops
}

export interface RouteGeometry {
  lines: { type: "FeatureCollection"; features: Feature[] };
  stops: { type: "FeatureCollection"; features: Feature[] };
  bounds: [Position, Position]; // south-west, north-east
}

/** The parts of the phone's schedule file the network map needs. */
export interface NetworkData {
  routes: Record<string, { color: string; mode?: string }>;
  stations: Record<string, { lat: number; lon: number }>;
  patterns: Record<string, string[][]>;
}

/**
 * The subway as lines in their colors: each route drawn stop to stop along every
 * pattern it runs, each stretch once (a pattern and its return trip share the track).
 * Not the real track curves, but the real stations in the real order. LIRR is left out.
 */
export function subwayLines(data: NetworkData): { type: "FeatureCollection"; features: Feature[] } {
  const features: Feature[] = [];
  for (const [route, info] of Object.entries(data.routes)) {
    if (info.mode && info.mode !== "subway") continue;
    const seen = new Set<string>();
    for (const pattern of data.patterns[route] ?? []) {
      let run: Position[] = [];
      const flush = () => {
        if (run.length > 1)
          features.push({
            type: "Feature",
            properties: { route, color: info.color.startsWith("#") ? info.color : `#${info.color}` },
            geometry: { type: "LineString", coordinates: run },
          });
        run = [];
      };
      for (let i = 0; i < pattern.length; i++) {
        const a = data.stations[pattern[i - 1] ?? ""];
        const b = data.stations[pattern[i] ?? ""];
        const key = [pattern[i - 1], pattern[i]].sort().join("|");
        if (!a || !b || seen.has(key)) {
          flush();
          if (b) run = [[b.lon, b.lat]];
          continue;
        }
        seen.add(key);
        if (!run.length) run.push([a.lon, a.lat]);
        run.push([b.lon, b.lat]);
      }
      flush();
    }
  }
  return { type: "FeatureCollection", features };
}

/** Draw the network under the labels, bold from afar and softer close up over the city. */
function addNetwork(m: MapInstance, data: NetworkData, dark: boolean, before?: string): void {
  if (m.getSource("network")) return;
  m.addSource("network", { type: "geojson", data: subwayLines(data) });
  m.addLayer(
    {
      id: "network-casing",
      type: "line",
      source: "network",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": dark ? "#0b0f14" : "#ffffff",
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, 4.5, 12, 6, 14, 8, 16, 10],
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 10, 0.95, 16, 0.6],
      },
    },
    before,
  );
  m.addLayer(
    {
      id: "network",
      type: "line",
      source: "network",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": ["get", "color"],
        // Bold enough to read as a transit map, like the lines on a station's wall map.
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2.4, 12, 3.4, 14, 4.6, 16, 6],
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 10, 0.95, 15, 0.8, 17, 0.55],
      },
    },
    before,
  );
}

/** Close up, where it matters which corner to cross to, every subway entrance: a green dot
 * (green like the lamps on the real ones), blue for an elevator or ramp, and from closer
 * still a word when it isn't plain stairs ("Elevator", "Exit only"). The data loads the
 * first time the map is zoomed in that far. */
const ENTRANCE_ZOOM = 15.5;
function addEntrances(m: MapInstance, dark: boolean): void {
  const load = () => {
    if (m.getZoom() < ENTRANCE_ZOOM - 0.5 || m.getSource("entrances")) return;
    m.off("zoomend", load);
    loadEntrances()
      .then((data) => {
        if (m.getSource("entrances") || !m.getStyle()) return;
        m.addSource("entrances", { type: "geojson", data: data as never });
        m.addLayer({
          id: "entrances",
          type: "circle",
          source: "entrances",
          minzoom: ENTRANCE_ZOOM,
          paint: {
            "circle-color": ["case", ["==", ["get", "stepFree"], 1], "#2f6fde", "#00933c"],
            "circle-radius": ["interpolate", ["linear"], ["zoom"], ENTRANCE_ZOOM, 3, 17, 5.5, 19, 8],
            "circle-stroke-color": dark ? "#0b0f14" : "#ffffff",
            "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], ENTRANCE_ZOOM, 1, 17, 2],
            "circle-pitch-alignment": "map",
            "circle-opacity": ["interpolate", ["linear"], ["zoom"], ENTRANCE_ZOOM, 0, ENTRANCE_ZOOM + 0.4, 1],
            "circle-stroke-opacity": ["interpolate", ["linear"], ["zoom"], ENTRANCE_ZOOM, 0, ENTRANCE_ZOOM + 0.4, 1],
          },
        });
        m.addLayer({
          id: "entrance-labels",
          type: "symbol",
          source: "entrances",
          minzoom: 17,
          filter: ["!=", ["get", "label"], ""],
          layout: {
            "text-field": ["get", "label"],
            "text-font": ["Noto Sans Regular"],
            "text-size": 11,
            "text-offset": [0, 1.1],
            "text-anchor": "top",
            "text-optional": true,
          },
          paint: {
            "text-color": ["case", ["==", ["get", "stepFree"], 1], "#2f6fde", dark ? "#7fd39b" : "#00733a"],
            "text-halo-color": dark ? "#0b0f14" : "#ffffff",
            "text-halo-width": 1.4,
          },
        });
      })
      .catch(() => m.on("zoomend", load)); // try again on the next zoom
  };
  m.on("zoomend", load);
  load();
}

const STYLE_LIGHT = "https://tiles.openfreemap.org/styles/positron";
const STYLE_DARK = "https://tiles.openfreemap.org/styles/dark";

const pointOf = (end: TripEnd): Position | null => (typeof end === "string" ? null : [end.lon, end.lat]);

/**
 * GeoJSON for one trip option: a line per train (through all its stops), a dotted line per
 * walk (straight, from where you are to the platform), and a point per station where you
 * get on or off. Typed places and your location are the ends of the first and last walks.
 */
export function routeGeometry(option: PlanOption, origin: TripEnd, destination: TripEnd): RouteGeometry {
  const lines: Feature[] = [];
  const stops: Feature[] = [];
  let here = pointOf(origin); // where the rider is before each step
  const walkTo = (to: Position, toName = "") => {
    if (here && (here[0] !== to[0] || here[1] !== to[1])) {
      lines.push({
        type: "Feature",
        properties: { kind: "walk", to: toName },
        geometry: { type: "LineString", coordinates: [here, to] },
      });
    }
  };
  let alighted = ""; // the last station got off at: changing there needs its name only once
  for (const step of option.steps) {
    const door = step.kind === "walk" ? step.entrance : null;
    if (door) {
      // Walk to the entrance (the rest is inside the station), or start from the exit.
      const at: Position = [door.lon, door.lat];
      if (step.to_id) {
        walkTo(at, step.to_name ?? "");
        here = null;
      } else here = at;
      stops.push({
        type: "Feature",
        properties: { name: "", role: "entrance" },
        geometry: { type: "Point", coordinates: at },
      });
    }
    if (step.kind !== "ride" || step.stops.length < 2) continue;
    const coords = step.stops.map((s): Position => [s.lon, s.lat]);
    const first = coords[0] as Position;
    const last = coords[coords.length - 1] as Position;
    walkTo(first, step.stops[0]?.name ?? "");
    const color = step.color ?? routeColor(step.route ?? "");
    lines.push({
      type: "Feature",
      properties: {
        kind: "ride",
        color,
        route: step.route ?? "",
        to: step.stops[step.stops.length - 1]?.name ?? "",
        from: step.stops[0]?.name ?? "",
        toward: step.toward ?? "",
        minutes: step.minutes,
        stopCount: step.stops.length - 1,
        mode: step.mode ?? "subway",
      },
      geometry: { type: "LineString", coordinates: coords },
      ...(step.track && { track: step.track }),
    });
    for (const [i, s] of [step.stops[0], step.stops[step.stops.length - 1]].entries()) {
      if (!s) continue;
      const name = i === 0 && s.name === alighted ? "" : s.name;
      stops.push({
        type: "Feature",
        properties: { name, color, role: i === 0 ? "board" : "alight" },
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      });
    }
    alighted = step.stops[step.stops.length - 1]?.name ?? "";
    here = last;
  }
  const end = pointOf(destination);
  if (end) {
    walkTo(end, typeof destination === "string" ? "" : (destination.name ?? "your destination"));
    stops.push({
      type: "Feature",
      properties: { name: typeof destination === "string" ? "" : (destination.name ?? "Destination"), role: "end" },
      geometry: { type: "Point", coordinates: end },
    });
  }
  const start = pointOf(origin);
  if (start && typeof origin !== "string" && origin.name) {
    stops.push({
      type: "Feature",
      properties: { name: origin.name, role: "start" },
      geometry: { type: "Point", coordinates: start },
    });
  }

  const all = [
    ...lines.flatMap((f) => (f.geometry.type === "LineString" ? f.geometry.coordinates : [])),
    ...stops.map((f) => f.geometry.coordinates as Position),
  ];
  const lons = all.map((p) => p[0]);
  const lats = all.map((p) => p[1]);
  return {
    lines: { type: "FeatureCollection", features: lines },
    stops: { type: "FeatureCollection", features: stops },
    bounds: [
      [Math.min(...lons), Math.min(...lats)],
      [Math.max(...lons), Math.max(...lats)],
    ],
  };
}

const TRAINS_REFRESH_MS = 15_000;

/** Trains on the trip's lines as GeoJSON points. Ones going the trip's way are drawn
 * solid, the others faded, so "my train" stands out. */
export function trainFeatures(
  trains: LiveTrain[],
  option: PlanOption,
): { type: "FeatureCollection"; features: Feature[] } {
  const rides = option.steps.filter((s) => s.kind === "ride" && s.route);
  const color = new Map(rides.map((r) => [r.route ?? "", r.color ?? routeColor(r.route ?? "")]));
  const mine = new Set(rides.map((r) => `${r.route}|${r.direction}`));
  return {
    type: "FeatureCollection",
    features: trains
      .filter((t) => color.has(t.route))
      .map((t) => ({
        type: "Feature",
        properties: {
          id: t.trip_id,
          route: t.route,
          color: color.get(t.route) ?? "#4d5357",
          mine: mine.has(`${t.route}|${t.direction}`) ? 1 : 0,
        },
        geometry: { type: "Point", coordinates: [t.lon, t.lat] },
      })),
  };
}

/** Live trains on the map, refreshed every 15 s until the map closes. Between answers
 * each train glides from where it was to where it is now, instead of jumping. */
interface TrainMap {
  addSource(id: string, source: object): void;
  addLayer(layer: object, before?: string): void;
  getSource(id: string): unknown;
}
type Points = ReturnType<typeof trainFeatures>;
const GLIDE_MS = 1500;

/** The server takes up to 60 characters of routes a request; split longer lists. */
export function routeBatches(routes: string[], max = 60): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  for (const r of routes) {
    if (batch.length && [...batch, r].join(",").length > max) {
      batches.push(batch);
      batch = [];
    }
    batch.push(r);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** Every live train on these lines, all drawn alike (the Explore map has no "my train"). */
export function networkTrainFeatures(trains: LiveTrain[]): Points {
  return {
    type: "FeatureCollection",
    features: trains.map((t) => ({
      type: "Feature",
      properties: {
        id: t.trip_id,
        route: t.route,
        color: routeColor(t.route),
        mine: 1,
        direction: t.direction,
        next_stop: t.next_stop,
        eta_s: t.eta_s,
        at_station: t.at_station ? 1 : 0,
      },
      geometry: { type: "Point", coordinates: [t.lon, t.lat] },
    })),
  };
}

function followTrains(m: TrainMap, option: PlanOption, overlay: HTMLElement, still: boolean): void {
  // Trains only: the trip feeds don't say where buses are.
  const routes = [
    ...new Set(
      option.steps
        .filter((s) => s.kind === "ride" && s.route && s.mode !== "bus" && s.mode !== "other")
        .map((s) => s.route ?? ""),
    ),
  ];
  showTrains(m, routes, (t) => trainFeatures(t, option), overlay, still, false);
}

/**
 * Live trains as dots, refreshed every 15 s until the map closes. On a trip map your
 * trains stand out; on the Explore map (`everywhere`) every train is a small dot that
 * grows, and gets its letter, as you zoom in.
 */
function showTrains(
  m: TrainMap,
  routes: string[],
  toPoints: (t: LiveTrain[]) => Points,
  overlay: HTMLElement,
  still: boolean,
  everywhere: boolean,
): void {
  if (!routes.length) return;
  m.addSource("trains", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  const mine = ["==", ["get", "mine"], 1];
  if (!everywhere)
    m.addLayer({
      id: "train-halo",
      type: "circle",
      source: "trains",
      filter: mine,
      paint: { "circle-radius": 18, "circle-color": ["get", "color"], "circle-opacity": 0.3, "circle-blur": 0.8 },
    });
  m.addLayer({
    id: "trains",
    type: "circle",
    source: "trains",
    paint: everywhere
      ? {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 2.5, 13, 5, 15, 9],
          "circle-color": ["get", "color"],
          "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 10, 0.5, 15, 2],
          "circle-stroke-color": "#ffffff",
        }
      : {
          "circle-radius": ["case", mine, 9, 5],
          "circle-color": ["get", "color"],
          "circle-opacity": ["case", mine, 1, 0.4],
          "circle-stroke-width": ["case", mine, 2.5, 1],
          "circle-stroke-color": "#ffffff",
          "circle-stroke-opacity": ["case", mine, 1, 0.4],
        },
  });
  m.addLayer({
    id: "train-labels",
    type: "symbol",
    source: "trains",
    filter: mine,
    ...(everywhere ? { minzoom: 14 } : {}),
    layout: {
      "text-field": ["get", "route"],
      "text-font": ["Noto Sans Bold"],
      "text-size": 11,
      "text-allow-overlap": true,
    },
    paint: { "text-color": "#ffffff" },
  });
  let shown: Points = { type: "FeatureCollection", features: [] };
  const draw = (data: Points) => (m.getSource("trains") as { setData(d: object): void } | undefined)?.setData(data);
  const glide = (next: Points) => {
    const from = new Map(shown.features.map((f) => [f.properties.id, f.geometry.coordinates as Position] as const));
    const start = performance.now();
    const frame = (now: number) => {
      if (!overlay.isConnected) return; // the map was closed meanwhile
      const k = still ? 1 : Math.min(1, (now - start) / GLIDE_MS);
      const ease = 1 - (1 - k) ** 3;
      const at: Points = {
        type: "FeatureCollection",
        features: next.features.map((f) => {
          const a = from.get(f.properties.id);
          const b = f.geometry.coordinates as Position;
          if (!a) return f;
          const p: Position = [a[0] + (b[0] - a[0]) * ease, a[1] + (b[1] - a[1]) * ease];
          return { ...f, geometry: { type: "Point", coordinates: p } };
        }),
      };
      draw(at);
      if (k < 1 && overlay.isConnected) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    shown = next;
  };
  const load = () => {
    if (!overlay.isConnected) return clearInterval(timer);
    if (document.visibilityState !== "visible") return;
    Promise.all(routeBatches(routes).map((batch) => api.trains(batch)))
      .then((answers) => glide(toPoints(answers.flatMap((a) => a.trains))))
      .catch(() => undefined); // the route is still drawn; trains come back on the next try
  };
  const timer = setInterval(load, TRAINS_REFRESH_MS);
  load();
}

const prefersDark = isDark;
const lessMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

// A line "flowing" toward where you're going: the dash pattern shifts a little every frame
// (MapLibre can't animate dashes itself, so step through offsets of one pattern).
const FLOW: number[][] = [
  [0, 4, 3],
  [0.5, 4, 2.5],
  [1, 4, 2],
  [1.5, 4, 1.5],
  [2, 4, 1],
  [2.5, 4, 0.5],
  [3, 4, 0],
  [0, 0.5, 3, 3.5],
  [0, 1, 3, 3],
  [0, 1.5, 3, 2.5],
  [0, 2, 3, 2],
  [0, 2.5, 3, 1.5],
  [0, 3, 3, 1],
  [0, 3.5, 3, 0.5],
];
const FLOW_STEP_MS = 60;

/** The trip's lines cut at `f` (0..1) of their total length, in trip order: drawing them
 * with f going from 0 to 1 makes the route trace itself from start to end. */
export function traced(lines: RouteGeometry["lines"], f: number): RouteGeometry["lines"] {
  const len = (a: Position, b: Position) => Math.hypot(b[0] - a[0], (b[1] - a[1]) * 1.32);
  const coordsOf = (x: Feature) => (x.geometry.type === "LineString" ? x.geometry.coordinates : []);
  const total = lines.features.reduce((n, x) => {
    const c = coordsOf(x);
    return n + c.slice(1).reduce((m, p, i) => m + len(c[i] as Position, p), 0);
  }, 0);
  let left = total * Math.max(0, Math.min(1, f));
  const features: Feature[] = [];
  for (const x of lines.features) {
    const c = coordsOf(x);
    if (left <= 0 || c.length < 2) break;
    const out: Position[] = [c[0] as Position];
    for (let i = 1; i < c.length && left > 0; i++) {
      const a = c[i - 1] as Position;
      const b = c[i] as Position;
      const d = len(a, b);
      if (d <= left) {
        out.push(b);
        left -= d;
      } else {
        const k = left / d;
        out.push([a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]);
        left = 0;
      }
    }
    features.push({ ...x, geometry: { type: "LineString", coordinates: out } });
  }
  return { type: "FeatureCollection", features };
}

/**
 * The stretch of the trip between shares `f0` and `f1`, as one line: the comet's tail in a
 * fly-through. One feature so the white-hot gradient runs along the whole tail.
 */
export function tail(lines: RouteGeometry["lines"], f0: number, f1: number): Feature {
  const head = traced(lines, f1).features.flatMap((x) =>
    x.geometry.type === "LineString" ? x.geometry.coordinates : [],
  );
  const skip = traced(lines, Math.max(0, f0)).features.flatMap((x) =>
    x.geometry.type === "LineString" ? x.geometry.coordinates : [],
  );
  // Both traces match point for point until the shorter one's last point, which it cut
  // partway along a segment: start the tail there, then carry on along the longer trace.
  const coords = skip.length ? [skip[skip.length - 1] as Position, ...head.slice(skip.length)] : head;
  return {
    type: "Feature",
    properties: {},
    geometry: { type: "LineString", coordinates: coords.length >= 2 ? coords : [...coords, ...coords].slice(0, 2) },
  };
}

const SHORT_WALK_M = 40; // closer than this, a straight line is the street path

/**
 * Swap each straight walk line for the real path along the streets, in place. Walks are
 * asked for together; any that fail (offline, router down) stay straight. True if any changed.
 */
export async function streetWalks(
  lines: RouteGeometry["lines"],
  ask: (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => Promise<{ coordinates: Position[] }>,
): Promise<boolean> {
  const walks = lines.features.filter(
    (x) =>
      x.properties.kind === "walk" &&
      x.geometry.type === "LineString" &&
      x.geometry.coordinates.length === 2 &&
      apart(x.geometry.coordinates[0], x.geometry.coordinates[1]) > SHORT_WALK_M,
  );
  const found = await Promise.all(
    walks.map((x) => {
      const [a, b] = (x.geometry as { coordinates: Position[] }).coordinates as [Position, Position];
      return ask({ lat: a[1], lon: a[0] }, { lat: b[1], lon: b[0] })
        .then((r) => r.coordinates)
        .catch(() => [] as Position[]);
    }),
  );
  let changed = false;
  walks.forEach((x, i) => {
    const street = found[i] ?? [];
    if (street.length < 2) return;
    const geom = x.geometry as { coordinates: Position[] };
    const [a, b] = geom.coordinates as [Position, Position];
    // Keep the exact ends, so the walk still meets the station dot and the place pin.
    geom.coordinates = [a, ...street, b];
    changed = true;
  });
  return changed;
}

const apart = (a?: Position, b?: Position) => (a && b ? distanceM(a[1], a[0], b[1], b[0]) : 0);

/**
 * Each train's line as a smooth curve through its stops (Catmull-Rom: it still passes
 * through every stop, so the stop dots stay on the line), instead of a straight zig-zag
 * from stop to stop. Walks stay straight. The fly-through follows this curve too, so the
 * camera glides round bends instead of snapping at each station.
 */
export function smoothLines(lines: RouteGeometry["lines"], steps = 12): RouteGeometry["lines"] {
  const curve = (c: Position[]): Position[] => {
    if (c.length < 3) return c;
    const out: Position[] = [c[0] as Position];
    for (let i = 0; i < c.length - 1; i++) {
      const p0 = (c[i - 1] ?? c[i]) as Position;
      const p1 = c[i] as Position;
      const p2 = c[i + 1] as Position;
      const p3 = (c[i + 2] ?? c[i + 1]) as Position;
      // Spaced by distance (centripetal): with stops unevenly apart, a plain curve pinches
      // into a corner at the closer ones.
      const gap = (a: Position, b: Position) => Math.sqrt(Math.hypot(b[0] - a[0], (b[1] - a[1]) * 1.32));
      const [g0, g1, g2] = [gap(p0, p1), gap(p1, p2) || 1e-9, gap(p2, p3)];
      const way = (j: 0 | 1, a: Position, b: Position, d: Position, before: number, after: number) =>
        before && after
          ? g1 * ((b[j] - a[j]) / before - (d[j] - a[j]) / (before + after) + (d[j] - b[j]) / after)
          : p2[j] - p1[j];
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const t2 = t * t;
        const t3 = t2 * t;
        const at = (j: 0 | 1) => {
          const m1 = way(j, p0, p1, p2, g0, g1);
          const m2 = way(j, p1, p2, p3, g1, g2);
          const d = p2[j] - p1[j];
          return k === steps ? p2[j] : p1[j] + m1 * t + (3 * d - 2 * m1 - m2) * t2 + (m1 + m2 - 2 * d) * t3;
        };
        out.push([at(0), at(1)]);
      }
    }
    return out;
  };
  return {
    type: "FeatureCollection",
    features: lines.features.map((x) =>
      x.geometry.type === "LineString" && x.properties.kind === "ride"
        ? {
            type: "Feature",
            properties: x.properties,
            geometry: { type: "LineString", coordinates: x.track ?? curve(x.geometry.coordinates) },
          }
        : x,
    ),
  };
}

/** Every stop each train or bus makes on the trip, as small dots on its line. */
function viaStops(option: PlanOption): { type: "FeatureCollection"; features: Feature[] } {
  return {
    type: "FeatureCollection",
    features: option.steps.flatMap((s) =>
      s.kind === "ride"
        ? s.stops
            .slice(1, -1)
            .map((stop): Feature => ({
              type: "Feature",
              properties: { color: s.color ?? routeColor(s.route ?? "") },
              geometry: { type: "Point", coordinates: [stop.lon, stop.lat] },
            }))
        : [],
    ),
  };
}

const DRAW_MS = 1400;

/** The whole trip as one path, for flying along it: where you are at share `f` (0..1) of
 * the way, the color of the line you're on there, and which way you're heading
 * (degrees clockwise from north). */
export function pathSampler(
  lines: RouteGeometry["lines"],
): (f: number) => { at: Position; color: string; heading: number; leg: number } {
  const segs: { a: Position; b: Position; d: number; color: string; leg: number }[] = [];
  let leg = -1;
  for (const x of lines.features) {
    leg += 1;
    if (x.geometry.type !== "LineString") continue;
    const c = x.geometry.coordinates;
    const color = String(x.properties.color ?? "#2f80ff");
    for (let i = 1; i < c.length; i++) {
      const a = c[i - 1] as Position;
      const b = c[i] as Position;
      const d = Math.hypot(b[0] - a[0], (b[1] - a[1]) * 1.32);
      if (d > 0) segs.push({ a, b, d, color, leg });
    }
  }
  const total = segs.reduce((n, s) => n + s.d, 0);
  return (f: number) => {
    let left = total * Math.max(0, Math.min(1, f));
    for (const s of segs) {
      if (left <= s.d || s === segs[segs.length - 1]) {
        const k = Math.min(1, left / s.d);
        const at: Position = [s.a[0] + (s.b[0] - s.a[0]) * k, s.a[1] + (s.b[1] - s.a[1]) * k];
        const east = (s.b[0] - s.a[0]) * Math.cos((s.a[1] * Math.PI) / 180);
        const heading = ((Math.atan2(east, s.b[1] - s.a[1]) * 180) / Math.PI + 360) % 360;
        return { at, color: s.color, heading, leg: s.leg };
      }
      left -= s.d;
    }
    return { at: [0, 0], color: "#2f80ff", heading: 0, leg: 0 };
  };
}

// As close as the fly-through goes; safeZoom() pulls back from here to clear the rooftops.
const WALK_ZOOM = 17;
const RIDE_ZOOM = 16.3;
const TRAIN_CARS = 4;
const GO_TRAIN_SIZE = 1.5;
const GLIDE_DOT_MS = 900; // about the time between two location fixes
const OVERVIEW_MS = 2200;
const LEAD_M = 130; // the camera looks this far ahead of the train, so it sits low in the view
const LOOK_AHEAD_M = 420; // and turns toward the line this far ahead
const TAIL_M = 700; // light left on the track behind
const RIDE_WIDTH = ["interpolate", ["exponential", 1.4], ["zoom"], 11, 5.5, 14, 8, 17, 14] as ExpressionSpecification;
const WALK_ICON =
  '<circle cx="13" cy="4" r="2"/><path d="M9.5 21l2-6 2.5 2.5V21M8 12l1.5-4.5 3.5-1 2.5 3 3 1.5M10.5 8.5L8 12l-2 1"/>';
const PIN_ICON =
  '<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.4"/>';

/** A round line icon for the fly-through banner, the same size as a route bullet. */
function hudIcon(paths: string): HTMLElement {
  const box = h("span", { class: "fly-hud-icon", "aria-hidden": "true" });
  box.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  return box;
}

/** Compass heading from one point to another, degrees clockwise from north. */
export function headingBetween(a: Position, b: Position): number {
  const east = (b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180);
  return ((Math.atan2(east, b[1] - a[1]) * 180) / Math.PI + 360) % 360;
}

/** Turn from one heading toward another by `k` of the way, the short way round. */
export function turnToward(from: number, to: number, k: number): number {
  const diff = ((to - from + 540) % 360) - 180;
  return (from + diff * k + 360) % 360;
}

/** The glass card at the bottom: how long, when you arrive, which lines. */
function tripCard(option: PlanOption, onOverview: () => void, onFly: (btn: HTMLButtonElement) => void): HTMLElement {
  const fly = h("button", { type: "button", class: "chip map-fly" }, "▶ Fly through") as HTMLButtonElement;
  fly.addEventListener("click", () => onFly(fly));
  const rides = option.steps.filter((s) => s.kind === "ride");
  return h(
    "div",
    { class: "map-card glass" },
    h(
      "div",
      { class: "map-card-top" },
      h("span", { class: "map-card-min" }, String(option.total_minutes), h("small", {}, " min")),
      h("span", { class: "map-card-arrive" }, `Arrive ${clockTime(option.arrive_at)}`),
    ),
    h(
      "div",
      { class: "map-card-lines" },
      rides.flatMap((r, i) => [i ? h("span", { class: "chev" }, "›") : null, bullet(r.route ?? "", "md")]),
      h(
        "span",
        { class: "map-card-actions" },
        fly,
        h("button", { type: "button", class: "chip map-overview", onclick: onOverview }, "⤢ Whole trip"),
      ),
    ),
  );
}

/** A place picked on the map to go to. */
export interface PickedPlace {
  name: string;
  lat: number;
  lon: number;
}
export type GoHere = (place: PickedPlace) => void;

type MapLib = typeof import("maplibre-gl");
type MapInstance = InstanceType<MapLib["Map"]>;

let mapLib: Promise<MapLib> | null = null;
/** Start downloading the map code now (it's cached after the first time). */
export function warmMapLibrary(): void {
  void loadMapLibrary().catch(() => undefined);
}
function loadMapLibrary(): Promise<MapLib> {
  mapLib ??= importMapLibrary().catch((e: unknown) => {
    mapLib = null;
    throw e;
  });
  return mapLib;
}
async function importMapLibrary(): Promise<MapLib> {
  const [maplibre, worker] = await Promise.all([
    import("maplibre-gl"),
    // MapLibre parses tiles in a web worker; ship its file as is and say where it is
    // (its own guess at the URL breaks once Vite bundles the library).
    import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"),
    import("maplibre-gl/dist/maplibre-gl.css"),
  ]);
  maplibre.setWorkerUrl(worker.default);
  return maplibre;
}

// Places on the map, colored by kind: parks green, sights pink, sports amber, food orange.
const PLACE_COLOR = [
  "match",
  ["get", "class"],
  ["park", "garden"],
  "#4ade80",
  ["attraction", "museum", "art_gallery", "monument", "castle", "theatre", "cinema", "music", "zoo", "aquarium"],
  "#f472b6",
  ["stadium", "sports", "pitch", "swimming_pool", "golf", "ice_rink"],
  "#fbbf24",
  ["restaurant", "fast_food", "cafe", "bar", "beer", "ice_cream", "bakery"],
  "#fb923c",
  ["shop", "grocery", "clothing_store", "department_store", "mall"],
  "#a78bfa",
  "#60a5fa",
] as const;
const LANDMARKS = [
  "park",
  "garden",
  "attraction",
  "museum",
  "art_gallery",
  "monument",
  "castle",
  "theatre",
  "cinema",
  "music",
  "zoo",
  "aquarium",
  "stadium",
  "sports",
  "pitch",
  "swimming_pool",
  "golf",
  "ice_rink",
  "college",
  "school",
  "library",
  "place_of_worship",
  "railway",
  "ferry_terminal",
  "mall",
  "department_store",
  "town_hall",
  "playground",
];
const FOOD = ["restaurant", "fast_food", "cafe", "bar", "beer", "ice_cream", "bakery"];
// ("hospital" is left out: OpenMapTiles files every doctor's office and clinic under it.)
// The bigger the place (a lower OpenMapTiles "rank"), the sooner it shows as you zoom in.
const PLACE_TIERS: [string, number, number, number][] = [
  ["places-1", 0, 7, 14],
  ["places-2", 7, 20, 15.5],
  ["places-3", 20, 1000, 16.5],
];
const placeLabel = (kind: unknown) =>
  String(kind ?? "")
    .replace(/_/g, " ")
    .replace(/^./, (c) => c.toUpperCase());

/** A round dot as a signed distance field, so MapLibre can tint it and ring it crisply. */
function placeDot(size = 32): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(size * size * 4);
  const c = (size - 1) / 2;
  const radius = size * 0.28;
  const buffer = size * 0.22; // room for the halo around the dot
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      // 0.75 is the edge in MapLibre's SDF images; it falls off over `buffer` pixels outside.
      const a = Math.max(0, Math.min(1, 0.75 + ((radius - d) / buffer) * 0.75));
      data.set([255, 255, 255, Math.round(a * 255)], (y * size + x) * 4);
    }
  }
  return { width: size, height: size, data };
}

/**
 * The look shared by every map: 3D buildings shaded by height, a quieter base map, and the
 * places around (parks, sights, stadiums, food...) that you can tap to go there.
 */
/** What the Explore screen can do with a dressed map. */
interface PlaceControls {
  /** Show only these kinds of places (null: all landmarks), at every zoom from 13. */
  setKinds(kinds: readonly string[] | null): void;
  /** Open the "Go here" card for a place and glide to it. */
  showPlace(place: PickedPlace, kind?: string): void;
  /**
   * Hide place names (on) or bring them back (off). Low and tilted, names can't hide behind
   * buildings, so they float over the 3D city as clutter; the fly-through turns them off.
   */
  calm(on: boolean): void;
}

/** The icon on each filter chip on Explore. */
const KIND_ICONS: Record<string, IconName> = {
  Parks: "tree",
  Sights: "star",
  Sports: "ball",
  Food: "food",
  Stations: "train",
};

/** Kinds of places, for the filter chips on Explore. */
export const PLACE_KINDS: Record<string, readonly string[]> = {
  Parks: ["park", "garden", "playground", "golf"],
  Sights: [
    "attraction",
    "museum",
    "art_gallery",
    "monument",
    "castle",
    "theatre",
    "cinema",
    "music",
    "zoo",
    "aquarium",
  ],
  Sports: ["stadium", "sports", "pitch", "swimming_pool", "ice_rink", "golf"],
  Food: FOOD,
  Stations: ["railway", "ferry_terminal"],
};

// Real photos of the ground, under the streets and labels: Esri World Imagery, free to use
// with attribution for non-commercial apps like this one. Off by default (from far up the photos
// are muddy; the drawn map reads better), on with the Photo button, remembered on this phone.
const AERIAL_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
// A new key: an older choice of photos (from when they were the default) is not carried
// over, so everyone starts on the new drawn map and can turn photos back on.
const PHOTO_KEY = "map-photo-2";
export const photoMapOn = (): boolean => localStorage.getItem(PHOTO_KEY) === "1";

function addAerial(m: MapInstance, dark: boolean, before: string | undefined): void {
  addAerialLayer(m, dark, before);
  setPhotoMap(m, photoMapOn());
  m.addControl(photoToggle(m), "top-right");
}

/** Just the photo layer, under `before` (the first street or label layer). */
function addAerialLayer(m: MapInstance, dark: boolean, before: string | undefined): void {
  m.addSource("aerial", {
    type: "raster",
    tiles: [AERIAL_URL],
    tileSize: 256,
    maxzoom: 19,
    attribution: "Imagery: Esri, Maxar, Earthstar Geographics",
  });
  m.addLayer(
    {
      id: "aerial",
      type: "raster",
      source: "aerial",
      layout: { visibility: "visible" },
      paint: {
        // At night the photo dims and cools a little, so it sits with the dark map.
        "raster-brightness-max": dark ? 0.86 : 1,
        "raster-saturation": dark ? -0.05 : 0.12,
        "raster-contrast": dark ? 0.08 : 0.12,
        "raster-resampling": "linear",
        "raster-fade-duration": 200,
      },
    },
    before,
  );
}

/**
 * Dress the small map under Street View: aerial photos (if you have them on) under the
 * streets and names, so it looks like the place you're looking at.
 */
function dressLookAroundMap(m: MapInstance, dark: boolean): void {
  paintBase(m, dark);
  if (!photoMapOn()) return;
  const layers = m.getStyle().layers;
  const firstStreet = layers.find((l) => l.type === "line" && /^(highway|road|bridge|tunnel)/.test(l.id))?.id;
  addAerialLayer(m, dark, firstStreet ?? layers.find((l) => l.type === "symbol")?.id);
  setPhotoMap(m, true);
  // Over a photo, flat building outlines just add noise.
  for (const l of layers)
    if (l.type === "fill" && /building/.test(l.id)) m.setLayoutProperty(l.id, "visibility", "none");
}

/**
 * Building walls by height. On the drawn map: soft paper tones. Over the photo: the city's
 * real materials (brick and brownstone low, limestone and concrete mid-rise, blue-grey
 * glass up high), so the 3D blocks sit in the picture instead of looking like toys.
 */
function buildingColor(dark: boolean, photo: boolean): ExpressionSpecification {
  const stops = photo
    ? dark
      ? ["#3a2f2a", "#3d3a36", "#44474b", "#3f4a58", "#4a5c74"]
      : ["#9c7b68", "#a89f92", "#b8b6b1", "#9fb0c2", "#8fa6bf"]
    : dark
      ? ["#202848", "#252e55", "#2c3763", "#364373", "#455388"]
      : ["#f7f8fa", "#f2f4f7", "#eaeef3", "#e0e6ee", "#d3dce8"];
  return [
    "interpolate",
    ["linear"],
    ["coalesce", ["get", "render_height"], 0],
    0,
    stops[0],
    25,
    stops[1],
    80,
    stops[2],
    180,
    stops[3],
    350,
    stops[4],
  ] as ExpressionSpecification;
}

/** Photos on or off: over a photo the drawn streets nearly vanish (the photo has the real
 * ones) and buildings take on real materials. */
function setPhotoMap(m: MapInstance, on: boolean): void {
  if (!m.getLayer("aerial")) return;
  m.setLayoutProperty("aerial", "visibility", on ? "visible" : "none");
  for (const l of m.getStyle().layers) {
    if (l.type === "line" && /^(highway|road|bridge|tunnel)/.test(l.id))
      m.setPaintProperty(l.id, "line-opacity", on ? 0.18 : 1);
    if (l.id === "highway_minor_edge") m.setLayoutProperty(l.id, "visibility", on ? "none" : "visible");
  }
  if (m.getLayer("building-3d")) {
    m.setPaintProperty("building-3d", "fill-extrusion-opacity", on ? 0.9 : 0.96);
    m.setPaintProperty("building-3d", "fill-extrusion-color", buildingColor(prefersDark(), on));
  }
}

/**
 * Street View of where you are (or, without location, the middle of the map), facing the
 * way the map is turned. Only shown when the app was built with a Google key.
 */
function streetViewControl(
  m: MapInstance,
  maplibre: MapLib,
  dark: boolean,
): { onAdd(): HTMLElement; onRemove(): void } {
  const btn = h("button", {
    type: "button",
    class: "map-sv-btn",
    "aria-label": "Street View of where you are",
    title: "Street View of where you are",
  }) as HTMLButtonElement;
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="5" r="2.2"/><path d="M9 21v-6H7.5v-4a2 2 0 0 1 2-2h5a2 2 0 0 1 2 2v4H15v6"/></svg>';
  btn.addEventListener("click", () => {
    void (async () => {
      const center = m.getCenter();
      let spot = { lat: center.lat, lon: center.lng };
      let title = "Street View here";
      if (await locationAllowed()) {
        try {
          spot = await locate(8000, true);
          title = "Street View where you are";
        } catch {
          /* no fix: the middle of the map */
        }
      }
      openStreetView({
        at: spot,
        heading: m.getBearing(),
        title,
        maplibre,
        style: dark ? STYLE_DARK : STYLE_LIGHT,
        dress: (lm) => dressLookAroundMap(lm, dark),
      });
    })();
  });
  const box = h("div", { class: "maplibregl-ctrl maplibregl-ctrl-group" }, btn);
  return { onAdd: () => box, onRemove: () => box.remove() };
}

function photoToggle(m: MapInstance): { onAdd(): HTMLElement; onRemove(): void } {
  const btn = h("button", {
    type: "button",
    class: "map-photo-toggle",
    "aria-pressed": String(photoMapOn()),
  }) as HTMLButtonElement;
  const label = () => {
    const on = photoMapOn();
    btn.setAttribute("aria-pressed", String(on));
    btn.setAttribute("aria-label", on ? "Show the drawn map" : "Show photos of the ground");
    btn.title = btn.getAttribute("aria-label") ?? "";
    btn.textContent = on ? "Map" : "Photo";
  };
  label();
  btn.addEventListener("click", () => {
    localStorage.setItem(PHOTO_KEY, photoMapOn() ? "0" : "1");
    setPhotoMap(m, photoMapOn());
    label();
  });
  const box = h("div", { class: "maplibregl-ctrl maplibregl-ctrl-group" }, btn);
  return { onAdd: () => box, onRemove: () => box.remove() };
}

// Our own map colors. The free base styles are grey on grey (light) or flat navy (dark):
// fine for data, but streets, water and highways all look alike. These follow the usual
// map conventions instead: warm paper land, clear blue water, white streets with a soft
// edge, amber highways, and names in a dark ink with a halo.
const PALETTE = {
  light: {
    land: "#f5f3ee",
    residential: "#efece5",
    water: "#9fd0f2",
    building: "#e6e2da",
    buildingEdge: "#d9d4ca",
    minor: "#ffffff",
    minorEdge: "#e0dbd2",
    major: "#ffffff",
    majorEdge: "#d6cfc2",
    motorway: "#f8e6b8",
    motorwayEdge: "#e2c98c",
    rail: "#c9c4bb",
    path: "#e2ddd3",
    label: "#3b3f45",
    labelSoft: "#5f6670",
    halo: "#ffffff",
    waterLabel: "#3f7fb0",
  },
  // The night city of the fly-through, on every dark map.
  dark: {
    land: "#12172b",
    residential: "#151b33",
    water: "#0c2f5c",
    building: "#1c2344",
    buildingEdge: "#262f58",
    minor: "#2c3763",
    minorEdge: "#12172b",
    major: "#4c5685",
    majorEdge: "#1a2140",
    motorway: "#8d6b55",
    motorwayEdge: "#33283a",
    rail: "#38426f",
    path: "#212a50",
    label: "#d3daf3",
    labelSoft: "#a3add0",
    halo: "#0d1124",
    waterLabel: "#7fb2ea",
  },
};

/** Street widths in pixels by zoom: hairlines from far away, real streets up close. */
const widths = (...stops: number[]): ExpressionSpecification =>
  ["interpolate", ["exponential", 1.5], ["zoom"], ...stops] as unknown as ExpressionSpecification;
const MINOR_W = widths(12, 0.4, 14, 1.6, 16, 5, 18, 13);
const MAJOR_W = widths(9, 0.6, 12, 1.6, 14, 3.4, 16, 8, 18, 18);
const MOTORWAY_W = widths(7, 0.6, 10, 1.4, 13, 3, 16, 9, 18, 20);
const edge = (w: number[]) => widths(...w.map((v, i) => (i % 2 ? v + (v < 2 ? 0.8 : 2.2) : v)));

/** Recolor the base map with PALETTE. Safe on either base style; missing layers are skipped. */
export function paintBase(m: MapInstance, dark: boolean): void {
  const c = dark ? PALETTE.dark : PALETTE.light;
  const set = (id: string, prop: string, value: unknown) => {
    if (m.getLayer(id)) m.setPaintProperty(id, prop as never, value as never);
  };
  const lay = (id: string, prop: string, value: unknown) => {
    if (m.getLayer(id)) m.setLayoutProperty(id, prop as never, value as never);
  };
  set("background", "background-color", c.land);
  set("landuse_residential", "fill-color", c.residential);
  set("landuse_residential", "fill-opacity", 1);
  set("water", "fill-color", c.water);
  set("waterway", "line-color", c.water);
  set("building", "fill-color", c.building);
  set("building", "fill-outline-color", c.buildingEdge);
  set("highway_path", "line-color", c.path);
  set("highway_minor", "line-color", c.minor);
  set("highway_minor", "line-width", MINOR_W);
  set("highway_minor", "line-opacity", 1);
  set("highway_major_casing", "line-color", c.majorEdge);
  set("highway_major_casing", "line-width", edge([9, 0.6, 12, 1.6, 14, 3.4, 16, 8, 18, 18]));
  set("highway_major_inner", "line-color", c.major);
  set("highway_major_inner", "line-width", MAJOR_W);
  set("highway_major_subtle", "line-color", c.majorEdge);
  for (const id of ["highway_motorway_casing", "highway_motorway_bridge_casing", "tunnel_motorway_casing"]) {
    set(id, "line-color", c.motorwayEdge);
    set(id, "line-width", edge([7, 0.6, 10, 1.4, 13, 3, 16, 9, 18, 20]));
  }
  for (const id of ["highway_motorway_inner", "highway_motorway_bridge_inner", "tunnel_motorway_inner"]) {
    set(id, "line-color", c.motorway);
    set(id, "line-width", MOTORWAY_W);
  }
  set("highway_motorway_subtle", "line-color", c.motorwayEdge);
  for (const id of ["railway", "railway_transit", "railway_service", "railway_minor"]) set(id, "line-color", c.rail);

  // Side streets get a soft edge too (the base style draws them as bare lines), so a white
  // street reads on the paper-colored land.
  const minor = m.getStyle().layers.find((l) => l.id === "highway_minor");
  if (minor && !m.getLayer("highway_minor_edge") && minor.type === "line") {
    m.addLayer(
      {
        ...minor,
        id: "highway_minor_edge",
        paint: { "line-color": c.minorEdge, "line-width": edge([12, 0.4, 14, 1.6, 16, 5, 18, 13]) },
      } as never,
      "highway_minor",
    );
  }

  // Names: dark ink with a clean halo; neighborhoods and towns softer than cities.
  for (const l of m.getStyle().layers) {
    if (l.type !== "symbol") continue;
    // Highway shields and route codes ("I 278", "HH;NY 9A") are for drivers, and seaplane
    // bases and heliports aren't where anyone takes the subway: here they're just clutter
    // between the stations and the street names.
    if (/shield|highway_name_motorway|road_ref|airport|aerodrome/.test(l.id)) {
      lay(l.id, "visibility", "none");
      continue;
    }
    const water = /water/.test(l.id);
    const place = /^(label_|place_)/.test(l.id);
    const minorPlace = /(other|village|suburb)/.test(l.id);
    set(l.id, "text-color", water ? c.waterLabel : place && minorPlace ? c.labelSoft : c.label);
    set(l.id, "text-halo-color", c.halo);
    set(l.id, "text-halo-width", 1.6);
    set(l.id, "text-halo-blur", 0.3);
    if (place) {
      lay(l.id, "text-transform", "none");
      lay(l.id, "text-letter-spacing", minorPlace ? 0.04 : 0.01);
    }
  }
}

function dressMap(m: MapInstance, maplibre: MapLib, dark: boolean, onGo?: GoHere): PlaceControls {
  paintBase(m, dark);
  // Labels stay on top of everything we add, and buildings cover the streets behind them:
  // so add above the last road or rail line (some styles put a few labels, like water
  // names, before the roads).
  const styleLayers = m.getStyle().layers;
  const lastRoad = styleLayers.reduce(
    (last, l, i) => (l.type === "line" && /^(highway|railway|road)/.test(l.id) ? i : last),
    -1,
  );
  const firstLabel = styleLayers.find((l, i) => l.type === "symbol" && i > lastRoad)?.id;
  const sourceLayer = (l: (typeof styleLayers)[number]) => ("source-layer" in l ? l["source-layer"] : undefined);
  const firstStreet = styleLayers.find((l) => sourceLayer(l) === "transportation")?.id;
  const water = styleLayers.find((l) => l.type === "fill" && sourceLayer(l) === "water")?.id;

  // Green where it's green: parks, lawns, woods and playing fields. The grey base style
  // barely tells a park from a parking lot. Drawn under the streets; water is drawn again
  // on top, so a lake or reservoir inside a park stays blue.
  const greens: [string, string, string[] | null, string, string][] = [
    ["green-wood", "landcover", ["wood", "forest"], dark ? "#16301f" : "#cfe8c8", dark ? "#1f3d29" : "#bfe0b5"],
    ["green-grass", "landcover", ["grass", "park"], dark ? "#183322" : "#d8efcf", dark ? "#21432c" : "#c8e8bc"],
    ["green-park", "park", null, dark ? "#173321" : "#d3edca", dark ? "#204430" : "#c2e5b6"],
    [
      "green-landuse",
      "landuse",
      ["pitch", "playground", "cemetery", "grass", "park", "garden", "zoo"],
      dark ? "#173321" : "#dcf0d4",
      dark ? "#204430" : "#cbe9c0",
    ],
  ];
  for (const [id, layer, classes, low, high] of greens) {
    m.addLayer(
      {
        id,
        type: "fill",
        source: "openmaptiles",
        "source-layer": layer,
        ...(classes ? { filter: ["in", ["get", "class"], ["literal", classes]] as FilterSpecification } : {}),
        paint: {
          // A touch richer as you zoom in, where you'd look for the path across the park.
          "fill-color": ["interpolate", ["linear"], ["zoom"], 11, low, 16, high],
          "fill-antialias": true,
        },
      },
      firstStreet,
    );
  }
  if (water) {
    m.addLayer(
      {
        id: "water-over-green",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "water",
        paint: { "fill-color": (m.getPaintProperty(water, "fill-color") as string) ?? "#a8d4ee" },
      },
      firstStreet,
    );
  }

  addAerial(m, dark, firstStreet);
  if (streetViewReady()) m.addControl(streetViewControl(m, maplibre, dark), "top-right");

  // Tilted, the map meets a sky with haze at the horizon instead of ending in a blank band,
  // and buildings are lit from one side so their walls read as walls.
  m.setSky({
    "sky-color": dark ? "#0b1220" : "#9fc8f2",
    "horizon-color": dark ? "#1c2a40" : "#e6eef7",
    "fog-color": dark ? "#121a26" : "#eef2f6",
    "sky-horizon-blend": 0.6,
    "horizon-fog-blend": 0.7,
    "fog-ground-blend": 0.35,
    "atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 10, 1, 16, 0.4],
  });
  // Sun low in the southwest, so roofs are brightest, sunny walls a shade darker and shady
  // walls darker again: that difference is what makes blocks read as buildings instead of
  // cardboard. At night a cool moonlight, so dark buildings stay blue-grey, not brown.
  m.setLight({
    anchor: "map",
    position: [1.3, 210, 35],
    color: dark ? "#cfdcff" : "#ffffff",
    intensity: dark ? 0.4 : 0.3, // any stronger and the shady walls go nearly black
  });

  // 3D buildings, rising as you zoom in. Taller ones catch more light.
  if (m.getLayer("building")) {
    m.setLayoutProperty("building", "visibility", "none");
    m.addLayer(
      {
        id: "building-3d",
        type: "fill-extrusion",
        source: "openmaptiles",
        "source-layer": "building",
        minzoom: 13,
        paint: {
          "fill-extrusion-color": buildingColor(dark, photoMapOn()),
          "fill-extrusion-height": [
            "interpolate",
            ["linear"],
            ["zoom"],
            13,
            0,
            15.5,
            ["coalesce", ["get", "render_height"], 10],
          ],
          "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
          "fill-extrusion-opacity": photoMapOn() ? 0.9 : 0.96, // solid enough that streets behind don't bleed through
          "fill-extrusion-vertical-gradient": true,
        },
      },
      firstLabel,
    );
  }
  addEntrances(m, dark);
  // Rail lines step back a little: the trip and the subway lines are the stars.
  for (const layer of m.getStyle().layers) {
    if (layer.type !== "line" || !/^railway/.test(layer.id)) continue;
    m.setPaintProperty(layer.id, "line-opacity", dark ? 0.55 : 0.7);
  }
  // Street names: calm and readable, like a nav app. Title case (not shouting), a bit larger
  // as you zoom in, a soft halo, fewer repeats, and side streets only once you're close.
  for (const id of ["highway_name_other", "highway-name-major", "highway-name-minor", "highway-name-path"]) {
    if (!m.getLayer(id)) continue;
    m.setLayoutProperty(id, "text-transform", "none");
    m.setLayoutProperty(id, "text-font", ["Noto Sans Regular"]);
    m.setLayoutProperty(id, "text-size", ["interpolate", ["linear"], ["zoom"], 13, 10.5, 16, 12.5, 18, 14]);
    m.setLayoutProperty(id, "text-letter-spacing", 0.02);
    m.setLayoutProperty(id, "text-pitch-alignment", "viewport"); // upright, not squashed flat when tilted
    m.setLayoutProperty(id, "symbol-spacing", 520);
    m.setLayoutProperty(id, "text-padding", 12);
    m.setLayoutProperty(id, "text-max-angle", 25);
    m.setPaintProperty(id, "text-color", dark ? PALETTE.dark.labelSoft : PALETTE.light.labelSoft);
    m.setPaintProperty(id, "text-halo-color", dark ? PALETTE.dark.halo : PALETTE.light.halo);
    m.setPaintProperty(id, "text-halo-width", 1.4);
    m.setPaintProperty(id, "text-halo-blur", 0.4);
    m.setPaintProperty(id, "text-opacity", [
      "interpolate",
      ["linear"],
      ["zoom"],
      14,
      ["match", ["get", "class"], ["minor", "service", "track", "path"], 0, 1],
      15.5,
      1,
    ]);
  }

  const layers: string[] = [];
  const placeFilter = (id: string, from: number, to: number, kinds: readonly string[] | null) =>
    [
      "all",
      ["has", "name"],
      // Landmarks only (not every clinic and shop); food once you're zoomed in close.
      ["in", ["get", "class"], ["literal", kinds ?? (id === "places-3" ? [...LANDMARKS, ...FOOD] : LANDMARKS)]],
      [">=", ["coalesce", ["get", "rank"], 100], from],
      ["<", ["coalesce", ["get", "rank"], 100], to],
    ] as FilterSpecification;
  // One crisp dot image (drawn at twice the size for sharp screens), tinted per kind.
  if (!m.hasImage("place-dot")) m.addImage("place-dot", placeDot(), { sdf: true, pixelRatio: 2 });
  for (const [id, from, to, minzoom] of PLACE_TIERS) {
    // Dot and name are one symbol: they show and hide together, so zoomed out there are
    // no stray dots without a name, and they fade in instead of popping.
    const fade = ["interpolate", ["linear"], ["zoom"], minzoom, 0, minzoom + 0.6, 1];
    m.addLayer({
      id,
      type: "symbol",
      source: "openmaptiles",
      "source-layer": "poi",
      minzoom,
      filter: placeFilter(id, from, to, null),
      layout: {
        "icon-image": "place-dot",
        "icon-size": ["interpolate", ["linear"], ["zoom"], 13, 0.7, 17, 1],
        "icon-pitch-alignment": "viewport",
        "text-field": ["get", "name"],
        "text-font": ["Noto Sans Regular"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 13, 11, 17, 13],
        "text-variable-anchor": ["top", "bottom", "right", "left"],
        "text-radial-offset": 0.75,
        "text-justify": "auto",
        "text-max-width": 8,
        "text-pitch-alignment": "viewport",
        "symbol-sort-key": ["coalesce", ["get", "rank"], 100], // bigger places win a tie
        "symbol-z-order": "viewport-y",
      },
      paint: {
        "icon-color": PLACE_COLOR as unknown as string,
        "icon-halo-color": dark ? "#0b0f14" : "#ffffff",
        "icon-halo-width": 1.6,
        "icon-opacity": fade as unknown as number,
        "text-color": PLACE_COLOR as unknown as string,
        "text-halo-color": dark ? "#0b0f14" : "#ffffff",
        "text-halo-width": 1.5,
        "text-opacity": fade as unknown as number,
      },
    });
    layers.push(id);
  }
  let popup: InstanceType<MapLib["Popup"]> | null = null;
  let pin: InstanceType<MapLib["Marker"]> | null = null;
  const showPlace = ({ name, lat, lon }: PickedPlace, kind = "", offset = 16) => {
    popup?.remove();
    const go = h("button", { type: "button", class: "btn btn-primary place-go" }, "Go here →");
    go.addEventListener("click", () => {
      popup?.remove();
      onGo?.({ name, lat, lon });
    });
    popup = new maplibre.Popup({ closeButton: false, offset, className: "place-pop", maxWidth: "260px" })
      .setLngLat([lon, lat])
      .setDOMContent(
        h(
          "div",
          {},
          h("strong", { class: "place-name" }, name),
          kind ? h("small", { class: "place-kind" }, kind) : null,
          onGo ? go : null,
        ),
      )
      .addTo(m);
    m.easeTo({ center: [lon, lat], zoom: Math.max(m.getZoom(), 15), duration: 700 });
  };
  m.on("click", (e) => {
    // A live train has its own card (see openExploreMap); don't drop a pin under it.
    if (m.getLayer("trains") && m.queryRenderedFeatures(e.point, { layers: ["trains"] }).length) return;
    if (m.getLayer("buses-near-hit") && m.queryRenderedFeatures(e.point, { layers: ["buses-near-hit"] }).length) return;
    // The trip's own line has its own card too (see openRouteMap).
    if (m.getLayer("trip-hit") && m.queryRenderedFeatures(e.point, { layers: ["trip-hit"] }).length) return;
    const hit = m.queryRenderedFeatures(e.point, { layers: layers.filter((id) => m.getLayer(id)) })[0];
    pin?.remove();
    if (hit && hit.geometry.type === "Point") {
      const [lon, lat] = hit.geometry.coordinates as Position;
      showPlace(
        { name: String(hit.properties?.name ?? "This place"), lat, lon },
        placeLabel(hit.properties?.subclass ?? hit.properties?.class),
      );
      return;
    }
    if (!onGo || m.getZoom() < 13) return;
    // Anywhere else: drop a pin there (a friend's building, a field with no name...).
    const { lng, lat } = e.lngLat;
    pin = new maplibre.Marker({
      element: h(
        "div",
        { class: "drop-pin", "aria-hidden": "true" },
        h("span", { class: "drop-pin-ring" }),
        h("span", { class: "drop-pin-shadow" }),
        h("span", { class: "drop-pin-head" }, h("span", { class: "drop-pin-core" })),
      ),
      anchor: "bottom",
    })
      .setLngLat([lng, lat])
      .addTo(m);
    showPlace({ name: "Dropped pin", lat, lon: lng }, `${lat.toFixed(5)}, ${lng.toFixed(5)}`, 56);
  });
  for (const id of layers) {
    m.on("mouseenter", id, () => (m.getCanvas().style.cursor = "pointer"));
    m.on("mouseleave", id, () => (m.getCanvas().style.cursor = ""));
  }
  return {
    setKinds: (kinds) => {
      for (const [id, from, to, minzoom] of PLACE_TIERS) {
        m.setFilter(id, placeFilter(id, from, to, kinds));
        m.setLayerZoomRange(id, kinds ? 12.5 : minzoom, 24);
      }
    },
    showPlace: (place, kind) => {
      pin?.remove();
      showPlace(place, kind);
    },
    calm: (on) => {
      const names = m
        .getStyle()
        .layers.filter((l) => l.type === "symbol" && "source-layer" in l && l["source-layer"] === "poi");
      for (const l of names) m.setLayoutProperty(l.id, "visibility", on ? "none" : "visible");
    },
  };
}

/** Open the trip full screen on a street map. Closes with the button, Escape, or Back. */
export async function openRouteMap(
  option: PlanOption,
  origin: TripEnd,
  destination: TripEnd,
  onGo?: GoHere,
): Promise<void> {
  const geo = routeGeometry(option, origin, destination);
  const path = smoothLines(geo.lines);
  const dark = prefersDark();
  const still = lessMotion();
  const canvas = h("div", { class: "route-map-canvas" });
  const status = h("p", { class: "route-map-status glass", role: "status" }, "Loading the map…");
  const closeBtn = h("button", { type: "button", class: "route-map-close glass", "aria-label": "Close map" }, "✕");
  let overview = () => undefined as void;
  let flyThrough: (btn: HTMLButtonElement) => void = () => undefined;
  let resetFly: () => void = () => undefined;
  let clearPick: () => void = () => undefined; // closes a tapped leg's card
  let resample: () => void = () => undefined;
  // Ask for the street paths of the walks right away, while the map loads.
  const streets = streetWalks(path, (a, b) => api.walk(a, b));
  const overlay = h(
    "div",
    {
      class: `route-map${dark ? " route-map-dark" : ""}`,
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Trip map",
    },
    canvas,
    status,
    closeBtn,
    tripCard(
      option,
      () => {
        resetFly(); // "Whole trip" ends a paused fly-through; the next one starts over
        overview();
      },
      (btn) => flyThrough(btn),
    ),
  );
  document.body.append(overlay);
  closeBtn.focus();

  let map: { remove(): void } | null = null;
  let stopCity: () => void = () => undefined;
  const close = () => {
    stopCity();
    map?.remove();
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  closeBtn.addEventListener("click", close);
  document.addEventListener("keydown", onKey);

  try {
    const maplibre = await loadMapLibrary();
    if (!overlay.isConnected) return; // closed while loading
    const [[w, s], [e, n]] = geo.bounds;
    const m = new maplibre.Map({
      container: canvas,
      style: dark ? STYLE_DARK : STYLE_LIGHT,
      // Start over the whole city, then fly down to the trip once the map is ready.
      center: [(w + e) / 2, (s + n) / 2],
      zoom: still ? 13 : 10.5,
      attributionControl: false, // added at the top, so it doesn't cover the trip card
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2), // keeps the fly-through smooth on a phone
      maxPitch: 78, // the fly-through looks out to the horizon
    });
    map = m;
    // Room for the glass card at the bottom and the close button at the top.
    const padding = { top: 90, bottom: 190, left: 48, right: 48 };
    overview = () => {
      // Frame the trip seen from straight above, then tilt: a tilted view shows more toward
      // the horizon, so the trip still fits.
      const cam = m.cameraForBounds(geo.bounds, { padding, maxZoom: 16, bearing: -17 });
      if (!cam) return;
      const zoom = Math.min(16, (cam.zoom ?? 12) + 0.4);
      m.flyTo({ ...cam, zoom, pitch: 52, duration: still ? 0 : OVERVIEW_MS, essential: true });
    };
    // Fly-through: a little train runs the trip over the city at night, with the camera
    // behind and above it. The camera never goes through a building: see flight.ts.
    let sample = pathSampler(path);
    let plan = flightPlan(path);
    const stopNames = option.steps
      .filter((x) => x.kind === "ride" && x.stops.length >= 2)
      .map((x) => x.stops.map((y) => y.name));
    let stops = stopShares(path, stopNames);
    const night = nightCity(m);
    // The route as a point every 15 m or so: what the buildings keep clear of.
    const trail = (): Position[] => {
      const n = Math.max(2, Math.min(4000, Math.ceil(plan.meters / 15)));
      const line = Array.from({ length: n + 1 }, (_, i) => sample(i / n).at);
      // And the track behind each first stop, where the train stands before it pulls out.
      for (const leg of plan.legs) {
        if (!leg.ride) continue;
        const a = sample(leg.from + 1 / plan.meters).at;
        const b = sample(leg.from + 30 / plan.meters).at;
        for (let k = 0.5; k * 29 < CAR_GAP_M * TRAIN_CARS; k += 0.5)
          line.push([a[0] - (b[0] - a[0]) * k, a[1] - (b[1] - a[1]) * k]);
      }
      return line;
    };
    const city = cityLayer("fly-city", trail());
    stopCity = () => city.stop();
    const vehicle = vehicleLayer("fly-vehicle", 1, true);
    resample = () => {
      sample = pathSampler(path);
      plan = flightPlan(path);
      stops = stopShares(path, stopNames);
      city.route(trail());
    };
    let flying = 0; // animation frame, 0 when not flying
    const puckEl = h("div", { class: "map-puck", "aria-hidden": "true" });
    const puck = new maplibre.Marker({ element: puckEl });
    // The sign of the next stop, standing over it.
    const signEl = h("div", { class: "fly-sign", "aria-hidden": "true" });
    const sign = new maplibre.Marker({ element: signEl, anchor: "bottom", offset: [0, -6] });
    let signed = "";
    let progress = 0; // how far the last fly-through got (0..1 of its time), so a pause can resume
    const land = (btn: HTMLButtonElement | null) => {
      if (flying) cancelAnimationFrame(flying);
      flying = 0;
      if (progress <= 0 || progress >= 1) {
        puck.remove(); // paused: everything stays where it stopped
        hud.hidden = true;
        sign.remove();
        signed = "";
        vehicle.place([], "", false);
        // Day comes back once the camera has climbed: up close, the map would flash blank
        // while it loads its daytime buildings.
        setTimeout(
          () => {
            if (overlay.isConnected && !flying && (progress <= 0 || progress >= 1)) fx(false);
          },
          still ? 0 : OVERVIEW_MS,
        );
      }
      overlay.classList.remove("is-flying");
      puckEl.classList.remove("arrived");
      if (btn) btn.textContent = progress > 0 && progress < 1 ? "▶ Resume" : "▶ Fly through";
    };
    // Paused: stay right where it stopped so you can look around; the button resumes.
    const pause = () => {
      if (flying) land(flyBtn);
    };
    // While flying: a banner saying what you're doing on this leg, the next stop, and how far
    // along the trip you are.
    const hudLeg = h("div", { class: "fly-hud-leg" });
    const hudBar = h("div", { class: "fly-hud-bar" });
    const hud = h(
      "div",
      { class: "fly-hud glass", role: "status", hidden: true },
      hudLeg,
      h("div", { class: "fly-hud-track" }, hudBar),
    );
    overlay.append(h("div", { class: "fly-shade", "aria-hidden": "true" }), hud);
    let shownLeg = -1;
    let hudNote: HTMLElement | null = null;
    const showLeg = (leg: number) => {
      if (leg === shownLeg) return;
      shownLeg = leg;
      const p = path.features[leg]?.properties ?? {};
      const to = String(p.to ?? "");
      hudNote = p.kind === "ride" ? h("small", {}) : null;
      hudLeg.replaceChildren(
        ...(p.kind === "ride"
          ? [
              bullet(String(p.route ?? ""), "md"),
              h("span", {}, h("strong", {}, to ? `Riding to ${to}` : "Riding"), hudNote),
            ]
          : [hudIcon(WALK_ICON), h("span", {}, h("strong", {}, to ? `Walking to ${to}` : "Walking"))]),
      );
      hudLeg.classList.remove("is-new");
      void hudLeg.offsetWidth; // restart the slide-in
      hudLeg.classList.add("is-new");
    };
    const showStop = (leg: number, f: number, color: string) => {
      const left = stops.filter((x) => x.leg === leg && x.at > f + 1e-6);
      const next = left[0];
      if (hudNote) {
        const note = !next ? "Get off here" : left.length === 1 ? "Your stop is next" : `${left.length} stops to go`;
        if (hudNote.textContent !== note) hudNote.textContent = note;
      }
      const key = next ? `${leg}:${next.name}` : "";
      if (key === signed) return;
      signed = key;
      if (!next) return void sign.remove();
      signEl.style.setProperty("--c", color);
      signEl.replaceChildren(h("span", { class: "fly-sign-name" }, next.name));
      sign.setLngLat(next.point).addTo(m);
    };
    const tailSource = () => m.getSource("fly-tail") as { setData(d: object): void } | undefined;
    const fx = (on: boolean) => {
      hud.hidden = !on;
      shownLeg = -1;
      signed = "";
      overlay.classList.toggle("is-night", on);
      if (!on) {
        sign.remove();
        vehicle.place([], "", false);
      }
      if (!m.getLayer("trip-ride-glow")) return;
      city.show(on);
      if (on) night.fall();
      else night.lift();
      // The line becomes a thin lit track; the train is the thing to look at.
      m.setPaintProperty("trip-ride-glow", "line-opacity", on ? 0.35 : dark ? 0.75 : 0.35);
      m.setPaintProperty("trip-ride-flow", "line-opacity", on ? 0 : 0.7);
      m.setPaintProperty("trip-ride-casing", "line-opacity", on ? 0 : 1);
      m.setPaintProperty("trip-ride", "line-width", on ? 5 : RIDE_WIDTH);
      m.setPaintProperty("trip-walk", "line-color", on || dark ? "#dbe4ee" : "#3d4650");
      for (const id of ["trip-stop-names", "trip-via"]) m.setLayoutProperty(id, "visibility", on ? "none" : "visible");
      if (!on) tailSource()?.setData({ type: "FeatureCollection", features: [] });
    };
    // The sunset is painted over the map, so it follows the camera: across as you turn, and
    // gone when you look down from higher up and the horizon leaves the screen.
    m.on("move", () => {
      if (!overlay.classList.contains("is-night")) return;
      const low = Math.max(0, Math.min(1, (m.getPitch() - 64) / (FLY_PITCH - 64)));
      overlay.style.setProperty("--dusk-sky", low.toFixed(2));
      overlay.style.setProperty("--sun", `${sunAcross(m.getBearing(), canvas.clientWidth / canvas.clientHeight)}%`);
    });
    let flyBtn: HTMLButtonElement | null = null;
    let waiting = false; // for the map to load, to take off
    resetFly = () => {
      progress = 0;
      land(flyBtn);
    };
    /** Zoom for this kind of leg, pulled back as far as it takes to clear every roof. */
    const flyZoom = (ride: boolean) =>
      safeZoom(ride ? RIDE_ZOOM : WALK_ZOOM, FLY_PITCH, (s + n) / 2, m.getContainer().clientHeight);
    /** The cars behind the front one, each where the line was: they bend round the curves. */
    const carsAt = (f: number, leg: { from: number }, bus: boolean): Car[] => {
      const count = bus ? 1 : TRAIN_CARS;
      const meters = (x: number) => x / plan.meters;
      return Array.from({ length: count }, (_, i) => {
        const middle = f - meters(CAR_GAP_M * (i + 0.5));
        if (middle - meters(10) > leg.from) {
          const back = sample(middle - meters(10)).at;
          const front = sample(Math.min(1, middle + meters(10))).at;
          return { at: sample(middle).at, heading: headingBetween(back, front) };
        }
        // Still in the station: lined up straight behind the first bit of track.
        const a = sample(leg.from + meters(1)).at;
        const b = sample(leg.from + meters(30)).at;
        const k = (middle - leg.from) / meters(29);
        return { at: [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k], heading: headingBetween(a, b) };
      });
    };
    flyThrough = (btn) => {
      flyBtn = btn;
      if (flying) {
        pause();
        return;
      }
      // Tapped before the map was up: there's no city to fly over yet. Take off when there is.
      if (!m.getLayer("fly-vehicle")) {
        if (!waiting) m.once("load", () => overlay.isConnected && flyThrough(btn));
        waiting = true;
        btn.textContent = "Getting ready…";
        return;
      }
      if (progress >= 1) progress = 0;
      clearPick();
      const from = progress;
      const { duration } = plan;
      btn.textContent = "❚❚ Pause";
      const ahead = LOOK_AHEAD_M / plan.meters;
      const lead = LEAD_M / plan.meters;
      const legAt = (f: number) => plan.legs[sample(f).leg];
      const start = plan.at(from * duration);
      const first = sample(start);
      let looked = 0;
      // Face down the line: from here toward a point a little way ahead.
      let heading = headingBetween(first.at, sample(Math.min(1, start + ahead)).at);
      let zoomNow = flyZoom(!!legAt(start)?.ride);
      let cam: Position = sample(Math.min(1, start + lead)).at;
      puck.setLngLat(first.at).addTo(m);
      fx(true);
      overlay.classList.add("is-flying");
      showLeg(first.leg);
      const settle = still ? 0 : from > 0 ? 700 : 2400;
      m.easeTo({ center: cam, zoom: zoomNow, pitch: FLY_PITCH, bearing: heading, duration: settle, essential: true });
      // Start the clock as if we'd already flown `from` of the way.
      const begin = performance.now() + settle - from * duration;
      let lastT = begin;
      let since = 0; // when we started counting frames
      let frames = 0;
      let slow = 0; // seconds in a row it couldn't keep up
      const frame = (now: number) => {
        if (!overlay.isConnected) return;
        // A phone that can't keep up gets a slightly softer picture instead of a jerky one.
        if (now > begin + from * duration && ++frames === 1) since = now;
        else if (frames > 60) {
          const ms = (now - since) / (frames - 1);
          frames = 0;
          slow = ms > SLOW_FRAME_MS ? slow + 1 : 0;
          if (slow >= 3 && m.getPixelRatio() > 1.3) {
            slow = 0;
            m.setPixelRatio(Math.max(1.25, m.getPixelRatio() - 0.35));
          }
        }
        const k = Math.max(from, Math.min(1, (now - begin) / duration));
        progress = k;
        const f = plan.at(k * duration);
        if (now - looked > 250) {
          looked = now;
          city.look(sample(plan.at(k * duration + 2500)).at); // where you'll be in a moment
        }
        const here = sample(f);
        const leg = legAt(f);
        const ride = !!leg?.ride;
        const bus = path.features[here.leg]?.properties.mode === "bus";
        puckEl.style.setProperty("--puck", here.color);
        puckEl.classList.toggle("is-hidden", ride); // on a ride, the train is you
        puck.setLngLat(here.at);
        vehicle.place(ride && leg ? carsAt(f, leg, bus) : [], here.color, bus);
        showLeg(here.leg);
        showStop(here.leg, f, here.color);
        hudBar.style.width = `${(f * 100).toFixed(1)}%`;
        hudBar.style.background = here.color;
        const comet = tail(path, f - TAIL_M / plan.meters, f);
        comet.properties.color = here.color;
        tailSource()?.setData(comet);
        if (now >= begin + from * duration) {
          // Smoothing by elapsed time, not per frame, so it glides the same at 30 or 120 fps.
          // The camera looks a little ahead of the train and turns toward where the line is
          // going, like a driver looking down the road, instead of snapping to each bend.
          const dt = Math.max(0, Math.min(64, now - lastT));
          lastT = now;
          const follow = 1 - Math.exp(-dt / 320);
          const turn = 1 - Math.exp(-dt / 1100);
          const aim = sample(Math.min(1, f + lead)).at;
          cam = [cam[0] + (aim[0] - cam[0]) * follow, cam[1] + (aim[1] - cam[1]) * follow];
          // Not past the end of this leg: braking into a station, keep facing the platform
          // instead of swinging round to the walk that comes next.
          const limit = ride && leg ? leg.to : 1;
          const far = limit - f > 60 / plan.meters ? sample(Math.min(limit, f + ahead)).at : here.at;
          if (far[0] !== here.at[0] || far[1] !== here.at[1])
            heading = turnToward(heading, headingBetween(here.at, far), turn);
          zoomNow += (flyZoom(ride) - zoomNow) * (1 - Math.exp(-dt / 1200));
          // A slow sway to either side, so the skyline slides past instead of standing still.
          const sway = still ? 0 : Math.sin((k * duration) / 4200) * 9 * Math.min(1, (k * duration) / 4000);
          m.jumpTo({ center: cam, bearing: heading + sway, zoom: zoomNow, pitch: FLY_PITCH });
        }
        if (k < 1) flying = requestAnimationFrame(frame);
        else {
          // Arrived: a burst at the destination, a slow turn around it, then rise back to the
          // whole trip.
          flying = 0;
          puckEl.classList.remove("is-hidden");
          puckEl.classList.add("arrived");
          hudLeg.replaceChildren(hudIcon(PIN_ICON), h("strong", {}, "You're there"));
          const stay = still ? 0 : 3200;
          if (stay)
            m.easeTo({
              center: here.at,
              bearing: m.getBearing() + 55,
              pitch: FLY_PITCH,
              duration: stay,
              easing: (x) => x * (2 - x),
              essential: true,
            });
          setTimeout(() => {
            if (!overlay.isConnected || flying) return;
            land(btn);
            overview();
          }, stay);
        }
      };
      flying = requestAnimationFrame(frame);
    };
    // Any touch on the map pauses it: a drag, a pinch, a twist, or just a tap to stop and look.
    const surface = m.getCanvasContainer();
    let pausedByTap = false;
    surface.addEventListener("pointerdown", () => {
      pausedByTap = flying !== 0;
      pause();
    });
    // The tap that paused it is just a pause: don't also drop a pin or open a station there.
    surface.addEventListener(
      "click",
      (e) => {
        if (pausedByTap) e.stopPropagation();
        pausedByTap = false;
      },
      true,
    );
    surface.addEventListener("wheel", pause, { passive: true });
    m.on("dragstart", pause);
    m.addControl(new maplibre.NavigationControl({ showCompass: true, visualizePitch: true }), "top-right");
    m.addControl(new maplibre.AttributionControl({ compact: true }), "top-left");
    m.addControl(
      new maplibre.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }),
      "top-right",
    );
    // One missing tile (a slow connection, a gap in the photos) isn't worth a message: only
    // say something if the map itself didn't come up.
    m.on("error", (e) => {
      if ("tile" in e || m.loaded()) return;
      status.textContent = "Some of the map couldn't load. The route is still drawn.";
      status.hidden = false;
    });
    m.on("load", () => {
      status.hidden = true;
      // The credits start folded to an (i), like other map apps.
      overlay.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
      dressMap(m, maplibre, dark, (place) => {
        close();
        onGo?.(place);
      });

      // The route starts empty and traces itself in once the camera lands.
      m.addSource("trip-lines", { type: "geojson", data: still ? path : traced(path, 0) });
      m.addSource("trip-via", { type: "geojson", data: viaStops(option) });
      m.addSource("trip-stops", { type: "geojson", data: geo.stops });
      const ride: FilterSpecification = ["==", ["get", "kind"], "ride"];
      const round = { "line-cap": "round", "line-join": "round" } as const;
      // Under the route and the names: neither is ever hidden by a building.
      const order = m.getStyle().layers;
      m.addLayer(city, order[order.findIndex((l) => l.id === "building-3d") + 1]?.id);
      m.addLayer(city.ground, city.id);
      city.look(sample(0).at); // ready by the time you press Fly through
      m.addLayer({
        id: "trip-walk",
        type: "line",
        source: "trip-lines",
        filter: ["==", ["get", "kind"], "walk"],
        layout: round,
        paint: {
          "line-color": dark ? "#dbe4ee" : "#3d4650",
          "line-width": ["interpolate", ["exponential", 1.4], ["zoom"], 11, 3.5, 14, 4.5, 17, 8],
          "line-dasharray": [0.01, 2],
        },
      });
      // Each line glows in its own color: a wide blurred band under a crisp core.
      m.addLayer({
        id: "trip-ride-glow",
        type: "line",
        source: "trip-lines",
        filter: ride,
        layout: round,
        paint: {
          "line-color": ["get", "color"],
          "line-width": 24,
          "line-blur": 14,
          "line-opacity": dark ? 0.75 : 0.35,
        },
      });
      m.addLayer({
        id: "trip-ride-casing",
        type: "line",
        source: "trip-lines",
        filter: ride,
        layout: round,
        paint: {
          "line-color": dark ? "#0b0f14" : "#ffffff",
          "line-width": ["interpolate", ["exponential", 1.4], ["zoom"], 11, 9, 14, 13, 17, 20],
        },
      });
      m.addLayer({
        id: "trip-ride",
        type: "line",
        source: "trip-lines",
        filter: ride,
        layout: round,
        paint: { "line-color": ["get", "color"], "line-width": RIDE_WIDTH },
      });
      m.addLayer({
        id: "trip-ride-flow",
        type: "line",
        source: "trip-lines",
        filter: ride,
        layout: round,
        paint: { "line-color": "#ffffff", "line-width": 2, "line-opacity": 0.5, "line-dasharray": FLOW[0] },
      });
      // The fly-through's comet tail: a colored halo with a core fading to white at the puck.
      m.addSource("fly-tail", {
        type: "geojson",
        lineMetrics: true,
        data: { type: "FeatureCollection", features: [] },
      });
      m.addLayer({
        id: "fly-tail-glow",
        type: "line",
        source: "fly-tail",
        layout: round,
        paint: { "line-color": ["get", "color"], "line-width": 18, "line-blur": 12, "line-opacity": 0.6 },
      });
      m.addLayer({
        id: "fly-tail-core",
        type: "line",
        source: "fly-tail",
        layout: round,
        paint: {
          "line-width": 5,
          "line-gradient": [
            "interpolate",
            ["linear"],
            ["line-progress"],
            0,
            "rgba(255,255,255,0)",
            0.6,
            "rgba(255,255,255,0.55)",
            1,
            "rgba(255,255,255,1)",
          ],
        },
      });
      m.addLayer({
        id: "trip-via",
        type: "circle",
        source: "trip-via",
        minzoom: 11.5,
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 11.5, 2, 15, 4],
          "circle-color": "#ffffff",
          "circle-stroke-width": 1.5,
          "circle-stroke-color": ["get", "color"],
        },
      });
      m.addLayer({
        id: "trip-stops",
        type: "circle",
        source: "trip-stops",
        filter: ["!", ["in", ["get", "role"], ["literal", ["start", "end"]]]],
        paint: {
          // Entrances are small dots; stations where you get on and off are big rings.
          "circle-radius": ["case", ["==", ["get", "role"], "entrance"], 4, 7.5],
          "circle-color": dark ? "#0b0f14" : "#ffffff",
          "circle-stroke-width": ["case", ["==", ["get", "role"], "entrance"], 2, 4],
          "circle-stroke-color": ["coalesce", ["get", "color"], dark ? "#dbe4ee" : "#15191e"],
          "circle-pitch-alignment": "map",
        },
      });
      m.addLayer({
        id: "trip-stop-names",
        type: "symbol",
        source: "trip-stops",
        filter: ["!=", ["get", "role"], "entrance"],
        layout: {
          "text-field": ["get", "name"],
          "text-font": ["Noto Sans Bold"],
          "text-size": 13,
          // Two stops close together (get off the train, walk to the bus) used to print
          // their names on top of each other: each name now takes whichever side is free.
          "text-variable-anchor": ["top", "bottom", "right", "left"],
          "text-radial-offset": 1.1,
          "text-justify": "auto",
          "text-allow-overlap": false,
          "text-padding": 1,
        },
        paint: {
          "text-color": dark ? "#f2f5f8" : "#15191e",
          "text-halo-color": dark ? "#0b0f14" : "#ffffff",
          "text-halo-width": 2,
        },
      });

      m.addLayer(vehicle);

      // Tap the route: that leg lights up, the rest steps back, and a card says what it is.
      // A wide invisible line on top makes it easy to hit with a thumb.
      m.addLayer({
        id: "trip-hit",
        type: "line",
        source: "trip-lines",
        layout: round,
        paint: { "line-color": "#000000", "line-width": 32, "line-opacity": 0 },
      });
      let legPop: InstanceType<MapLib["Popup"]> | null = null;
      const unpick = () => {
        const open = legPop;
        legPop = null; // before remove(): its "close" event calls back here
        open?.remove();
        for (const id of ["trip-ride", "trip-ride-casing", "trip-walk"]) m.setPaintProperty(id, "line-opacity", 1);
      };
      clearPick = unpick;
      m.on("click", "trip-hit", (e) => {
        if (flying) return;
        const f = e.features?.[0];
        if (!f) return;
        const p = f.properties as Record<string, string | number | undefined>;
        const ride = p.kind === "ride";
        unpick();
        haptic();
        // This leg at full strength, the others faded.
        const same: FilterSpecification = ride
          ? ["all", ["==", ["get", "route"], String(p.route)], ["==", ["get", "from"], String(p.from)]]
          : ["==", ["get", "to"], String(p.to ?? "")];
        const fade = ["case", same, 1, 0.3] as unknown as ExpressionSpecification;
        for (const id of ["trip-ride", "trip-ride-casing", "trip-walk"]) m.setPaintProperty(id, "line-opacity", fade);
        const stops = Number(p.stopCount ?? 0);
        const mins = Number(p.minutes ?? 0);
        const what = vehicleOf(String(p.route ?? ""));
        const card = ride
          ? h(
              "div",
              { class: "leg-pop" },
              h(
                "div",
                { class: "leg-pop-head" },
                bullet(String(p.route ?? ""), "sm"),
                h("strong", {}, `${String(p.from)} → ${String(p.to)}`),
              ),
              h(
                "span",
                {},
                [
                  `${stops} stop${stops === 1 ? "" : "s"} on the ${what}`,
                  mins ? `${mins} min` : "",
                  p.toward ? `toward ${String(p.toward)}` : "",
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            )
          : h("div", { class: "leg-pop" }, h("strong", {}, p.to ? `Walk to ${String(p.to)}` : "Walk"));
        legPop = new maplibre.Popup({ closeButton: false, offset: 14, className: "place-pop", maxWidth: "280px" })
          .setLngLat(e.lngLat)
          .setDOMContent(card)
          .addTo(m);
        legPop.on("close", () => {
          if (legPop) unpick();
        });
      });
      m.on("mouseenter", "trip-hit", () => (m.getCanvas().style.cursor = "pointer"));
      m.on("mouseleave", "trip-hit", () => (m.getCanvas().style.cursor = ""));

      // You (a pulsing dot) and where you're going (a pin).
      for (const f of geo.stops.features) {
        const role = f.properties.role;
        if (role !== "start" && role !== "end") continue;
        const el =
          role === "start"
            ? h("div", { class: "map-you", "aria-hidden": "true" })
            : h("div", { class: "map-pin", "aria-hidden": "true" }, h("span", {}, "★"));
        new maplibre.Marker({ element: el, anchor: role === "end" ? "bottom" : "center" })
          .setLngLat(f.geometry.coordinates as Position)
          .addTo(m);
      }

      followTrains(m, option, overlay, still);
      if (!still) {
        let i = 0;
        let last = 0;
        const flow = (now: number) => {
          if (!overlay.isConnected) return;
          // Not in the fly-through: you can't see it there, and it would redraw the whole city.
          if (now - last >= FLOW_STEP_MS && !overlay.classList.contains("is-night")) {
            last = now;
            i = (i + 1) % FLOW.length;
            m.setPaintProperty("trip-ride-flow", "line-dasharray", FLOW[i]);
          }
          requestAnimationFrame(flow);
        };
        requestAnimationFrame(flow);
      }
      overview(); // the fly-in
      const tripLines = () => m.getSource("trip-lines") as { setData(d: object): void } | undefined;
      let drawing = !still; // while the trip draws itself in, each frame already reads `path`
      if (!still) {
        m.once("moveend", () => {
          const start = performance.now();
          const step = (now: number) => {
            if (!overlay.isConnected) return;
            const k = Math.min(1, (now - start) / DRAW_MS);
            tripLines()?.setData(traced(path, 1 - (1 - k) ** 3));
            if (k < 1) requestAnimationFrame(step);
            else drawing = false;
          };
          requestAnimationFrame(step);
        });
      }
      // The walks' street paths arrive: redraw them and let the fly-through walk the streets too.
      void streets.then((changed) => {
        if (!changed || !overlay.isConnected) return;
        resample();
        if (!drawing) tripLines()?.setData(path);
      });
    });
  } catch {
    status.textContent = "The map needs a connection. The step-by-step route below works offline.";
  }
}

const MIDTOWN: Position = [-73.9855, 40.758];

/**
 * Look around: a full-screen 3D map of where you are (or Midtown), with the places around
 * you. Tap one and "Go here" plans the trip there.
 */
/** GeoJSON for nearby bus routes: one line per direction, colored like the route's bullet. */
export function busFeatures(buses: NearbyBus[]): { type: "FeatureCollection"; features: Feature[] } {
  return {
    type: "FeatureCollection",
    features: buses.flatMap((b) =>
      b.lines.map((run): Feature => ({
        type: "Feature",
        properties: {
          route: b.route,
          label: b.label || b.route,
          text: b.text_color.startsWith("#") ? b.text_color : `#${b.text_color}`,
          name: b.name,
          agency: b.agency,
          color: b.color.startsWith("#") ? b.color : `#${b.color}`,
        },
        geometry: { type: "LineString", coordinates: run },
      })),
    ),
  };
}

/** Draw (or redraw) the bus routes near you, under the trains, with their names along the line. */
function showBuses(m: MapInstance, maplibre: MapLib, buses: NearbyBus[]): void {
  const data = busFeatures(buses);
  const existing = m.getSource("buses-near") as { setData(d: object): void } | undefined;
  if (existing) {
    existing.setData(data);
    return;
  }
  const before = m.getLayer("trains") ? "trains" : undefined;
  m.addSource("buses-near", { type: "geojson", data });
  m.addLayer(
    {
      id: "buses-near-casing",
      type: "line",
      source: "buses-near",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#ffffff",
        "line-opacity": 0.55,
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 3, 16, 7],
      },
    },
    before,
  );
  m.addLayer(
    {
      id: "buses-near",
      type: "line",
      source: "buses-near",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": ["get", "color"],
        "line-opacity": 0.9,
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.6, 16, 4],
        "line-dasharray": [2, 1.2],
      },
    },
    before,
  );
  m.addLayer(
    {
      id: "buses-near-names",
      type: "symbol",
      source: "buses-near",
      minzoom: 13.5,
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 260,
        "text-field": ["get", "label"],
        "text-font": ["Noto Sans Bold"],
        "text-size": 12,
        "text-keep-upright": true,
      },
      paint: { "text-color": "#ffffff", "text-halo-color": ["get", "color"], "text-halo-width": 3 },
    },
    before,
  );
  // A wide, invisible strip along each line, so a fingertip finds it.
  m.addLayer(
    {
      id: "buses-near-hit",
      type: "line",
      source: "buses-near",
      paint: { "line-color": "#000000", "line-opacity": 0.01, "line-width": 24 },
    },
    before,
  );
  // Tap a bus line: which route it is.
  m.on(
    "click",
    "buses-near-hit",
    (e: { lngLat: { lng: number; lat: number }; features?: { properties: Record<string, string> }[] }) => {
      const p = e.features?.[0]?.properties;
      if (!p) return;
      new maplibre.Popup({ closeButton: false, offset: 8, className: "place-pop train-pop", maxWidth: "260px" })
        .setLngLat([e.lngLat.lng, e.lngLat.lat])
        .setDOMContent(
          h(
            "div",
            { class: "train-card" },
            h(
              "div",
              { class: "train-card-head" },
              h(
                "span",
                { class: "map-bus-pill", style: `background:${p.color};color:${p.text}` },
                p.label ?? p.route ?? "",
              ),
              h(
                "div",
                {},
                h("strong", {}, p.name ?? p.route ?? "Bus"),
                h(
                  "small",
                  { class: "place-kind" },
                  p.agency === "Suffolk"
                    ? "Suffolk County Transit · route map only, no live times"
                    : `${p.agency === "NICE" ? "NICE bus" : "MTA bus"} · stops near you`,
                ),
              ),
            ),
          ),
        )
        .addTo(m);
    },
  );
}

export async function openExploreMap(onGo: GoHere): Promise<void> {
  const dark = prefersDark();
  const still = lessMotion();
  const canvas = h("div", { class: "route-map-canvas" });
  const status = h("p", { class: "route-map-status glass", role: "status" }, "Loading the map…");
  const closeBtn = h("button", { type: "button", class: "route-map-close glass", "aria-label": "Close map" }, "✕");
  const spot = spotPicker(
    (place) => {
      close();
      onGo(place);
    },
    // A stop's name: show that stop on the map, with its own "Go here".
    (stop) => controls?.showPlace({ name: stop.name, lat: stop.lat, lon: stop.lon }, "Stop"),
    (stop, side) => {
      close();
      planWith(stop, side);
    },
  );
  // Search and filters float at the top, in glass.
  let controls: PlaceControls | null = null;
  const search = h("input", {
    type: "search",
    class: "explore-search-input",
    placeholder: "Search a place or address",
    "aria-label": "Search the map",
    autocomplete: "off",
    enterkeyhint: "search",
  }) as HTMLInputElement;
  const results = h("ul", { class: "explore-results glass", role: "listbox", hidden: true });
  let searchCtrl: AbortController | null = null;
  let searchTimer = 0;
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    const q = search.value.trim();
    if (q.length < 3) {
      results.hidden = true;
      return;
    }
    searchTimer = window.setTimeout(() => {
      searchCtrl?.abort();
      searchCtrl = new AbortController();
      api
        .places(q, searchCtrl.signal)
        .then((found) => {
          results.replaceChildren(
            ...found.slice(0, 6).map((p) =>
              h(
                "li",
                {},
                h(
                  "button",
                  {
                    type: "button",
                    role: "option",
                    onclick: () => {
                      results.hidden = true;
                      search.value = p.name;
                      search.blur();
                      controls?.showPlace({ name: p.name, lat: p.lat, lon: p.lon }, p.detail);
                    },
                  },
                  h("strong", {}, p.name),
                  p.detail ? h("small", {}, p.detail) : null,
                ),
              ),
            ),
          );
          results.hidden = found.length === 0;
        })
        .catch(() => undefined);
    }, 300);
  });
  const chips = h("div", { class: "explore-chips", role: "group", "aria-label": "Show only" });
  const chip = (label: string, kinds: readonly string[] | null) => {
    const b = h(
      "button",
      { type: "button", class: `chip glass${kinds ? "" : " chip-on"}`, "aria-pressed": String(!kinds) },
      KIND_ICONS[label] ? icon(KIND_ICONS[label], 16) : null,
      label,
    );
    b.addEventListener("click", () => {
      for (const other of chips.children) {
        other.classList.toggle("chip-on", other === b);
        other.setAttribute("aria-pressed", String(other === b));
      }
      controls?.setKinds(kinds);
    });
    return b;
  };
  chips.append(chip("All", null), ...Object.entries(PLACE_KINDS).map(([label, kinds]) => chip(label, kinds)));
  const top = h(
    "div",
    { class: "explore-top" },
    h("div", { class: "explore-search glass" }, icon("search", 18), search),
    results,
    chips,
  );
  const overlay = h(
    "div",
    {
      class: `route-map explore-map${dark ? " route-map-dark" : ""}`,
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Explore map",
    },
    canvas,
    status,
    closeBtn,
    top,
    spot.pin,
    spot.sheet,
  );
  document.body.append(overlay);
  closeBtn.focus();
  let map: { remove(): void } | null = null;
  const close = () => {
    map?.remove();
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  closeBtn.addEventListener("click", close);
  document.addEventListener("keydown", onKey);

  try {
    const maplibre = await loadMapLibrary();
    if (!overlay.isConnected) return;
    const m = new maplibre.Map({
      container: canvas,
      style: dark ? STYLE_DARK : STYLE_LIGHT,
      center: MIDTOWN,
      zoom: still ? 15.3 : 11,
      attributionControl: false,
      maxPitch: 70,
    });
    map = m;
    m.addControl(new maplibre.NavigationControl({ showCompass: true, visualizePitch: true }), "top-right");
    const locate = new maplibre.GeolocateControl({
      positionOptions: { enableHighAccuracy: true },
      trackUserLocation: true,
      fitBoundsOptions: { maxZoom: 15.5 },
    });
    m.addControl(locate, "top-right");
    m.addControl(new maplibre.AttributionControl({ compact: true }), "top-left");
    // One missing tile (a slow connection, a gap in the photos) isn't worth a message: only
    // say something if the map itself didn't come up.
    m.on("error", (e) => {
      if ("tile" in e || m.loaded()) return;
      status.textContent = "Some of the map couldn't load.";
      status.hidden = false;
    });
    m.on("load", () => {
      status.hidden = true;
      overlay.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
      controls = dressMap(m, maplibre, dark, (place) => {
        close();
        onGo(place);
      });
      spot.watch(m);
      // Open on the whole network, then glide down into Midtown at a gentle tilt.
      const dive = () =>
        m.flyTo({
          center: MIDTOWN,
          zoom: 15.2,
          pitch: 48,
          bearing: -28,
          duration: still ? 0 : 3400,
          curve: 1.2,
          essential: true,
        });
      void localPlanner()
        // Under the buildings: close up, the lines run down the avenues between the towers.
        .then((p) => {
          addNetwork(m, p.data, dark, m.getLayer("building-3d") ? "building-3d" : undefined);
          // Every subway train, live, gliding along. The LIRR's feed isn't in this view.
          const subway = Object.entries(p.data.routes)
            .filter(([, r]) => !r.mode || r.mode === "subway")
            .map(([id]) => id);
          showTrains(m, subway, networkTrainFeatures, overlay, still, true);
          // Tap a train: which one, where it's going next, and how its line is running.
          const status = new Map<string, LineStatus>();
          void api
            .status()
            .then((d) => d.lines.forEach((l) => status.set(l.route, l)))
            .catch(() => undefined);
          let card: InstanceType<MapLib["Popup"]> | null = null;
          m.on("click", (e) => {
            const f = m.getLayer("trains") ? m.queryRenderedFeatures(e.point, { layers: ["trains"] })[0] : undefined;
            card?.remove();
            if (!f || f.geometry.type !== "Point") return;
            const t = f.properties ?? {};
            const route = String(t.route);
            const line = status.get(route);
            const where = p.name(String(t.next_stop));
            const mins = Math.max(0, Math.round(Number(t.eta_s) / 60));
            card = new maplibre.Popup({
              closeButton: false,
              offset: 14,
              className: "place-pop train-pop",
              maxWidth: "260px",
            })
              .setLngLat(f.geometry.coordinates as Position)
              .setDOMContent(
                h(
                  "div",
                  { class: "train-card" },
                  h(
                    "div",
                    { class: "train-card-head" },
                    bullet(route, "lg"),
                    h(
                      "div",
                      {},
                      h("strong", {}, `${routeName(route)}`),
                      h("small", { class: "place-kind" }, directionLabel(String(t.direction))),
                    ),
                  ),
                  h(
                    "p",
                    { class: "train-card-next" },
                    Number(t.at_station)
                      ? `At ${where} now`
                      : `Next: ${where} · ${mins <= 0 ? "arriving" : `${mins} min`}`,
                  ),
                  line
                    ? h(
                        "span",
                        { class: `train-state sev-${severityClass(line.severity)}` },
                        h("span", { class: "dot", "aria-hidden": "true" }),
                        line.status,
                      )
                    : null,
                ),
              )
              .addTo(m);
          });
        })
        .catch(() => undefined)
        // Already allowed to know where you are: fly to you instead of Midtown.
        .finally(
          () =>
            void locationAllowed().then((ok) =>
              ok ? locate.trigger() : still ? dive() : window.setTimeout(dive, 600),
            ),
        );
      // Wherever you are, the bus routes around you, in their colors. Asked again only
      // once you've moved a few blocks.
      let busesAt: Position | null = null;
      locate.on("geolocate", (e: { coords: { latitude: number; longitude: number } }) => {
        const here: Position = [e.coords.longitude, e.coords.latitude];
        if (busesAt && distanceM(busesAt[1], busesAt[0], here[1], here[0]) < 300) return;
        busesAt = here;
        void api
          .busesNearby(here[1], here[0])
          .then((buses) => showBuses(m, maplibre, buses))
          .catch(() => undefined);
      });
    });
  } catch {
    status.textContent = "The map needs a connection.";
  }
}

/**
 * The live map across the top of Plan a trip, like a maps app's home screen: real aerial
 * photos and 3D buildings around you (or Midtown, without location), turning slowly. It's a
 * picture you can tap, not a map you pan: the page under it still scrolls. Tapping it
 * opens the full Explore map. Your location only centers the map; it isn't sent anywhere
 * beyond the map tiles any map needs.
 */
/** What the plan screen can ask of its map once you press Go. */
export interface HeroMap {
  /** Stop the idle spin, fly to you and keep your dot moving with you. */
  follow(): void;
  /** Draw a trip (or clear it with null) and frame it with you in view. */
  route(option: PlanOption | null, origin?: TripEnd, destination?: TripEnd): void;
  /** Show or hide a small note on the map ("Finding routes…"). */
  status(text: string | null): void;
  /** Put a card on the map (the chosen trip with its GO button), or take it away. */
  card(el: HTMLElement | null): void;
}

/** Fold the map's credits into their (i) button, so they don't cover a small map. MapLibre
 * opens them by itself when the first source loads, which is after the style does. */
function foldCredits(m: MapInstance, box: HTMLElement): void {
  const fold = () => {
    const credits = box.querySelector(".maplibregl-ctrl-attrib.maplibregl-compact");
    if (!credits) return;
    credits.classList.remove("maplibregl-compact-show");
    m.off("sourcedata", fold);
  };
  m.on("sourcedata", fold);
  fold();
}

/** Slower than this, a second at a time, and the fly-through draws fewer pixels. */
const SLOW_FRAME_MS = 24;

/** How long the plan map turns when it opens. */
const HERO_TURN_MS = 8000;

export function heroMap(box: HTMLElement, signal: AbortSignal, onOpen: () => void): HeroMap {
  const still = lessMotion();
  box.addEventListener("click", onOpen);
  let ready: (v: { m: MapInstance; maplibre: MapLib }) => void = () => undefined;
  const loaded = new Promise<{ m: MapInstance; maplibre: MapLib }>((r) => (ready = r));
  let spinning = true;
  let me: { lat: number; lon: number } | null = null;
  let framed = false; // a trip is framed: following moves the dot, not the camera
  let reframe: (() => void) | null = null;
  let arrive: InstanceType<MapLib["Marker"]> | null = null;
  let lib: MapLib | null = null;
  const chip = h("span", { class: "hero-status", hidden: true });
  const slot = h("div", { class: "hero-card-slot" });
  // Taps on the card are its own; they don't open the full map behind it.
  slot.addEventListener("click", (e) => e.stopPropagation());
  box.append(chip, slot);
  const api: HeroMap = {
    card(el) {
      slot.replaceChildren(...(el ? [el] : []));
      if (box.classList.contains("has-card") === !!el) return;
      box.classList.toggle("has-card", !!el);
      // The map grows to make room for the card: once it has, fit the trip to the new size.
      void loaded.then(({ m }) => {
        let done = false;
        const fit = () => {
          if (done) return;
          done = true;
          m.resize();
          reframe?.();
        };
        box.addEventListener("transitionend", (e) => e.target === box && fit(), { once: true });
        setTimeout(fit, 800); // in case there's no transition (reduced motion)
      });
    },
    status(text) {
      chip.textContent = text ?? "";
      chip.hidden = !text;
    },
    follow() {
      spinning = false;
      box.classList.add("hero-live");
      void loaded.then(({ m, maplibre }) => {
        let dot: InstanceType<MapLib["Marker"]> | null = null;
        const move = (p: { lat: number; lon: number }, first: boolean) => {
          me = p;
          heroSpot = p;
          if (!dot) {
            for (const old of box.querySelectorAll(".hero-me:not(.is-live)")) old.remove();
          }
          if (!dot)
            dot = new maplibre.Marker({ element: h("div", { class: "hero-me is-live" }) })
              .setLngLat([p.lon, p.lat])
              .addTo(m);
          else dot.setLngLat([p.lon, p.lat]);
          if (!framed)
            m.easeTo({
              center: [p.lon, p.lat],
              // Close enough to see your block, far enough to see the streets around it
              // instead of a wall of towers.
              zoom: 15.7,
              pitch: 48,
              bearing: m.getBearing(),
              duration: first ? 1400 : 800,
            });
          else if (!m.getBounds().contains([p.lon, p.lat])) m.panTo([p.lon, p.lat], { duration: 800 });
        };
        if (heroSpot) move(heroSpot, true);
        let first = !heroSpot;
        const stop = watchLocation((p) => {
          move(p, first);
          first = false;
        }, 3000);
        signal.addEventListener("abort", stop);
      });
    },
    route(option, origin, destination) {
      void loaded.then(({ m }) => {
        const src = m.getSource("hero-trip") as { setData(d: object): void } | undefined;
        arrive?.remove();
        arrive = null;
        if (!option) {
          framed = false;
          src?.setData({ type: "FeatureCollection", features: [] });
          return;
        }
        const features = tripFeatures(
          option,
          origin && typeof origin !== "string" ? [origin.lon, origin.lat] : me ? [me.lon, me.lat] : null,
          destination,
        );
        const data = { type: "FeatureCollection", features };
        if (src) src.setData(data);
        else {
          m.addSource("hero-trip", { type: "geojson", data: data as never });
          m.addLayer({
            id: "hero-trip-glow",
            type: "line",
            source: "hero-trip",
            filter: ["==", ["get", "kind"], "ride"],
            layout: { "line-cap": "round", "line-join": "round" },
            paint: { "line-color": ["get", "color"], "line-width": 16, "line-opacity": 0.35, "line-blur": 8 },
          });
          m.addLayer({
            id: "hero-trip-edge",
            type: "line",
            source: "hero-trip",
            filter: ["==", ["get", "kind"], "ride"],
            layout: { "line-cap": "round", "line-join": "round" },
            paint: { "line-color": prefersDark() ? "#0b0f16" : "#ffffff", "line-width": 10, "line-opacity": 0.95 },
          });
          m.addLayer({
            id: "hero-trip-line",
            type: "line",
            source: "hero-trip",
            layout: { "line-cap": "round", "line-join": "round" },
            paint: {
              "line-color": ["get", "color"],
              "line-width": ["case", ["==", ["get", "kind"], "ride"], 6.5, 4],
              "line-dasharray": ["case", ["==", ["get", "kind"], "ride"], ["literal", [1, 0]], ["literal", [0.6, 1.6]]],
            },
          });
        }
        const pts = features.flatMap(
          (f) => (f as { geometry: { coordinates: [number, number][] } }).geometry.coordinates,
        );
        // Where it ends, a bubble with when you get there.
        const endPt = pts[pts.length - 1];
        if (endPt && lib)
          arrive = new lib.Marker({
            element: h(
              "div",
              { class: "hero-arrive" },
              h(
                "span",
                { class: "hero-arrive-pill" },
                h("small", {}, "Arrive"),
                h("strong", {}, clockTime(option.arrive_at)),
              ),
              h("span", { class: "hero-arrive-pin" }),
            ),
            anchor: "bottom",
          })
            .setLngLat(endPt)
            .addTo(m);
        if (!pts.length) return;
        // You too, when you're near the trip; from across town it would shrink to a speck.
        const size = distanceM(pts[0]![1], pts[0]![0], pts.at(-1)![1], pts.at(-1)![0]);
        const you = me;
        if (you && pts.some(([lon, lat]) => distanceM(you.lat, you.lon, lat, lon) < Math.max(1000, size / 3)))
          pts.push([you.lon, you.lat]);
        const lons = pts.map((p) => p[0]);
        const lats = pts.map((p) => p[1]);
        framed = true;
        spinning = false;
        reframe = () => {
          // The card lies over the lower part of the map: fit the trip in what's left above it.
          const under = slot.firstElementChild?.getBoundingClientRect();
          const bottom = under ? box.getBoundingClientRect().bottom - under.top + 18 : 60;
          m.fitBounds(
            [
              [Math.min(...lons), Math.min(...lats)],
              [Math.max(...lons), Math.max(...lats)],
            ],
            {
              // Room at the sides for the arrival time, which is centered over the end.
              padding: { top: 105, bottom, left: 60, right: 60 },
              pitch: size > 6000 ? 0 : 40, // tilted, a long trip needs far more map than it fills
              bearing: 0,
              duration: 1400,
              maxZoom: 16,
            },
          );
        };
        reframe();
      });
    },
  };
  void (async () => {
    // Ask where you are while the map code downloads, and wait for it only briefly, so the
    // tiles load once, around you, instead of over Midtown and then again where you are.
    const where = (async () => ((await locationAllowed()) ? locate(8000, false).catch(() => null) : null))();
    const [maplibre, early] = await Promise.all([
      loadMapLibrary().catch(() => null),
      heroSpot ?? Promise.race([where, new Promise<null>((r) => setTimeout(() => r(null), 1200))]),
    ]);
    if (!maplibre || signal.aborted) return;
    if (early) heroSpot = early; // kept only while the app is open, never saved
    const dark = prefersDark();
    const canvas = h("div", { class: "hero-canvas" });
    box.prepend(canvas);
    const m = new maplibre.Map({
      container: canvas,
      style: dark ? STYLE_DARK : STYLE_LIGHT,
      center: early ? [early.lon, early.lat] : MIDTOWN,
      // A little lower and flatter than the full map: far fewer tiles toward the horizon,
      // so it comes up in about half the time.
      zoom: 15.4,
      pitch: 42,
      bearing: -20,
      interactive: false,
      attributionControl: { compact: true },
      fadeDuration: 0,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      renderWorldCopies: false,
    });
    let frame = 0;
    signal.addEventListener("abort", () => {
      cancelAnimationFrame(frame);
      m.remove();
    });
    m.on("load", () => {
      dressMap(m, maplibre, dark);
      // Brighter photos here than on the full map: it's the screen's backdrop.
      if (m.getLayer("aerial")) m.setPaintProperty("aerial", "raster-brightness-max", 1);
      // A backdrop should look like the place. Over the photo: just the photo and names
      // (drawn 3D blocks over a photo from above look like grey boxes). On the drawn map:
      // the streets and the 3D city, without the rail and the clutter.
      const photo = photoMapOn();
      if (photo && m.getLayer("building-3d")) m.setLayoutProperty("building-3d", "visibility", "none");
      for (const l of m.getStyle().layers) {
        const hide = photo ? !/^walk|^trip/.test(l.id) : /^(railway|boundary|aeroway)/.test(l.id);
        if (l.type === "line" && hide) m.setLayoutProperty(l.id, "visibility", "none");
        const from = (l as { "source-layer"?: string })["source-layer"] ?? "";
        if (l.type === "symbol" && /poi|shield|housenumber|highway_name_motorway|oneway/.test(`${l.id} ${from}`))
          m.setLayoutProperty(l.id, "visibility", "none");
      }
      foldCredits(m, box);
      box.classList.add("hero-ready");
      lib = maplibre;
      ready({ m, maplibre });
      // A slow turn to open with, easing to a stop. It ends there: every degree redraws the
      // whole 3D city, so turning for as long as the page is open would drain the battery.
      if (still) return;
      const began = performance.now();
      let last = began;
      const spin = (now: number) => {
        const left = 1 - (now - began) / HERO_TURN_MS;
        if (left <= 0 || !spinning || framed) return;
        if (!document.hidden && !m.isMoving() && !document.body.classList.contains("go-open"))
          m.setBearing(m.getBearing() + (now - last) * 0.003 * left);
        last = now;
        frame = requestAnimationFrame(spin);
      };
      frame = requestAnimationFrame(spin);
    });
    const here = early ?? (await where);
    if (here && !signal.aborted && !box.classList.contains("hero-live")) {
      heroSpot = here;
      me = here;
      if (!early) m.easeTo({ center: [here.lon, here.lat], duration: 900 });
      const dot = h("div", { class: "hero-me" });
      new maplibre.Marker({ element: dot }).setLngLat([here.lon, here.lat]).addTo(m);
    }
  })();
  return api;
}

function lineFeature(coordinates: [number, number][], kind: string, color: string): object {
  return { type: "Feature", properties: { kind, color }, geometry: { type: "LineString", coordinates } };
}
let heroSpot: { lat: number; lon: number } | null = null;

export interface WalkStreetMap {
  /** Move "you" and, with a compass reading, turn the map so up is the way you face. */
  update(here: { lat: number; lon: number }, heading: number | null): void;
}

/**
 * A real street map for walking to a station: the walking path along the streets (from
 * the same router as the trip map), you as a blue dot with a cone the way you face, and the
 * station. It follows you, and turns with the compass. `onFail` runs if it can't load
 * (no connection), so the drawn radar can stay instead.
 */
export function walkStreetMap(
  box: HTMLElement,
  station: { name: string; lat: number; lon: number },
  start: { lat: number; lon: number },
  onFail: () => void,
): WalkStreetMap {
  let m: MapInstance | null = null;
  let me: InstanceType<MapLib["Marker"]> | null = null;
  let last: { here: { lat: number; lon: number }; heading: number | null } = { here: start, heading: null };
  let lastPath = 0;
  const dark = prefersDark();

  const routeTo = (from: { lat: number; lon: number }) => {
    lastPath = Date.now();
    api
      .walk(from, station)
      .then((r) => {
        if (r.coordinates.length < 2) return; // the straight line stays
        const src = m?.getSource("walk-path") as { setData?: (d: unknown) => void } | undefined;
        src?.setData?.({
          type: "Feature",
          properties: {},
          geometry: { type: "LineString", coordinates: r.coordinates },
        });
      })
      .catch(() => undefined); // the straight line stays
  };

  void (async () => {
    const maplibre = await loadMapLibrary().catch(() => null);
    if (!maplibre) return onFail();
    const canvas = h("div", { class: "walk-street-canvas" });
    box.append(canvas);
    const map = new maplibre.Map({
      container: canvas,
      style: dark ? STYLE_DARK : STYLE_LIGHT,
      bounds: [
        [Math.min(start.lon, station.lon), Math.min(start.lat, station.lat)],
        [Math.max(start.lon, station.lon), Math.max(start.lat, station.lat)],
      ],
      fitBoundsOptions: { padding: 60, maxZoom: 17.5 },
      pitch: 45,
      interactive: false,
      attributionControl: { compact: true },
    });
    m = map;
    const failTimer = window.setTimeout(() => {
      if (!box.classList.contains("walk-street-ready")) onFail();
    }, 12_000);
    map.on("load", () => {
      clearTimeout(failTimer);
      paintBase(map, dark);
      box.classList.add("walk-street-ready");
      foldCredits(map, box);
      const line = {
        type: "Feature" as const,
        properties: {},
        geometry: {
          type: "LineString" as const,
          coordinates: [
            [start.lon, start.lat],
            [station.lon, station.lat],
          ],
        },
      };
      map.addSource("walk-path", { type: "geojson", data: line });
      map.addLayer({
        id: "walk-path-glow",
        type: "line",
        source: "walk-path",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#38e8ff", "line-width": 12, "line-opacity": 0.25, "line-blur": 4 },
      });
      map.addLayer({
        id: "walk-path",
        type: "line",
        source: "walk-path",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#38e8ff", "line-width": 4.5, "line-dasharray": [0.1, 2] },
      });
      // The station: a pulsing green beacon with its name.
      const goal = h("div", { class: "walk-goal" }, h("span", { class: "walk-goal-name" }, station.name));
      new maplibre.Marker({ element: goal, anchor: "bottom" }).setLngLat([station.lon, station.lat]).addTo(map);
      const puck = h(
        "div",
        { class: "walk-me" },
        h("span", { class: "walk-me-cone" }),
        h("span", { class: "walk-me-dot" }),
      );
      me = new maplibre.Marker({ element: puck, rotationAlignment: "map" })
        .setLngLat([start.lon, start.lat])
        .addTo(map);
      routeTo(start);
      moveMe(last.here, last.heading);
    });
  })();

  const moveMe = (here: { lat: number; lon: number }, heading: number | null) => {
    last = { here, heading };
    if (!m || !me) return;
    me.setLngLat([here.lon, here.lat]);
    me.getElement().classList.toggle("has-heading", heading !== null);
    if (heading !== null) me.setRotation(heading);
    // Follow you; with a compass, the way you face is up (like turn-by-turn).
    m.easeTo({
      center: [here.lon, here.lat],
      bearing: heading ?? m.getBearing(),
      zoom: Math.max(m.getZoom(), 16.4),
      duration: 400,
      easing: (t) => t,
    });
    // Re-route now and then as you walk, in case you took another street.
    if (Date.now() - lastPath > 45_000) routeTo(here);
  };
  return { update: moveMe };
}

/** A ride's boarding stop on the GO map. */
export interface GoMark {
  lat: number;
  lon: number;
  route: string;
  text: string;
}

/** The live map at the top of GO: the trip, you, and what's next. */
export interface GoMap {
  /** Where each ride ahead starts, with its line and departure time. */
  marks(list: GoMark[]): void;
  /** Show the live buses coming to a stop (null: none). */
  bus(want: { stop: string; route: string } | null): void;
  /** The next turn of the walk you're on, or null: not walking, no street path, or off it. */
  walk(): WalkProgress | null;
  /** Where you are now, and how you're moving. */
  me(p: { lat: number; lon: number }, motion?: Motion, aboard?: boolean): void;
  /** What to show: a walk (follow you closely, the street route drawn to `target`), or a
   * ride (frame its stops). */
  focus(
    kind: "walk" | "ride",
    points: { lat: number; lon: number }[],
    target: { lat: number; lon: number } | null,
  ): void;
}

/** `onPath`: the street path of a walk just arrived (see walk()). */
export function goMap(
  box: HTMLElement,
  option: PlanOption,
  destination: TripEnd,
  signal: AbortSignal,
  onPath: () => void = () => undefined,
): GoMap {
  let m: MapInstance | null = null;
  let puck: InstanceType<MapLib["Marker"]> | null = null;
  let here: { lat: number; lon: number } | null = null;
  let mode: {
    kind: "walk" | "ride";
    points: { lat: number; lon: number }[];
    target: { lat: number; lon: number } | null;
  } = { kind: "walk", points: [], target: null };
  let touchedAt = 0; // you moved the map: leave the camera alone until you tap Re-center
  let routedAt = 0;
  let routedFrom: { lat: number; lon: number } | null = null; // where the drawn walk starts
  let heading: number | null = null; // compass, degrees; the map turns to face it on walks
  let moving: Motion = { kind: "unknown", mps: 0, heading: null };
  let gliding = 0;
  // Once you're riding, you're a little train in your line's color, where the phone says you
  // are, instead of a dot.
  const train = vehicleLayer("go-vehicle", GO_TRAIN_SIZE);
  let aboard = false;
  let facing = 0;
  const drawTrain = (lon: number, lat: number) => {
    puck?.getElement().classList.toggle("is-train", aboard);
    const first = mode.points[0];
    const ride = option.steps.find(
      (x) => x.kind === "ride" && x.stops[0]?.lat === first?.lat && x.stops[0]?.lon === first?.lon,
    );
    if (!aboard || !ride) return train.place([], "", false);
    const bus = ride.mode === "bus";
    const back = ((facing + 180) * Math.PI) / 180;
    const cars = Array.from({ length: bus ? 1 : TRAIN_CARS }, (_, i): Car => {
      const north = (Math.cos(back) * CAR_GAP_M * GO_TRAIN_SIZE * i) / 111_320;
      const east = (Math.sin(back) * CAR_GAP_M * GO_TRAIN_SIZE * i) / (111_320 * Math.cos((lat * Math.PI) / 180));
      return { at: [lon + east, lat + north], heading: facing };
    });
    train.place(cars, ride.color ?? routeColor(ride.route ?? ""), bus);
  };
  // Between fixes the dot glides instead of jumping, so it looks like you: moving.
  const glideTo = (p: { lat: number; lon: number }) => {
    cancelAnimationFrame(gliding);
    const dot = puck;
    if (!dot) return;
    const from = dot.getLngLat() as { lng: number; lat: number } | undefined;
    const far = from ? distanceM(from.lat, from.lng, p.lat, p.lon) : Infinity;
    if (!from || far > 400 || lessMotion()) {
      dot.setLngLat([p.lon, p.lat]);
      return drawTrain(p.lon, p.lat);
    }
    const start = performance.now();
    const step = (t: number) => {
      if (signal.aborted) return;
      const k = Math.min(1, (t - start) / GLIDE_DOT_MS);
      const lon = from.lng + (p.lon - from.lng) * k;
      const lat = from.lat + (p.lat - from.lat) * k;
      dot.setLngLat([lon, lat]);
      drawTrain(lon, lat);
      if (k < 1) gliding = requestAnimationFrame(step);
    };
    gliding = requestAnimationFrame(step);
  };
  let turnedAt = 0;
  const recenter = h(
    "button",
    { type: "button", class: "go-map-recenter", hidden: true, "aria-label": "Follow me again" },
    icon("locate", 16),
    " Re-center",
  ) as HTMLButtonElement;
  recenter.addEventListener("click", (e) => {
    e.stopPropagation();
    touchedAt = 0;
    recenter.hidden = true;
    camera(600);
  });
  box.append(recenter);
  let goal: InstanceType<MapLib["Marker"]> | null = null;
  let lib: MapLib | null = null;
  // Where you get on each ride, with its line and when it leaves.
  let rideMarks: GoMark[] = [];
  let markKey = "";
  let markEls: InstanceType<MapLib["Marker"]>[] = [];
  const drawMarks = () => {
    if (!m || !lib) return;
    for (const el of markEls) el.remove();
    const maplibre = lib;
    const map = m;
    markEls = rideMarks
      .filter(hasSpot)
      .map((x) =>
        new maplibre.Marker({
          element: h("div", { class: "go-mark" }, bullet(x.route, "sm"), h("span", {}, x.text)),
          anchor: "bottom",
          offset: [0, -10],
        })
          .setLngLat([x.lon, x.lat])
          .addTo(map),
      );
  };
  // The buses on their way to your stop, where their own GPS says they are.
  let busFor: { stop: string; route: string } | null = null;
  let busEls: InstanceType<MapLib["Marker"]>[] = [];
  const loadBuses = () => {
    const want = busFor;
    if (signal.aborted || document.visibilityState !== "visible") return;
    if (!want) {
      for (const el of busEls) el.remove();
      busEls = [];
      return;
    }
    api
      .busesLive(want.stop, want.route, signal)
      .then((buses) => {
        if (!m || !lib || busFor !== want || signal.aborted) return;
        const maplibre = lib;
        const map = m;
        for (const el of busEls) el.remove();
        busEls = buses.map((b) =>
          new maplibre.Marker({
            element: h(
              "div",
              { class: "go-bus" },
              bullet(want.route, "sm"),
              b.distance ? h("small", {}, b.distance) : null,
            ),
          })
            .setLngLat([b.lon, b.lat])
            .addTo(map),
        );
      })
      .catch(() => undefined); // they come back on the next try
  };
  const busTimer = window.setInterval(loadBuses, TRAINS_REFRESH_MS);
  signal.addEventListener("abort", () => clearInterval(busTimer));
  // Where this walk ends, pinned with its name (like the walking guide).
  const pinGoal = () => {
    goal?.remove();
    goal = null;
    const t = mode.target;
    if (!m || !lib || !t || mode.kind !== "walk") return;
    const name = "name" in t && typeof t.name === "string" ? t.name : "";
    const el = h("div", { class: "walk-goal" }, name ? h("span", { class: "walk-goal-name" }, name) : null);
    goal = new lib.Marker({ element: el, anchor: "bottom" }).setLngLat([t.lon, t.lat]).addTo(m);
  };

  // The walk's street path, and its turns. The streets' names come with the map's tiles, some
  // of them a little later, so turns are worked out again until each has its name.
  let walked: Position[] = [];
  let turns: Turn[] = [];
  let namedAt = 0;
  const nameTurns = () => {
    if (!turns.length) turns = turnsOf(walked, []);
    if (!m?.getSource("openmaptiles") || turns.every((t) => t.street) || Date.now() - namedAt < 3000) return;
    namedAt = Date.now();
    const streets: Street[] = [];
    for (const f of m.querySourceFeatures("openmaptiles", { sourceLayer: "transportation_name" })) {
      const name: unknown = f.properties.name_en ?? f.properties.name;
      if (typeof name !== "string") continue;
      const g = f.geometry;
      if (g.type === "LineString") streets.push({ name, line: g.coordinates as Position[] });
      else if (g.type === "MultiLineString")
        for (const line of g.coordinates) streets.push({ name, line: line as Position[] });
    }
    turns = turnsOf(walked, streets);
  };

  const walkRoute = () => {
    const target = mode.target;
    if (!here || !target || mode.kind !== "walk") return; // the map may still be loading: the turns don't need it
    routedAt = Date.now();
    const from = here;
    routedFrom = from;
    // A straight dashed line at once (and for long walks the street service won't draw).
    (m?.getSource("go-walk") as { setData?: (d: unknown) => void } | undefined)?.setData?.({
      type: "Feature",
      properties: {},
      geometry: {
        type: "LineString",
        coordinates: [
          [from.lon, from.lat],
          [target.lon, target.lat],
        ],
      },
    });
    api
      .walk(from, target)
      .then((r) => {
        if (signal.aborted || mode.target !== target) return; // an answer for the walk before
        if (r.coordinates.length < 2) return; // no street route (too far): the straight line stays
        walked = r.coordinates;
        turns = [];
        namedAt = 0;
        onPath();
        (m?.getSource("go-walk") as { setData?: (d: unknown) => void } | undefined)?.setData?.({
          type: "Feature",
          properties: {},
          // From your dot itself: the street route starts on the nearest street.
          geometry: { type: "LineString", coordinates: [[from.lon, from.lat], ...r.coordinates] },
        });
      })
      .catch(() => undefined);
  };

  const camera = (duration = 900) => {
    if (!m || touchedAt) return;
    if (mode.kind === "walk" && here) {
      // Like a nav app: you in the lower middle, street level, the map turned the way you
      // face, so the street ahead of you is the street ahead on screen.
      m.easeTo({
        center: [here.lon, here.lat],
        zoom: 17,
        pitch: 50,
        bearing: heading ?? moving.heading ?? m.getBearing(),
        padding: { top: 90, bottom: 10, left: 0, right: 0 },
        duration,
        essential: true,
      });
      return;
    }
    if (here && moving.kind === "riding") {
      // On the train or bus and moving: ride along, the way it's going up the screen.
      m.easeTo({
        center: [here.lon, here.lat],
        zoom: 15.6,
        pitch: 50,
        bearing: facing,
        padding: { top: 70, bottom: 10, left: 0, right: 0 },
        duration,
        easing: (x) => x,
        essential: true,
      });
      return;
    }
    const pts = [...mode.points, ...(here ? [here] : [])];
    if (!pts.length) return;
    const lons = pts.map((p) => p.lon);
    const lats = pts.map((p) => p.lat);
    m.fitBounds(
      [
        [Math.min(...lons), Math.min(...lats)],
        [Math.max(...lons), Math.max(...lats)],
      ],
      { padding: 50, pitch: 35, maxZoom: 16, duration },
    );
  };

  void (async () => {
    // Let the guide show and answer taps first; the map follows a moment later.
    await new Promise((r) => setTimeout(r, 400));
    const maplibre = await loadMapLibrary().catch(() => null);
    if (!maplibre || signal.aborted) return;
    lib = maplibre;
    const canvas = h("div", { class: "go-map-canvas" });
    box.append(canvas);
    const dark = prefersDark();
    // A fix may have come in while the map code loaded (TS can't see that from here).
    const startAt = (here as { lat: number; lon: number } | null) ?? heroSpot;
    const map = new maplibre.Map({
      container: canvas,
      style: dark ? STYLE_DARK : STYLE_LIGHT,
      center: startAt ? [startAt.lon, startAt.lat] : MIDTOWN,
      zoom: 16,
      pitch: 50,
      attributionControl: { compact: true },
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    });
    m = map;
    // The map grows while you walk: keep it drawn to its box.
    const sized = new ResizeObserver(() => map.resize());
    sized.observe(box);
    signal.addEventListener("abort", () => {
      sized.disconnect();
      map.remove();
    });
    for (const ev of ["dragstart", "zoomstart", "rotatestart"] as const)
      map.on(ev, (e: { originalEvent?: unknown }) => {
        if (!e.originalEvent) return;
        touchedAt = Date.now();
        recenter.hidden = false;
      });
    // As soon as the style is in, not once every tile is: the route and your dot come first,
    // and the streets fill in under them.
    map.once("style.load", () => {
      paintBase(map, dark);
      const layers = map.getStyle().layers;
      if (photoMapOn()) {
        addAerialLayer(map, dark, layers.find((l) => l.type === "line" && /^(highway|road)/.test(l.id))?.id);
        for (const l of layers)
          if (l.type === "line" && /^(highway|road|bridge|tunnel)/.test(l.id))
            map.setPaintProperty(l.id, "line-opacity", 0.3);
      }
      // The same night city as the fly-through, street names and all.
      if (!photoMapOn()) nightCity(map, true).fall();
      foldCredits(map, box);
      box.classList.add("go-map-ready");

      const features = tripFeatures(option, null, destination);
      map.addSource("go-trip", { type: "geojson", data: { type: "FeatureCollection", features } as never });
      map.addLayer({
        id: "go-trip-glow",
        type: "line",
        source: "go-trip",
        filter: ["==", ["get", "kind"], "ride"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": ["get", "color"], "line-width": 14, "line-opacity": 0.35, "line-blur": 6 },
      });
      map.addLayer({
        id: "go-trip",
        type: "line",
        source: "go-trip",
        filter: ["==", ["get", "kind"], "ride"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": ["get", "color"], "line-width": 5 },
      });
      map.addSource("go-walk", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addLayer({
        id: "go-walk-edge",
        type: "line",
        source: "go-walk",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": dark ? "#0b1220" : "#ffffff", "line-width": 9, "line-opacity": 0.9 },
      });
      map.addLayer({
        id: "go-walk",
        type: "line",
        source: "go-walk",
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#3b82f6", "line-width": 5 },
      });
      // Every stop of the trip as a small dot; where you change and arrive, bigger.
      const stops = option.steps.flatMap((s) =>
        s.kind === "ride"
          ? s.stops
              .filter(hasSpot)
              .map((p, i, all) => ({
                type: "Feature",
                properties: { end: i === 0 || i === all.length - 1, color: s.color ?? routeColor(s.route ?? "") },
                geometry: { type: "Point", coordinates: [p.lon, p.lat] },
              }))
          : [],
      );
      map.addSource("go-stops", { type: "geojson", data: { type: "FeatureCollection", features: stops } as never });
      map.addLayer({
        id: "go-stops",
        type: "circle",
        source: "go-stops",
        paint: {
          "circle-radius": ["case", ["get", "end"], 6, 3],
          "circle-color": ["case", ["get", "end"], "#ffffff", ["get", "color"]],
          "circle-stroke-color": ["get", "color"],
          "circle-stroke-width": ["case", ["get", "end"], 3, 1],
        },
      });
      const el = h(
        "div",
        { class: "walk-me" },
        h("span", { class: "walk-me-cone" }),
        h("span", { class: "walk-me-dot" }),
      );
      map.addLayer(train);
      puck = new maplibre.Marker({ element: el, rotationAlignment: "map" });
      if (here) puck.setLngLat([here.lon, here.lat]).addTo(map);
      camera(0);
      walkRoute();
      pinGoal();
      followTrains(map, option, box, lessMotion());
      drawMarks();
      loadBuses();
    });
  })();

  // Which way you face, from the phone's compass (iOS asks once, on the GO tap).
  const onTurn = (e: DeviceOrientationEvent) => {
    const deg = compassHeading(e);
    if (deg === null || !puck) return;
    puck.getElement().classList.add("has-heading");
    puck.setRotation(deg);
    heading = deg;
    // Turn the map with you, gently: only for a real change, at most about once a second.
    if (m && mode.kind === "walk" && !touchedAt && Date.now() - turnedAt > 1000) {
      const diff = Math.abs(((deg - m.getBearing() + 540) % 360) - 180);
      if (diff > 12) {
        turnedAt = Date.now();
        m.easeTo({ bearing: deg, duration: 700 });
      }
    }
  };
  window.addEventListener("deviceorientation", onTurn, true);
  signal.addEventListener("abort", () => window.removeEventListener("deviceorientation", onTurn, true));

  return {
    walk() {
      if (mode.kind !== "walk" || !here || walked.length < 2) return null;
      nameTurns();
      return walkProgress(walked, turns, here);
    },
    marks(list) {
      const key = JSON.stringify(list);
      if (key === markKey) return;
      markKey = key;
      rideMarks = list;
      drawMarks();
    },
    bus(want) {
      if (want?.stop === busFor?.stop && want?.route === busFor?.route) return;
      busFor = want;
      loadBuses();
    },
    me(p, motion, onBoard = false) {
      const first = !here;
      here = p;
      if (motion) moving = motion;
      if (onBoard && mode.kind === "ride") {
        aboard = true;
        facing = moving.heading ?? lineHeading(p, mode.points) ?? facing;
      }
      // No compass? The way you're going is the way you face.
      if (moving.heading !== null && (heading === null || moving.kind === "riding") && puck) {
        puck.getElement().classList.add("has-heading");
        puck.setRotation(moving.heading);
      }
      if (puck && m) {
        glideTo(p);
        if (!puck.getElement().isConnected) puck.addTo(m);
      }
      if (mode.kind === "walk" || moving.kind === "riding") camera(first ? 0 : GLIDE_DOT_MS);
      else if (m && !m.getBounds().contains([p.lon, p.lat])) camera();
      // Draw the walk again from where you really are once you've moved off its start.
      const moved = routedFrom ? distanceM(p.lat, p.lon, routedFrom.lat, routedFrom.lon) : Infinity;
      if (
        mode.kind === "walk" &&
        (first || (moved > 40 && Date.now() - routedAt > 4000) || Date.now() - routedAt > 45_000)
      )
        walkRoute();
    },
    focus(kind, points, target) {
      aboard = false;
      if (here) drawTrain(here.lon, here.lat);
      mode = { kind, points: points.filter(hasSpot), target: hasSpot(target) ? target : null };
      (m?.getSource("go-walk") as { setData?: (d: unknown) => void } | undefined)?.setData?.({
        type: "FeatureCollection",
        features: [],
      });
      walked = [];
      touchedAt = 0;
      recenter.hidden = true;
      camera();
      walkRoute();
      pinGoal();
    },
  };
}

/** Which way the ride's line runs where you are, from stop to stop. */
function lineHeading(p: { lat: number; lon: number }, line: { lat: number; lon: number }[]): number | null {
  let best: number | null = null;
  let bestM = Infinity;
  for (let i = 1; i < line.length; i++) {
    const pair = line.slice(i - 1, i + 1);
    const { off } = alongLine(p, pair);
    const [a, b] = pair;
    if (!a || !b || off >= bestM) continue;
    bestM = off;
    best = headingBetween([a.lon, a.lat], [b.lon, b.lat]);
  }
  return best;
}

/** A trip as map lines: each ride along its stops in the line's color, walks between. */
function tripFeatures(option: PlanOption, start: [number, number] | null, destination?: TripEnd): object[] {
  const features: object[] = [];
  let prev = start;
  for (const step of option.steps) {
    if (step.kind !== "ride") continue;
    const line = step.stops.filter(hasSpot).map((p) => [p.lon, p.lat] as [number, number]);
    if (line.length < 2) continue;
    if (prev) features.push(lineFeature([prev, line[0] as [number, number]], "walk", "#ffffff"));
    features.push(lineFeature(step.track ?? line, "ride", step.color ?? routeColor(step.route ?? "")));
    prev = line[line.length - 1] ?? prev;
  }
  if (prev && destination && typeof destination !== "string" && hasSpot(destination))
    features.push(lineFeature([prev, [destination.lon, destination.lat]], "walk", "#ffffff"));
  return features;
}

/** A point with real coordinates (some plans leave a stop's position out). */
function hasSpot(p: { lat?: number; lon?: number } | null | undefined): p is { lat: number; lon: number } {
  return !!p && Number.isFinite(p.lat) && Number.isFinite(p.lon);
}

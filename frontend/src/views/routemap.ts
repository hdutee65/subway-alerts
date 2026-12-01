// The whole trip on a real street map, full screen: each train drawn in its line color
// through every stop it makes, walks as dotted lines, the boarding and arrival stations
// marked, and your own position as a blue dot. MapLibre GL draws it with free
// OpenStreetMap tiles from OpenFreeMap (no key, no account). The library is about 1 MB,
// so it loads only when someone opens the map, and the strip map in the trip card still
// works offline.

import { type LiveTrain, type PlanOption, type TripEnd, api } from "../api";
import { routeColor } from "../bullets";
import { h } from "../dom";

type Position = [number, number]; // [lon, lat], GeoJSON order

interface Feature {
  type: "Feature";
  properties: Record<string, string | number>;
  geometry: { type: "LineString"; coordinates: Position[] } | { type: "Point"; coordinates: Position };
}

export interface RouteGeometry {
  lines: { type: "FeatureCollection"; features: Feature[] };
  stops: { type: "FeatureCollection"; features: Feature[] };
  bounds: [Position, Position]; // south-west, north-east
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
  const walkTo = (to: Position) => {
    if (here && (here[0] !== to[0] || here[1] !== to[1])) {
      lines.push({
        type: "Feature",
        properties: { kind: "walk" },
        geometry: { type: "LineString", coordinates: [here, to] },
      });
    }
  };
  for (const step of option.steps) {
    const door = step.kind === "walk" ? step.entrance : null;
    if (door) {
      // Walk to the entrance (the rest is inside the station), or start from the exit.
      const at: Position = [door.lon, door.lat];
      if (step.to_id) {
        walkTo(at);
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
    walkTo(first);
    const color = step.color ?? routeColor(step.route ?? "");
    lines.push({
      type: "Feature",
      properties: { kind: "ride", color, route: step.route ?? "" },
      geometry: { type: "LineString", coordinates: coords },
    });
    for (const [i, s] of [step.stops[0], step.stops[step.stops.length - 1]].entries()) {
      if (!s) continue;
      stops.push({
        type: "Feature",
        properties: { name: s.name, color, role: i === 0 ? "board" : "alight" },
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
      });
    }
    here = last;
  }
  const end = pointOf(destination);
  if (end) {
    walkTo(end);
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
          route: t.route,
          color: color.get(t.route) ?? "#4d5357",
          mine: mine.has(`${t.route}|${t.direction}`) ? 1 : 0,
        },
        geometry: { type: "Point", coordinates: [t.lon, t.lat] },
      })),
  };
}

/** Live trains on the map, refreshed every 15 s until the map closes. */
interface TrainMap {
  addSource(id: string, source: object): void;
  addLayer(layer: object): void;
  getSource(id: string): unknown;
}
function followTrains(m: TrainMap, option: PlanOption, overlay: HTMLElement): void {
  // Trains only: the trip feeds don't say where buses are.
  const routes = [
    ...new Set(option.steps.filter((s) => s.kind === "ride" && s.route && s.mode !== "bus").map((s) => s.route ?? "")),
  ];
  if (!routes.length) return;
  const empty = { type: "FeatureCollection", features: [] };
  m.addSource("trains", { type: "geojson", data: empty });
  m.addLayer({
    id: "trains",
    type: "circle",
    source: "trains",
    paint: {
      "circle-radius": ["case", ["==", ["get", "mine"], 1], 9, 6],
      "circle-color": ["get", "color"],
      "circle-opacity": ["case", ["==", ["get", "mine"], 1], 1, 0.45],
      "circle-stroke-width": 2,
      "circle-stroke-color": "#ffffff",
      "circle-stroke-opacity": ["case", ["==", ["get", "mine"], 1], 1, 0.45],
    },
  });
  m.addLayer({
    id: "train-labels",
    type: "symbol",
    source: "trains",
    filter: ["==", ["get", "mine"], 1],
    layout: {
      "text-field": ["get", "route"],
      "text-font": ["Noto Sans Bold"],
      "text-size": 11,
      "text-allow-overlap": true,
    },
    paint: { "text-color": "#ffffff" },
  });
  const load = () => {
    if (!overlay.isConnected) return clearInterval(timer);
    if (document.visibilityState !== "visible") return;
    api
      .trains(routes)
      .then(({ trains }) => {
        const source = m.getSource("trains") as { setData(d: object): void } | undefined;
        source?.setData(trainFeatures(trains, option));
      })
      .catch(() => undefined); // the route is still drawn; trains come back on the next try
  };
  const timer = setInterval(load, TRAINS_REFRESH_MS);
  load();
}

const prefersDark = () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;

/** Open the trip full screen on a street map. Closes with the button, Escape, or Back. */
export async function openRouteMap(option: PlanOption, origin: TripEnd, destination: TripEnd): Promise<void> {
  const geo = routeGeometry(option, origin, destination);
  const canvas = h("div", { class: "route-map-canvas" });
  const status = h("p", { class: "route-map-status muted", role: "status" }, "Loading the map…");
  const closeBtn = h("button", { type: "button", class: "btn route-map-close", "aria-label": "Close map" }, "✕");
  const overlay = h(
    "div",
    { class: "route-map", role: "dialog", "aria-modal": "true", "aria-label": "Trip map" },
    canvas,
    status,
    closeBtn,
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
    const [maplibre, worker] = await Promise.all([
      import("maplibre-gl"),
      // MapLibre parses tiles in a web worker; ship its file as is and say where it is
      // (its own guess at the URL breaks once Vite bundles the library).
      import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"),
      import("maplibre-gl/dist/maplibre-gl.css"),
    ]);
    maplibre.setWorkerUrl(worker.default);
    if (!overlay.isConnected) return; // closed while loading
    const m = new maplibre.Map({
      container: canvas,
      style: prefersDark() ? STYLE_DARK : STYLE_LIGHT,
      bounds: geo.bounds,
      fitBoundsOptions: { padding: 56, maxZoom: 16 },
      attributionControl: { compact: true },
    });
    map = m;
    m.addControl(new maplibre.NavigationControl({ showCompass: true }), "bottom-right");
    m.addControl(
      new maplibre.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }),
      "bottom-right",
    );
    m.on("error", () => {
      status.textContent = "Some of the map couldn't load. The route is still drawn.";
      status.hidden = false;
    });
    m.on("load", () => {
      status.hidden = true;
      m.addSource("trip-lines", { type: "geojson", data: geo.lines });
      m.addSource("trip-stops", { type: "geojson", data: geo.stops });
      m.addLayer({
        id: "trip-walk",
        type: "line",
        source: "trip-lines",
        filter: ["==", ["get", "kind"], "walk"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": prefersDark() ? "#c9d1d9" : "#4d5357", "line-width": 4, "line-dasharray": [0.1, 2] },
      });
      m.addLayer({
        id: "trip-ride-casing",
        type: "line",
        source: "trip-lines",
        filter: ["==", ["get", "kind"], "ride"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#ffffff", "line-width": 9 },
      });
      m.addLayer({
        id: "trip-ride",
        type: "line",
        source: "trip-lines",
        filter: ["==", ["get", "kind"], "ride"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": ["get", "color"], "line-width": 6 },
      });
      m.addLayer({
        id: "trip-stops",
        type: "circle",
        source: "trip-stops",
        paint: {
          // Entrances are small dots; stations where you get on and off are big rings.
          "circle-radius": ["case", ["==", ["get", "role"], "entrance"], 4, 7],
          "circle-color": "#ffffff",
          "circle-stroke-width": ["case", ["==", ["get", "role"], "entrance"], 2, 4],
          "circle-stroke-color": ["coalesce", ["get", "color"], "#15191e"],
        },
      });
      m.addLayer({
        id: "trip-stop-names",
        type: "symbol",
        source: "trip-stops",
        layout: {
          "text-field": ["get", "name"],
          "text-font": ["Noto Sans Bold"],
          "text-size": 13,
          "text-offset": [0, 1.3],
          "text-anchor": "top",
          "text-optional": true,
        },
        paint: {
          "text-color": prefersDark() ? "#eef1f4" : "#15191e",
          "text-halo-color": prefersDark() ? "#101418" : "#ffffff",
          "text-halo-width": 2,
        },
      });
      followTrains(m, option, overlay);
    });
  } catch {
    status.textContent = "The map needs a connection. The step-by-step route below works offline.";
  }
}

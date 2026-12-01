// The whole trip on a real street map, full screen: each train or bus drawn in its line
// color through every stop it makes, glowing, with a flow running along it in the
// direction of travel; walks as dotted lines; 3D buildings; a pulsing dot where you start
// and a pin where you're going; a glass card with the trip. The camera flies in from the
// city to the trip, tilted like a nav app. MapLibre GL draws it with free OpenStreetMap
// tiles from OpenFreeMap (no key, no account). The library is about 1 MB, so it loads
// only when someone opens the map, and the strip map in the trip card still works
// offline. Motion is skipped for people who ask their phone for less of it.

import type { FilterSpecification } from "maplibre-gl";
import { type LiveTrain, type PlanOption, type TripEnd, api } from "../api";
import { bullet, routeColor } from "../bullets";
import { h } from "../dom";
import { clockTime } from "../format";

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

function followTrains(m: TrainMap, option: PlanOption, overlay: HTMLElement, still: boolean): void {
  // Trains only: the trip feeds don't say where buses are.
  const routes = [
    ...new Set(option.steps.filter((s) => s.kind === "ride" && s.route && s.mode !== "bus").map((s) => s.route ?? "")),
  ];
  if (!routes.length) return;
  m.addSource("trains", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  const mine = ["==", ["get", "mine"], 1];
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
    paint: {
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
    api
      .trains(routes)
      .then(({ trains }) => glide(trainFeatures(trains, option)))
      .catch(() => undefined); // the route is still drawn; trains come back on the next try
  };
  const timer = setInterval(load, TRAINS_REFRESH_MS);
  load();
}

const prefersDark = () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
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
): (f: number) => { at: Position; color: string; heading: number } {
  const segs: { a: Position; b: Position; d: number; color: string }[] = [];
  for (const x of lines.features) {
    if (x.geometry.type !== "LineString") continue;
    const c = x.geometry.coordinates;
    const color = String(x.properties.color ?? "#2f80ff");
    for (let i = 1; i < c.length; i++) {
      const a = c[i - 1] as Position;
      const b = c[i] as Position;
      const d = Math.hypot(b[0] - a[0], (b[1] - a[1]) * 1.32);
      if (d > 0) segs.push({ a, b, d, color });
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
        return { at, color: s.color, heading };
      }
      left -= s.d;
    }
    return { at: [0, 0], color: "#2f80ff", heading: 0 };
  };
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

async function loadMapLibrary(): Promise<MapLib> {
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
}

/** Kinds of places, for the filter chips on Explore. */
export const PLACE_KINDS: Record<string, readonly string[]> = {
  "🌳 Parks": ["park", "garden", "playground", "golf"],
  "📍 Sights": [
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
  "⚽ Sports": ["stadium", "sports", "pitch", "swimming_pool", "ice_rink", "golf"],
  "🍔 Food": FOOD,
  "🚉 Stations": ["railway", "ferry_terminal"],
};

function dressMap(m: MapInstance, maplibre: MapLib, dark: boolean, onGo?: GoHere): PlaceControls {
  // Labels stay on top of everything we add, and buildings cover the streets behind them:
  // so add above the last road or rail line (some styles put a few labels, like water
  // names, before the roads).
  const styleLayers = m.getStyle().layers;
  const lastRoad = styleLayers.reduce(
    (last, l, i) => (l.type === "line" && /^(highway|railway|road)/.test(l.id) ? i : last),
    -1,
  );
  const firstLabel = styleLayers.find((l, i) => l.type === "symbol" && i > lastRoad)?.id;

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
          "fill-extrusion-color": [
            "interpolate",
            ["linear"],
            ["coalesce", ["get", "render_height"], 0],
            0,
            dark ? "#1b2433" : "#d9dee5",
            60,
            dark ? "#2a3850" : "#c9d1db",
            200,
            dark ? "#3d5276" : "#b4c0ce",
          ],
          "fill-extrusion-height": [
            "interpolate",
            ["linear"],
            ["zoom"],
            13,
            0,
            15,
            ["coalesce", ["get", "render_height"], 10],
          ],
          "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
          "fill-extrusion-opacity": 0.96, // solid enough that streets behind don't bleed through
          "fill-extrusion-vertical-gradient": true,
        },
      },
      firstLabel,
    );
  }
  // Quieter base map: the trip and the places are the stars. Roads and rail fade back.
  for (const layer of m.getStyle().layers) {
    if (layer.type !== "line" || !/^(highway|railway|road)/.test(layer.id)) continue;
    m.setPaintProperty(layer.id, "line-opacity", dark ? 0.45 : 0.6);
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
    m.setPaintProperty(id, "text-color", dark ? "rgb(203 213 225 / 0.78)" : "rgb(71 85 105 / 0.9)");
    m.setPaintProperty(id, "text-halo-color", dark ? "rgb(15 23 42 / 0.85)" : "rgb(255 255 255 / 0.9)");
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
  for (const [id, from, to, minzoom] of PLACE_TIERS) {
    const filter = placeFilter(id, from, to, null);
    m.addLayer({
      id: `${id}-dot`,
      type: "circle",
      source: "openmaptiles",
      "source-layer": "poi",
      minzoom,
      filter,
      paint: {
        "circle-radius": 5,
        "circle-color": PLACE_COLOR as unknown as string,
        "circle-stroke-width": 1.5,
        "circle-stroke-color": dark ? "#0b0f14" : "#ffffff",
      },
    });
    m.addLayer({
      id,
      type: "symbol",
      source: "openmaptiles",
      "source-layer": "poi",
      minzoom,
      filter,
      layout: {
        "text-field": ["get", "name"],
        "text-font": ["Noto Sans Regular"],
        "text-size": 12,
        "text-offset": [0, 0.9],
        "text-anchor": "top",
        "text-max-width": 8,
      },
      paint: {
        "text-color": PLACE_COLOR as unknown as string,
        "text-halo-color": dark ? "#0b0f14" : "#ffffff",
        "text-halo-width": 1.5,
      },
    });
    layers.push(id, `${id}-dot`);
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
        for (const layer of [id, `${id}-dot`]) {
          m.setFilter(layer, placeFilter(id, from, to, kinds));
          m.setLayerZoomRange(layer, kinds ? 12.5 : minzoom, 24);
        }
      }
    },
    showPlace: (place, kind) => {
      pin?.remove();
      showPlace(place, kind);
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
  const dark = prefersDark();
  const still = lessMotion();
  const canvas = h("div", { class: "route-map-canvas" });
  const status = h("p", { class: "route-map-status glass", role: "status" }, "Loading the map…");
  const closeBtn = h("button", { type: "button", class: "route-map-close glass", "aria-label": "Close map" }, "✕");
  let overview = () => undefined as void;
  let flyThrough: (btn: HTMLButtonElement) => void = () => undefined;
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
      () => overview(),
      (btn) => flyThrough(btn),
    ),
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
    if (!overlay.isConnected) return; // closed while loading
    const [[w, s], [e, n]] = geo.bounds;
    const m = new maplibre.Map({
      container: canvas,
      style: dark ? STYLE_DARK : STYLE_LIGHT,
      // Start over the whole city, then fly down to the trip once the map is ready.
      center: [(w + e) / 2, (s + n) / 2],
      zoom: still ? 13 : 10.5,
      attributionControl: false, // added at the top, so it doesn't cover the trip card
      maxPitch: 70,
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
      m.flyTo({ ...cam, zoom, pitch: 52, duration: still ? 0 : 2200, essential: true });
    };
    // Fly-through: the camera rides along the trip, low and tilted, turning with the line,
    // with a glowing puck where "you" are. Dragging the map, or the button, stops it.
    const sample = pathSampler(geo.lines);
    let flying = 0; // animation frame, 0 when not flying
    const puckEl = h("div", { class: "map-puck", "aria-hidden": "true" });
    const puck = new maplibre.Marker({ element: puckEl });
    const land = (btn: HTMLButtonElement | null) => {
      if (flying) cancelAnimationFrame(flying);
      flying = 0;
      puck.remove();
      if (btn) btn.textContent = "▶ Fly through";
    };
    let flyBtn: HTMLButtonElement | null = null;
    flyThrough = (btn) => {
      flyBtn = btn;
      if (flying) {
        land(btn);
        overview();
        return;
      }
      btn.textContent = "■ Stop";
      const kms = geo.lines.features.reduce((n, x) => {
        const c = x.geometry.type === "LineString" ? x.geometry.coordinates : [];
        return (
          n + c.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - (c[i]?.[0] ?? 0), q[1] - (c[i]?.[1] ?? 0)) * 100, 0)
        );
      }, 0);
      const duration = Math.max(9000, Math.min(22000, kms * 1400));
      const first = sample(0);
      let heading = first.heading;
      puck.setLngLat(first.at).addTo(m);
      m.easeTo({ center: first.at, zoom: 15.3, pitch: 62, bearing: heading, duration: still ? 0 : 1200 });
      const begin = performance.now() + (still ? 0 : 1200);
      const frame = (now: number) => {
        if (!overlay.isConnected) return;
        const k = Math.max(0, Math.min(1, (now - begin) / duration));
        // Ease in and out so it starts and stops gently.
        const f = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
        const here = sample(f);
        heading = turnToward(heading, sample(Math.min(1, f + 0.01)).heading, 0.06);
        puckEl.style.setProperty("--puck", here.color);
        puck.setLngLat(here.at);
        if (now >= begin) m.jumpTo({ center: here.at, bearing: heading });
        if (k < 1) flying = requestAnimationFrame(frame);
        else {
          land(btn);
          overview();
        }
      };
      flying = requestAnimationFrame(frame);
    };
    m.on("dragstart", () => flying && land(flyBtn));
    m.addControl(new maplibre.NavigationControl({ showCompass: true, visualizePitch: true }), "top-right");
    m.addControl(new maplibre.AttributionControl({ compact: true }), "top-left");
    m.addControl(
      new maplibre.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }),
      "top-right",
    );
    m.on("error", () => {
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
      m.addSource("trip-lines", { type: "geojson", data: still ? geo.lines : traced(geo.lines, 0) });
      m.addSource("trip-via", { type: "geojson", data: viaStops(option) });
      m.addSource("trip-stops", { type: "geojson", data: geo.stops });
      const ride: FilterSpecification = ["==", ["get", "kind"], "ride"];
      const round = { "line-cap": "round", "line-join": "round" } as const;
      m.addLayer({
        id: "trip-walk",
        type: "line",
        source: "trip-lines",
        filter: ["==", ["get", "kind"], "walk"],
        layout: round,
        paint: { "line-color": dark ? "#dbe4ee" : "#3d4650", "line-width": 4.5, "line-dasharray": [0.01, 2] },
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
        paint: { "line-color": dark ? "#0b0f14" : "#ffffff", "line-width": 10 },
      });
      m.addLayer({
        id: "trip-ride",
        type: "line",
        source: "trip-lines",
        filter: ride,
        layout: round,
        paint: { "line-color": ["get", "color"], "line-width": 6.5 },
      });
      m.addLayer({
        id: "trip-ride-flow",
        type: "line",
        source: "trip-lines",
        filter: ride,
        layout: round,
        paint: { "line-color": "#ffffff", "line-width": 2.5, "line-opacity": 0.7, "line-dasharray": FLOW[0] },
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
          "text-offset": [0, 1.4],
          "text-anchor": "top",
          // Where you get on, off and arrive must always be named, even over other things.
          "text-allow-overlap": true,
        },
        paint: {
          "text-color": dark ? "#f2f5f8" : "#15191e",
          "text-halo-color": dark ? "#0b0f14" : "#ffffff",
          "text-halo-width": 2,
        },
      });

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
          if (now - last >= FLOW_STEP_MS) {
            last = now;
            i = (i + 1) % FLOW.length;
            m.setPaintProperty("trip-ride-flow", "line-dasharray", FLOW[i]);
          }
          requestAnimationFrame(flow);
        };
        requestAnimationFrame(flow);
      }
      overview(); // the fly-in
      if (!still) {
        m.once("moveend", () => {
          const start = performance.now();
          const lines = m.getSource("trip-lines") as { setData(d: object): void } | undefined;
          const step = (now: number) => {
            if (!overlay.isConnected) return;
            const k = Math.min(1, (now - start) / DRAW_MS);
            lines?.setData(traced(geo.lines, 1 - (1 - k) ** 3));
            if (k < 1) requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        });
      }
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
export async function openExploreMap(onGo: GoHere): Promise<void> {
  const dark = prefersDark();
  const still = lessMotion();
  const canvas = h("div", { class: "route-map-canvas" });
  const status = h("p", { class: "route-map-status glass", role: "status" }, "Loading the map…");
  const closeBtn = h("button", { type: "button", class: "route-map-close glass", "aria-label": "Close map" }, "✕");
  const hint = h(
    "div",
    { class: "map-card glass explore-card" },
    h("strong", {}, "Explore"),
    h("span", { class: "small" }, "Tap a place, or anywhere, to go there."),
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
    h("div", { class: "explore-search glass" }, "🔎", search),
    results,
    chips,
  );
  const overlay = h(
    "div",
    {
      class: `route-map${dark ? " route-map-dark" : ""}`,
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Explore map",
    },
    canvas,
    status,
    closeBtn,
    top,
    hint,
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
    m.on("error", () => {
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
      m.flyTo({ center: MIDTOWN, zoom: 15.3, pitch: 58, bearing: -28, duration: still ? 0 : 2600, essential: true });
      // Already allowed to know where you are: start there instead of Midtown.
      void navigator.permissions
        ?.query({ name: "geolocation" })
        .then((p) => p.state === "granted" && m.once("moveend", () => locate.trigger()))
        .catch(() => undefined);
    });
  } catch {
    status.textContent = "The map needs a connection.";
  }
}

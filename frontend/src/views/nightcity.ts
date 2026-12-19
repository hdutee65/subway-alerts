// The city a fly-through flies over. Night falls when you take off: dark streets with warm
// lights, lit windows, a last band of sunset on the horizon. It's drawn (the free aerial
// photos are a blur from this low), and the map goes back to how it was when you land.

import type { Map as MapLibreMap, StyleLayer } from "maplibre-gl";

const NIGHT = {
  land: "#12172b",
  land2: "#151b33",
  green: "#12302f",
  water: "#0c2f5c",
  street: "#2c3763",
  streetEdge: "#12172b",
  avenue: "#4c5685",
  avenueEdge: "#1a2140",
  highway: "#c08a52",
  highwayEdge: "#4a3540",
  label: "#c3cdec",
  halo: "#0d1124",
};

const SKY = {
  "sky-color": "#121a44",
  "horizon-color": "#f0956a",
  "fog-color": "#2b2350",
  "sky-horizon-blend": 0.75,
  "horizon-fog-blend": 0.55,
  "fog-ground-blend": 0.25,
  "atmosphere-blend": 0,
};

export interface NightCity {
  fall(): void;
  lift(): void;
}

export function nightCity(m: MapLibreMap, names = false): NightCity {
  // What each thing we change looked like before, to put back.
  const before: (() => void)[] = [];
  const paint = (id: string, prop: string, value: unknown) => {
    if (!m.getLayer(id)) return;
    const was: unknown = m.getPaintProperty(id, prop as never);
    before.push(() => m.getLayer(id) && m.setPaintProperty(id, prop as never, was as never));
    m.setPaintProperty(id, prop as never, value as never);
  };
  const hide = (id: string) => {
    const was: unknown = m.getLayoutProperty(id, "visibility");
    if (was === "none") return;
    before.push(() => m.getLayer(id) && m.setLayoutProperty(id, "visibility", (was ?? "visible") as never));
    m.setLayoutProperty(id, "visibility", "none");
  };
  let night = false;
  // The subway entrances load by themselves once you're close, sometimes mid-flight.
  const late = () => {
    for (const id of ["entrances", "entrance-labels"]) if (m.getLayer(id)) hide(id);
  };

  return {
    fall() {
      if (night) return;
      night = true;
      m.on("styledata", late);
      const sky: unknown = m.getSky();
      before.push(() => m.setSky(sky as never));
      m.setSky(SKY as never);
      const light: unknown = m.getLight();
      before.push(() => m.setLight(light as never));
      m.setLight({ anchor: "map", position: [1.3, 250, 55], color: "#dfe4ff", intensity: 0.45 });
      for (const layer of m.getStyle().layers as StyleLayer[]) {
        const { id, type } = layer;
        if (/^(trip-|fly-|go-)/.test(id)) continue;
        if (id === "building-3d" || id === "aerial" || /^(entrance|train|places-)/.test(id)) hide(id);
        else if (type === "background") paint(id, "background-color", NIGHT.land);
        else if (type === "fill") {
          if (/water/.test(id)) paint(id, "fill-color", NIGHT.water);
          else if (/building/.test(id)) hide(id);
          else if (/^green|park|wood|grass/.test(id)) paint(id, "fill-color", NIGHT.green);
          else paint(id, "fill-color", NIGHT.land2);
        } else if (type === "line") {
          const edge = /casing|edge|subtle/.test(id);
          // In the fly-through we draw the streets ourselves (citylayer.ts): these are only the
          // far ones, and what's there until ours arrive.
          if (!names && /motorway|major|minor/.test(id)) {
            paint(id, "line-color", edge ? NIGHT.land : /motorway/.test(id) ? "#5a4250" : "#232b4c");
            continue;
          }
          if (/water/.test(id)) paint(id, "line-color", NIGHT.water);
          else if (/motorway/.test(id)) paint(id, "line-color", edge ? NIGHT.highwayEdge : NIGHT.highway);
          else if (/major/.test(id)) paint(id, "line-color", edge ? NIGHT.avenueEdge : NIGHT.avenue);
          else if (/minor/.test(id)) paint(id, "line-color", edge ? NIGHT.streetEdge : NIGHT.street);
          else paint(id, "line-color", NIGHT.streetEdge);
        } else if (type === "symbol") {
          // Only the big names (unless you need the street you're on): side streets are a blur of text from a moving camera.
          if (names ? /poi|shield/.test(id) : !/name-major|name_major|label_(city|town)/.test(id)) hide(id);
          else {
            paint(id, "text-color", NIGHT.label);
            paint(id, "text-halo-color", NIGHT.halo);
          }
        }
      }
    },
    lift() {
      if (!night) return;
      night = false;
      m.off("styledata", late);
      for (const undo of before.splice(0).reverse()) undo();
    },
  };
}

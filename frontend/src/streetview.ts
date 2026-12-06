// Street View of a spot, inside the app, laid out like a "look around" view: the street
// photos in a card on top, the map underneath with a marker showing where you stand and
// which way you face. Walk along the street and the marker follows; tap the map and the
// photos jump there.
//
// Two ways to show the photos, both from Google with the key set at build time
// (VITE_GOOGLE_MAPS_KEY, never committed):
// * Maps JavaScript API (live): the panorama tells us where you are and where you look,
//   so the marker follows as you walk. Needs that API turned on for the key.
// * Maps Embed API (fallback, free): an iframe of Google's player. It can't report
//   moves, so the marker stays where you started, but tapping the map still moves it.
// If the JavaScript API refuses the key, we switch to the embed on the spot.
//
// Privacy: the spot goes to Google only when you open this, and the sheet says so.
import { h } from "./dom";

type MapLib = typeof import("maplibre-gl");
type LatLon = { lat: number; lon: number };

const KEY = (import.meta.env.VITE_GOOGLE_MAPS_KEY as string | undefined) ?? "";

export const streetViewReady = (): boolean => KEY.length > 0;

/** The embed address for Street View at a point, looking along `heading` (degrees from north). */
export function streetViewUrl(lat: number, lon: number, heading = 0, key = KEY): string {
  const q = new URLSearchParams({
    key,
    location: `${lat.toFixed(6)},${lon.toFixed(6)}`,
    heading: String(Math.round(((heading % 360) + 360) % 360)),
    pitch: "0",
    fov: "90",
  });
  return `https://www.google.com/maps/embed/v1/streetview?${q.toString()}`;
}

// --- Google's live Street View (Maps JavaScript API), loaded once on first use ----------
/* eslint-disable @typescript-eslint/no-explicit-any -- Google's script has no types here */
let google: Promise<any> | null = null;
let authFailed = false;
const authListeners = new Set<() => void>();

function loadGoogle(): Promise<any> {
  if (authFailed) return Promise.reject(new Error("key refused"));
  google ??= new Promise((resolve, reject) => {
    const w = window as any;
    // Google calls this when the key isn't allowed to use the JavaScript API.
    w.gm_authFailure = () => {
      authFailed = true;
      authListeners.forEach((fn) => fn());
    };
    w.__svReady = () => resolve(w.google);
    const s = document.createElement("script");
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(KEY)}&v=weekly&callback=__svReady&loading=async`;
    s.async = true;
    s.onerror = () => reject(new Error("couldn't load Google Maps"));
    document.head.append(s);
  });
  return google;
}

const BINOCULARS =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M5.5 6a2 2 0 0 1 2-2h1a1.5 1.5 0 0 1 1.5 1.5V8h4V5.5A1.5 1.5 0 0 1 15.5 4h1a2 2 0 0 1 2 2l1.9 8.2A4 4 0 1 1 13 16v-2h-2v2a4 4 0 1 1-7.4-1.8zM7 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4m10 0a2 2 0 1 0 0-4 2 2 0 0 0 0 4"/></svg>';

export interface LookAroundOptions {
  at: LatLon;
  heading: number;
  title?: string;
  maplibre: MapLib;
  style: string;
}

/** Open the look-around sheet. Closes with Done, Escape or Back. */
export function openStreetView({ at, heading, title = "Street View", maplibre, style }: LookAroundOptions): void {
  let here = at;
  let facing = heading;

  const photos = h("div", { class: "la-photos" });
  const expand = h(
    "button",
    { type: "button", class: "la-btn la-expand", "aria-label": "Bigger street view", "aria-pressed": "false" },
    "⤢",
  ) as HTMLButtonElement;
  const done = h("button", { type: "button", class: "la-btn la-done" }, "Done");
  const card = h(
    "div",
    { class: "la-card" },
    photos,
    h("div", { class: "la-top" }, expand, done),
    h("span", { class: "la-badge", "aria-hidden": "true" }, h("span", { class: "la-badge-icon" })),
  );
  (card.querySelector(".la-badge-icon") as HTMLElement).innerHTML = BINOCULARS;
  const mapBox = h("div", { class: "la-map" });
  const note = h("p", { class: "la-note" }, "Street View by Google · tap the map to look somewhere else");
  const sheet = h(
    "div",
    { class: "look-around", role: "dialog", "aria-modal": "true", "aria-label": title },
    card,
    mapBox,
    note,
  );
  document.body.append(sheet);

  // The map underneath, top-down like a street map, with "you" and the way you face.
  const m = new maplibre.Map({
    container: mapBox,
    style,
    center: [here.lon, here.lat],
    zoom: 17.2,
    attributionControl: { compact: true },
  });
  const markerEl = h("div", { class: "la-marker" }, h("span", { class: "la-cone" }), h("span", { class: "la-dot" }));
  (markerEl.querySelector(".la-dot") as HTMLElement).innerHTML = BINOCULARS;
  const marker = new maplibre.Marker({ element: markerEl, rotationAlignment: "map" })
    .setLngLat([here.lon, here.lat])
    .setRotation(facing)
    .addTo(m);
  const follow = (p: LatLon, move = true) => {
    here = p;
    marker.setLngLat([p.lon, p.lat]);
    if (move) m.easeTo({ center: [p.lon, p.lat], duration: 600 });
  };
  const face = (deg: number) => {
    facing = deg;
    marker.setRotation(deg);
  };

  // Photos: live panorama if Google lets us, else the embed.
  let goTo: (p: LatLon) => void = () => undefined;
  const useEmbed = () => {
    const frame = h("iframe", {
      class: "la-frame",
      title: `Street View: ${title}`,
      src: streetViewUrl(here.lat, here.lon, facing),
      allowfullscreen: "",
      referrerpolicy: "no-referrer-when-downgrade",
    }) as HTMLIFrameElement;
    photos.replaceChildren(frame);
    goTo = (p) => {
      follow(p);
      frame.src = streetViewUrl(p.lat, p.lon, facing);
    };
  };
  const onAuthFail = () => useEmbed();
  authListeners.add(onAuthFail);
  loadGoogle()
    .then((g) => {
      if (!sheet.isConnected || authFailed) return;
      // Its own box, so swapping in the embed later never pulls Google's nodes out from under it.
      const box = h("div", { class: "la-frame" });
      photos.replaceChildren(box);
      const pano = new g.maps.StreetViewPanorama(box, {
        position: { lat: here.lat, lng: here.lon },
        pov: { heading: facing, pitch: 0 },
        addressControl: false,
        fullscreenControl: false,
        motionTracking: false,
        motionTrackingControl: false,
        panControl: false,
        zoomControl: false,
        showRoadLabels: true,
        clickToGo: true,
      });
      pano.addListener("position_changed", () => {
        const p = pano.getPosition();
        if (p) follow({ lat: p.lat(), lon: p.lng() });
      });
      pano.addListener("pov_changed", () => face(pano.getPov().heading));
      const service = new g.maps.StreetViewService();
      goTo = (p) => {
        // Snap to the nearest street photo, outdoors, within a short walk.
        service
          .getPanorama({ location: { lat: p.lat, lng: p.lon }, radius: 80, sources: ["outdoor"] })
          .then((r: any) => pano.setPano(r.data.location.pano))
          .catch(() => {
            note.textContent = "No street photos there. Try closer to a road.";
          });
      };
    })
    .catch(useEmbed);

  m.on("click", (e) => goTo({ lat: e.lngLat.lat, lon: e.lngLat.lng }));

  expand.addEventListener("click", () => {
    const big = sheet.classList.toggle("is-big");
    expand.setAttribute("aria-pressed", String(big));
    expand.setAttribute("aria-label", big ? "Smaller street view" : "Bigger street view");
    setTimeout(() => m.resize(), 320);
  });
  const close = () => {
    authListeners.delete(onAuthFail);
    document.removeEventListener("keydown", onKey);
    m.remove();
    sheet.remove();
  };
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  done.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// Street View of a spot, inside the app, through Google's Maps Embed API: an iframe that
// shows Google's own Street View player. The Embed API is free (no per-view charge) but
// needs a key. The key is set at build time (VITE_GOOGLE_MAPS_KEY) and should be limited
// in Google Cloud to the Maps Embed API only. Without a key, the button doesn't show.
//
// Privacy: showing Street View sends that spot to Google, so it only happens when you tap
// the button, and the app tells you so on the panel.
import { h } from "./dom";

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

/** A sheet over the map with Street View of this spot. Closes with ✕, Escape or a tap outside. */
export function openStreetView(lat: number, lon: number, heading = 0, title = "Street View"): void {
  const close = () => {
    sheet.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  const frame = h("iframe", {
    class: "street-view-frame",
    title: `Street View: ${title}`,
    src: streetViewUrl(lat, lon, heading),
    allowfullscreen: "",
    loading: "eager",
    referrerpolicy: "no-referrer-when-downgrade",
  });
  const sheet = h(
    "div",
    { class: "street-view", role: "dialog", "aria-modal": "true", "aria-label": title },
    h(
      "div",
      { class: "street-view-card" },
      h(
        "div",
        { class: "street-view-head" },
        h("strong", {}, title),
        h(
          "button",
          { type: "button", class: "street-view-close", "aria-label": "Close Street View", onclick: close },
          "✕",
        ),
      ),
      frame,
      h("p", { class: "street-view-note" }, "Street View by Google. Drag to look around; tap the arrows to move."),
    ),
  );
  sheet.addEventListener("click", (e) => e.target === sheet && close());
  document.addEventListener("keydown", onKey);
  document.body.append(sheet);
}

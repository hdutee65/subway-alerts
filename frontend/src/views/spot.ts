// Pick any spot on the Explore map: drag the map and a pin in the middle marks the spot.
// The sheet below says its address and what comes near it, and can take you there.

import { api } from "../api";
import { h } from "../dom";
import { icon } from "../icons";
import { haptic } from "../native";
import { distanceM } from "../offline/planner";
import { type LineWay, nearList } from "./nearby";
import type { TripSide } from "./planlink";
import type { GoHere } from "./routemap";

const PICK_ZOOM = 13; // further out, the middle of the screen is half a borough
const SETTLE_MS = 350; // the map has stopped: not between two quick drags
const MOVED_M = 30;

interface SpotMap {
  getCenter(): { lat: number; lng: number };
  getZoom(): number;
  on(type: "movestart" | "moveend", fn: () => void): unknown;
}

export interface SpotPicker {
  pin: HTMLElement;
  sheet: HTMLElement;
  watch(m: SpotMap): void;
}

export function spotPicker(
  go: GoHere,
  pickStop: (stop: LineWay["stop"]) => void,
  plan: (stop: LineWay["stop"], side: TripSide) => void,
): SpotPicker {
  const pin = h(
    "div",
    { class: "spot-pin", "aria-hidden": "true", hidden: true },
    h("span", { class: "spot-pin-head" }),
    h("span", { class: "spot-pin-foot" }),
  );
  const title = h("strong", { class: "spot-title" }, "Explore");
  const note = h("small", {}, "Drag the map to any spot to see what comes there.");
  const goBtn = h(
    "button",
    { type: "button", class: "btn btn-primary spot-go", hidden: true },
    icon("walk", 16),
    " Go here",
  ) as HTMLButtonElement;
  const body = h("div", { class: "spot-lines" });
  const sheet = h(
    "section",
    { class: "map-card glass explore-card", "aria-label": "Around this spot" },
    h("div", { class: "spot-head" }, h("div", { class: "spot-name", "aria-live": "polite" }, title, note), goBtn),
    body,
  );
  let spot: { lat: number; lon: number } | null = null;
  let name = "";
  let asking: AbortController | null = null;
  goBtn.addEventListener("click", () => {
    if (!spot) return;
    haptic("success");
    go({ name: name || "Dropped pin", ...spot });
  });

  const show = (at: { lat: number; lon: number }) => {
    spot = at;
    name = "";
    asking?.abort();
    asking = new AbortController();
    const { signal } = asking;
    pin.hidden = false;
    goBtn.hidden = false;
    title.textContent = "This spot";
    note.textContent = "Finding the address…";
    api
      .placeAt(at, signal)
      .then((p) => {
        if (signal.aborted) return;
        name = p?.name ?? "";
        title.textContent = p ? `Near ${p.name}` : "This spot";
        note.textContent = p?.detail ?? "No address here";
      })
      .catch(() => {
        if (!signal.aborted) note.textContent = "Couldn't look up the address";
      });
    // A new list for a new spot; the old one stops refreshing once it's off the page.
    body.replaceChildren(
      nearList({
        load: (s) => api.departures(at, s),
        pick: pickStop,
        plan,
        empty: "No stations or bus stops around here.",
        max: 5,
      }),
    );
  };

  return {
    pin,
    sheet,
    watch(m) {
      let timer = 0;
      m.on("movestart", () => {
        clearTimeout(timer);
        pin.classList.add("is-moving");
      });
      m.on("moveend", () => {
        clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (!pin.isConnected) return;
          pin.classList.remove("is-moving");
          if (m.getZoom() < PICK_ZOOM) {
            pin.hidden = true;
            return;
          }
          const c = m.getCenter();
          if (spot && distanceM(spot.lat, spot.lon, c.lat, c.lng) < MOVED_M) {
            pin.hidden = false;
            return;
          }
          show({ lat: c.lat, lon: c.lng });
        }, SETTLE_MS);
      });
    },
  };
}

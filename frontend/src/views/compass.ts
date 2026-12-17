// "Walk to the station" guide: an arrow that points at the boarding station, with the
// distance, a turn hint, progress, and whether you'll make the train, updated as you
// move. GPS and the compass work without a data connection.
//
// The map turns with the phone's compass when it has one (iPhone asks permission first);
// otherwise it's drawn north-up and the text says which way to head.
import { bullet } from "../bullets";
import { h } from "../dom";
import { clockTime } from "../format";
import { localPlanner } from "../offline/data";
import { DETOUR, bearing, distanceM, walkSeconds } from "../offline/planner";
import { walkStreetMap } from "./routemap";
import { type Place, walkMap } from "./walkmap";
import { watchLocation } from "../locate";

interface Point {
  lat: number;
  lon: number;
}

const POINTS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
export const compassPoint = (deg: number): string =>
  POINTS[Math.round((((deg % 360) + 360) % 360) / 45) % 8] ?? "north";

/** How far, the way New York says it: feet for a few blocks, then miles. */
export function distanceLabel(meters: number): string {
  const feet = meters * 3.28084;
  if (feet < 1000) return `${Math.max(50, Math.round(feet / 50) * 50)} ft`;
  return `${(feet / 5280).toFixed(1)} mi`;
}

/** Which way to turn, given where you face and where the station is (both degrees from north). */
export function turnHint(heading: number, toward: number): string {
  const diff = ((toward - heading + 540) % 360) - 180; // -180..180, negative = left
  const abs = Math.abs(diff);
  if (abs <= 20) return "Straight ahead";
  if (abs >= 150) return "Turn around";
  const side = diff < 0 ? "left" : "right";
  return abs < 60 ? `Bear ${side}` : `Turn ${side}`;
}

/** Will you make the train? Seconds of slack between reaching the platform and the train leaving. */
export function paceLabel(slackS: number): { text: string; tone: "good" | "tight" | "late" } {
  const mins = Math.round(slackS / 60);
  if (slackS >= 120) return { text: `${mins} min to spare`, tone: "good" };
  if (slackS >= 0) return { text: "Tight: keep moving", tone: "tight" };
  return { text: "You'll likely catch the next one", tone: "late" };
}

type OrientationEvt = DeviceOrientationEvent & { webkitCompassHeading?: number };
type OrientationCtor = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<"granted" | "denied"> };

export interface GuideTrip {
  catchAt: number; // unix seconds the planned train leaves the station
  route: string;
  toward: string | null;
  bus: boolean;
  walkS: number; // how long the plan says this walk takes
}

export function walkGuide(station: { name: string } & Point, start: Point, trip?: GuideTrip): HTMLElement {
  let here = start;
  let heading: number | null = null;
  const startM = Math.max(1, distanceM(start.lat, start.lon, station.lat, station.lon));

  // The plan timed this walk along real streets to the right entrance; this guide only has
  // the straight line. Scale to the plan, so the two never disagree about making the train.
  const fit = trip ? Math.min(2.5, Math.max(0.5, trip.walkS / Math.max(30, walkSeconds(startM)))) : 1;

  const map = walkMap(station, start, [], true);
  const title = h("strong", { class: "cg-title" });
  const turn = h("span", { class: "cg-turn" });
  const detail = h("span", { class: "cg-detail" });
  const bar = h("span", { class: "cg-progress-fill" });
  const progress = h(
    "span",
    {
      class: "cg-progress",
      role: "progressbar",
      "aria-label": "Walk progress",
      "aria-valuemin": 0,
      "aria-valuemax": 100,
    },
    bar,
  );
  const pace = h("span", { class: "cg-pace" });
  const status = h("span", { class: "muted small", role: "status" });
  const then = trip?.route
    ? h(
        "span",
        { class: "cg-then muted small" },
        "Then take the ",
        bullet(trip.route, "sm"),
        trip.toward ? ` toward ${trip.toward}` : "",
      )
    : null;
  // A real street map when it can load; the drawn radar stays underneath for offline.
  const streetBox = h("div", { class: "walk-street" });
  const box = h(
    "div",
    { class: "compass-guide" },
    streetBox,
    map.svg,
    h("div", { class: "cg-text" }, title, turn, detail),
    progress,
    pace,
    then,
    h("div", { class: "cg-actions" }, status),
    h(
      "p",
      { class: "muted small cg-note" },
      trip?.bus
        ? "The pin marks the bus stop. Check the sign for your bus and direction."
        : "The pin marks the middle of the station; entrances can be on any corner.",
    ),
  );

  const street = walkStreetMap(streetBox, station, start, () => {
    streetBox.remove();
    box.classList.remove("cg-street");
  });
  box.classList.add("cg-street");

  const draw = () => {
    const meters = distanceM(here.lat, here.lon, station.lat, station.lon);
    const toward = bearing(here.lat, here.lon, station.lat, station.lon);
    const arrived = meters < 40;
    const walkS = walkSeconds(meters) * fit;
    const now = Date.now() / 1000;
    box.classList.toggle("cg-arrived", arrived);
    // With a compass the map turns so "up" is where you face; without one, up is north.
    map.update(here, heading);
    street.update(here, heading);
    title.textContent = arrived ? `You're at ${station.name}` : ""; // the chip above already names the station
    turn.textContent = arrived ? "" : heading === null ? `Head ${compassPoint(toward)}` : turnHint(heading, toward);
    detail.textContent = arrived
      ? trip?.bus
        ? "Wait by the bus stop sign."
        : "Look for the station entrance."
      : `${distanceLabel(meters * DETOUR)} · about ${Math.max(1, Math.round(walkS / 60))} min · there by ${clockTime(now + walkS)}`;
    const pct = Math.round(Math.min(1, Math.max(0, 1 - meters / startM)) * 100);
    bar.style.width = `${arrived ? 100 : pct}%`;
    progress.setAttribute("aria-valuenow", String(arrived ? 100 : pct));
    if (trip) {
      const p = paceLabel(trip.catchAt - (now + walkS));
      pace.textContent = `${trip.bus ? "Bus" : "Train"} at ${clockTime(trip.catchAt)} · ${p.text}`;
      pace.dataset.tone = p.tone;
    }
  };

  const onOrientation = (e: Event) => {
    if (!box.isConnected) return stopOrientation();
    const ev = e as OrientationEvt;
    const value =
      typeof ev.webkitCompassHeading === "number"
        ? ev.webkitCompassHeading // iPhone: degrees from north
        : ev.absolute && ev.alpha !== null
          ? 360 - ev.alpha // Android: alpha turns counter-clockwise
          : null;
    if (value === null) return;
    heard = true;
    // Small wobbles don't redraw; turns do, a few times a second at most.
    const now = performance.now();
    if (heading !== null && Math.abs(((value - heading + 540) % 360) - 180) < 3) return;
    if (now - lastTurn < 120) return;
    lastTurn = now;
    heading = value;
    draw();
  };
  let heard = false;
  let lastTurn = 0;
  const stopOrientation = () => {
    window.removeEventListener("deviceorientationabsolute", onOrientation);
    window.removeEventListener("deviceorientation", onOrientation);
  };

  // The compass turns on by itself. Listen straight away: if the phone already allows
  // motion (Android, or iPhone once allowed), readings just arrive. An iPhone that hasn't
  // allowed it yet only asks during a tap, so then the first tap anywhere asks.
  window.addEventListener("deviceorientationabsolute", onOrientation);
  window.addEventListener("deviceorientation", onOrientation);
  const ctor = window.DeviceOrientationEvent as OrientationCtor | undefined;
  if (ctor?.requestPermission) {
    const ask = () => ctor.requestPermission?.() ?? Promise.resolve("granted");
    window.setTimeout(() => {
      if (heard || !box.isConnected) return;
      status.textContent = "Tap anywhere to turn on the compass.";
      const onTap = () => {
        void ask()
          .then((answer) => {
            status.textContent =
              answer === "granted"
                ? "The map turns with you. Hold your phone flat."
                : "Compass is off. Follow the direction in the text.";
          })
          .catch(() => undefined);
      };
      document.addEventListener("click", onTap, { once: true, capture: true });
    }, 1200);
  }

  const stopWatch = watchLocation((p) => {
    if (!box.isConnected && box.dataset.shown) {
      stopWatch();
      stopOrientation();
      return;
    }
    here = p;
    draw();
  });
  // Keep the "there by" time and the pace fresh even when standing still.
  const timer = setInterval(() => {
    if (box.isConnected) box.dataset.shown = "1";
    else if (box.dataset.shown) return clearInterval(timer);
    draw();
  }, 15_000);
  requestAnimationFrame(() => {
    if (box.isConnected) box.dataset.shown = "1";
  });
  // Other stations nearby help you get your bearings (from the offline data, if loaded).
  localPlanner()
    .then((planner) => {
      const near: Place[] = Object.values(planner.data.stations).filter(
        (s) =>
          s.name !== station.name && distanceM(start.lat, start.lon, s.lat, s.lon) < Math.max(250, startM * 1.25) * 1.9,
      );
      // One dot per station name (big stations have one id per line).
      const seen = new Set<string>();
      const unique = near.filter((s) => !seen.has(s.name) && seen.add(s.name));
      const fresh = walkMap(station, start, unique, true);
      map.svg.replaceWith(fresh.svg);
      Object.assign(map, fresh);
      draw();
    })
    .catch(() => undefined);
  draw();
  return box;
}

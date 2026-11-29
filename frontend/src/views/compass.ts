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
import { bearing, distanceM, walkSeconds } from "../offline/planner";
import { type Place, walkMap } from "./walkmap";

interface Point {
  lat: number;
  lon: number;
}

const POINTS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
export const compassPoint = (deg: number): string =>
  POINTS[Math.round((((deg % 360) + 360) % 360) / 45) % 8] ?? "north";

export function distanceLabel(meters: number): string {
  if (meters < 1000) return `${Math.max(10, Math.round(meters / 10) * 10)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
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
}

export function walkGuide(station: { name: string } & Point, start: Point, trip?: GuideTrip): HTMLElement {
  let here = start;
  let heading: number | null = null;
  const startM = Math.max(1, distanceM(start.lat, start.lon, station.lat, station.lon));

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
  const compassBtn = h("button", { class: "btn btn-ghost btn-small", type: "button" }, "🧭 Use compass");
  const then = trip?.route
    ? h(
        "span",
        { class: "cg-then muted small" },
        "Then take the ",
        bullet(trip.route, "sm"),
        trip.toward ? ` toward ${trip.toward}` : "",
      )
    : null;
  const box = h(
    "div",
    { class: "compass-guide" },
    map.svg,
    h("div", { class: "cg-text" }, title, turn, detail),
    progress,
    pace,
    then,
    h("div", { class: "cg-actions" }, compassBtn, status),
    h(
      "p",
      { class: "muted small cg-note" },
      "The map marks the middle of each station; entrances can be on any corner. Streets aren't drawn.",
    ),
  );

  const draw = () => {
    const meters = distanceM(here.lat, here.lon, station.lat, station.lon);
    const toward = bearing(here.lat, here.lon, station.lat, station.lon);
    const arrived = meters < 40;
    const walkS = walkSeconds(meters);
    const now = Date.now() / 1000;
    box.classList.toggle("cg-arrived", arrived);
    // With a compass the map turns so "up" is where you face; without one, up is north.
    map.update(here, heading);
    title.textContent = arrived ? `You're at ${station.name}` : ""; // the chip above already names the station
    turn.textContent = arrived ? "" : heading === null ? `Head ${compassPoint(toward)}` : turnHint(heading, toward);
    detail.textContent = arrived
      ? "Look for the entrance and head down to the platform."
      : `${distanceLabel(meters)} · about ${Math.max(1, Math.round(walkS / 60))} min · there by ${clockTime(now + walkS)}`;
    const pct = Math.round(Math.min(1, Math.max(0, 1 - meters / startM)) * 100);
    bar.style.width = `${arrived ? 100 : pct}%`;
    progress.setAttribute("aria-valuenow", String(arrived ? 100 : pct));
    if (trip) {
      const p = paceLabel(trip.catchAt - (now + walkS));
      pace.textContent = `Train at ${clockTime(trip.catchAt)} · ${p.text}`;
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
    heading = value;
    draw();
  };
  const stopOrientation = () => {
    window.removeEventListener("deviceorientationabsolute", onOrientation);
    window.removeEventListener("deviceorientation", onOrientation);
  };

  compassBtn.addEventListener("click", async () => {
    const ctor = window.DeviceOrientationEvent as OrientationCtor | undefined;
    if (!ctor) {
      status.textContent = "This device has no compass. Follow the direction in the text.";
      return;
    }
    try {
      if (ctor.requestPermission && (await ctor.requestPermission()) !== "granted") {
        status.textContent = "Compass access was declined.";
        return;
      }
    } catch {
      status.textContent = "Couldn't turn on the compass.";
      return;
    }
    window.addEventListener("deviceorientationabsolute", onOrientation);
    window.addEventListener("deviceorientation", onOrientation);
    compassBtn.hidden = true;
    status.textContent = "Hold your phone flat. The map turns to match the way you face.";
  });

  if (navigator.geolocation) {
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        if (!box.isConnected && box.dataset.shown) {
          navigator.geolocation.clearWatch(id);
          stopOrientation();
          return;
        }
        here = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        draw();
      },
      () => undefined,
      { enableHighAccuracy: true, maximumAge: 5000 },
    );
  }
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

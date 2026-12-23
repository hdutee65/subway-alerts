import {
  ApiError,
  type PlanOption,
  type PlanResponse,
  type PlanStep,
  type PlanStop,
  type StationsResponse,
  type TripEnd,
  api,
  type RouteInfo,
  type LineStatus,
} from "../api";
import { carTip } from "../boarding";
import { type Point, locate, locationAllowed, watchLocation } from "../locate";
import { bullet, isElsewhere, isLirr, routeColor, routeLabel, routeName, setRoutes, vehicleOf } from "../bullets";
import { clear, h, toast } from "../dom";
import { clockTime, entranceText, minutesLabel, stationLabels } from "../format";
import { haptic } from "../native";
import { localPlanner, localStations } from "../offline/data";
import { PlanError, TooFarError, bearing, distanceM } from "../offline/planner";
import { loading, problem } from "./common";
import { compassPoint, distanceLabel, walkGuide } from "./compass";
import { type RecentTrip, type SavedPlace, addRecent, addTrip, savedPlaces, setFavorite } from "../saved-places";
import { matchStations, suggestions } from "./suggest";
import { liveIcon, stationBoard } from "./departures";
import { walkThere } from "./walkthere";
import { type LineWay, type NearLine, dataCredit, nearList } from "./nearby";
import { departureChoices, startGo } from "./go";
import { openTimeSheet } from "./timesheet";
import { remindButton } from "./remindbutton";
import { openLineSheet } from "./linesheet";
import { onPlanWith } from "./planlink";
import { fareLabel, tripFare } from "../fare";
import { applyPrefs, customized, loadPrefs, openPrefsSheet } from "./tripprefs";
import { type GoHere, heroMap, openExploreMap, openRouteMap } from "./routemap";
import { walkMap } from "./walkmap";
import { openEditor, stations } from "./editor";
import { alertCard } from "./alertcard";
import { rideCard } from "./ride";
import { icon } from "../icons";

const LAST_TRIP = "subway-alerts:last-trip";
const MY_LOCATION = "My location";
const API_TIMEOUT_MS = 10_000;
const LONG_WALK_MIN = 30; // a walk this long to or from a typed place gets a note

/** A point with a name is a typed place; without one it's the phone's own location. */
type NamedPoint = Point & { name?: string };
const gps = (end: TripEnd): Point | null => (typeof end === "string" || end.name ? null : end);

/**
 * Live plan from the API when there's signal; otherwise the same search on the phone,
 * from the schedule. Only network failures fall back: a real answer like "unknown
 * station" from the server is shown as is.
 */
async function findRoute(origin: TripEnd, to: TripEnd, at?: number): Promise<PlanResponse> {
  if (navigator.onLine !== false) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), API_TIMEOUT_MS);
    try {
      const plan = await api.plan(origin, to, timeout.signal, at);
      rememberBusColors(plan);
      return plan;
    } catch (err) {
      if (err instanceof ApiError) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  const planner = await localPlanner();
  try {
    const start = typeof origin === "string" ? origin : planner.nearby(origin.lat, origin.lon);
    const end = typeof to === "string" ? to : planner.nearby(to.lat, to.lon);
    const names = {
      from: typeof origin === "string" ? undefined : origin.name,
      to: typeof to === "string" ? undefined : to.name,
    };
    return { ...planner.response(start, end, at ? new Date(at * 1000) : new Date(), names), offline: true };
  } catch (err) {
    if (err instanceof TooFarError)
      throw new ApiError(503, "Couldn't reach our server. Without it, only subway and LIRR trips can be planned");
    if (err instanceof PlanError) throw new ApiError(422, err.message);
    throw err;
  }
}
/** Bus routes aren't in the station list: take their colors from the plan. */
function rememberBusColors(plan: PlanResponse): void {
  const buses: Record<string, RouteInfo> = {};
  for (const o of plan.options)
    for (const s of o.steps)
      if (s.mode === "bus" && s.route && s.color && !s.label)
        buses[s.route] = {
          name: s.route_name ?? s.route,
          color: s.color,
          text_color: s.text_color ?? "#FFFFFF",
          sort: 1000,
        };
  setRoutes(buses);
}

/**
 * The latest trip that still gets there by `target`. The schedule changes through the day,
 * so start from a guess and slide the departure by how early or late the trip lands; a few
 * tries settle it. If nothing makes it, the earliest arrival found comes back with `late`.
 */
export async function planArriveBy(
  origin: TripEnd,
  to: TripEnd,
  target: number,
  find: (o: TripEnd, t: TripEnd, at?: number) => Promise<PlanResponse> = findRoute,
): Promise<PlanResponse> {
  const now = Math.floor(Date.now() / 1000);
  const arrival = (plan: PlanResponse) => Math.min(...plan.options.map((o) => o.arrive_at));
  let start = target - 45 * 60;
  let fit: PlanResponse | null = null;
  let late: PlanResponse | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const at = Math.max(start, now);
    const plan = await find(origin, to, at > now + LIVE_WINDOW_S ? at : undefined);
    const slack = target - arrival(plan);
    if (slack >= 0) {
      if (!fit || plan.generated_at > fit.generated_at) fit = plan;
      if (slack < ARRIVE_SLACK_S) break; // close enough to the deadline
      start = at + slack - 60;
    } else {
      if (!late || arrival(plan) < arrival(late)) late = plan;
      if (at === now) break; // even leaving now is too late
      start = at + slack - 120;
    }
  }
  if (fit) return { ...fit, options: fit.options.filter((o) => o.arrive_at <= target), arrive_by: target };
  return { ...(late as PlanResponse), arrive_by: target, late: true };
}

const LIVE_WINDOW_S = 5 * 60; // the API uses live trains for anything sooner
const ARRIVE_SLACK_S = 6 * 60;

const SEVERITY = ["good", "planned", "delays", "suspended"] as const;

const REMEMBER_MS = 2 * 3600_000; // an older last trip isn't what you're about to do

function remembered(): { from: string; to: string } | null {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_TRIP) ?? "null") as {
      from?: string;
      to?: string;
      at?: number;
    } | null;
    if (!saved?.at || Date.now() - saved.at > REMEMBER_MS) return null;
    return saved.from && saved.to ? { from: saved.from, to: saved.to } : null;
  } catch {
    return null;
  }
}

/** Keep the last station-to-station trip; `null` forgets it (a trip from your location came after). */
function remember(from: string | null, to?: string): void {
  try {
    if (from === null) localStorage.removeItem(LAST_TRIP);
    else localStorage.setItem(LAST_TRIP, JSON.stringify({ from, to, at: Date.now() }));
  } catch {
    /* private mode */
  }
}

/** Trip from the URL ("#plan?from=A41&to=A32"), else the last one searched. */
function initialTrip(): { from: string; to: string } | null {
  const query = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const from = query.get("from");
  const to = query.get("to");
  return from && to ? { from, to } : remembered();
}

/** "Go here" from a map: set by the plan screen while it's open. */
let goHere: GoHere | undefined;

/**
 * The trip on screen, kept while the app is open so switching tabs and coming back shows
 * it as you left it (no re-plan, no older remembered trip taking its place). Memory only:
 * it can hold your location, so it's never stored or put in the URL.
 */
interface PlanSession {
  origin: TripEnd;
  to: TripEnd;
  fromText: string;
  toText: string;
  here: Point | null;
  plan: PlanResponse;
  at: number; // when it was planned (ms)
}
let session: PlanSession | null = null;
const SESSION_FRESH_MS = 60_000; // older than this, refresh it quietly when you come back

/** A friendly line over the title, by the time of day. */
function greeting(hour = new Date().getHours()): string {
  return hour < 5 ? "Late night ride?" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

export async function renderPlan(root: HTMLElement, signal: AbortSignal): Promise<void> {
  // Map first, like a maps app: a live aerial map up top, the trip card over it like a sheet.
  document.body.classList.add("plan-mapped");
  signal.addEventListener("abort", () => document.body.classList.remove("plan-mapped"));
  const hero = h(
    "div",
    { class: "plan-hero", role: "button", tabindex: 0, "aria-label": "Open the map around you" },
    h(
      "header",
      { class: "view-head plan-head" },
      h("p", { class: "plan-hello" }, greeting()),
      h("h1", {}, "Plan a trip"),
    ),
    h("span", { class: "hero-open" }, icon("map", 16), "Explore"),
  );
  const heroLive = heroMap(hero, signal, () => void openExploreMap((p) => goHere?.(p)));
  root.append(hero);
  const formBox = h("div", {}, loading("Loading stations…"));
  const results = h("section", { class: "plan-results", "aria-live": "polite" });
  const nearBox = nearMe(() => void openExploreMap((p) => goHere?.(p)));
  root.append(formBox, results, rideCard(signal), nearBox, serviceNow(signal));

  let data: StationsResponse;
  try {
    // Offline, the station list comes from the schedule file the app keeps.
    data = await stations().catch(() => localPlanner().then(localStations));
  } catch (err) {
    if (signal.aborted) return;
    clear(formBox);
    formBox.append(problem(err, () => location.reload()));
    return;
  }
  // The planner also knows the LIRR: add its stations to the list and its branches to the bullets.
  const network = await localPlanner().catch(() => null);
  if (network) {
    const all = localStations(network);
    data = { ...data, routes: { ...all.routes, ...data.routes }, stations: { ...all.stations, ...data.stations } };
    setRoutes(all.routes);
  }
  if (signal.aborted) return;

  const labels = stationLabels(data.stations, routeLabel);
  const labelOf = new Map([...labels].map(([label, id]) => [id, label]));
  const field = (label: string, placeholder: string) =>
    h("input", {
      type: "text",
      placeholder,
      autocomplete: "off",
      autocapitalize: "words",
      enterkeyhint: "go",
      "aria-label": label,
    });
  const from = field("From", "My location");
  const to = field("To", "Where to?");
  /** The box around an input with its name on show, so From and To are never a guess. */
  const fieldBox = (name: string, input: HTMLInputElement) => {
    // A long name stays scrolled to its end after typing; show its start once you leave.
    input.addEventListener("blur", () => (input.scrollLeft = 0));
    return h(
      "div",
      { class: "plan-field", onclick: () => input.focus() },
      h("span", { class: "plan-field-name", "aria-hidden": "true" }, name),
      input,
    );
  };
  const stationNames = [...labels.keys()];
  const fromSuggest = suggestions(from, stationNames, () => to.focus());
  const toSuggest = suggestions(to, stationNames, () => {
    if (from.value.trim()) form.requestSubmit();
  });
  let here: Point | null = null; // set by the location button; never stored or put in the URL

  // One-tap places: Home, Work and recent searches (kept on this phone only).
  let target: HTMLInputElement | null = null; // the box a chip fills; the last one focused
  for (const input of [from, to]) input.addEventListener("focus", () => (target = input));
  const quick = h("div", { class: "quick-places", role: "group", "aria-label": "Saved and recent places" });
  /** Put a saved place in a box, as if it had been picked from the suggestions. */
  const setEnd = (input: HTMLInputElement, place: SavedPlace) => {
    const box = input === from ? fromSuggest : toSuggest;
    const label = place.station ? labelOf.get(place.station) : undefined;
    input.value = label ?? place.name;
    box.setPlace(
      place.lat !== undefined && place.lon !== undefined && !label
        ? { name: place.name, detail: "", lat: place.lat, lon: place.lon }
        : null,
    );
    if (input === from) here = null;
  };
  const fill = (place: SavedPlace) => {
    const input = target ?? to; // most taps pick where you're going; From can stay "my location"
    setEnd(input, place);
    haptic();
    if (to.value.trim())
      form.requestSubmit(); // an empty From means "from here"
    else to.focus();
  };
  // Recent trips: the whole trip again in one tap, with the lines it took last time.
  const tripsBox = h("section", { class: "recent-trips", hidden: true, "aria-label": "Recent trips" });
  const replay = (trip: RecentTrip) => {
    haptic();
    if (trip.from) setEnd(from, trip.from);
    else {
      from.value = ""; // an empty From means "from here", found again now
      fromSuggest.setPlace(null);
      here = null;
    }
    setEnd(to, trip.to);
    form.requestSubmit();
  };
  const drawTrips = () => {
    const short = (name: string) => name.replace(/ \(.*\)$/, "");
    const trips = savedPlaces().trips;
    tripsBox.replaceChildren(
      h("h2", { class: "recent-trips-h" }, "Recent trips"),
      ...trips.map((t, i) =>
        h(
          "button",
          {
            type: "button",
            class: "recent-trip",
            style: `--i:${i}`,
            "aria-label": `${t.from ? short(t.from.name) : "My location"} to ${short(t.to.name)}, about ${t.minutes} minutes`,
            onclick: () => replay(t),
          },
          h(
            "span",
            { class: "recent-trip-ends" },
            h("span", { class: "recent-trip-from" }, t.from ? short(t.from.name) : "My location"),
            h("span", { class: "recent-trip-to" }, short(t.to.name)),
          ),
          h(
            "span",
            { class: "recent-trip-lines", "aria-hidden": "true" },
            t.lines.slice(0, 4).map((r) => bullet(r, "sm")),
          ),
          h("span", { class: "recent-trip-min", "aria-hidden": "true" }, `${t.minutes}`, h("small", {}, "min")),
        ),
      ),
    );
    tripsBox.hidden = trips.length === 0;
  };
  // One tap home (or to work) from wherever you are, like "Get me home" in other apps.
  const homeRow = h("div", { class: "go-places", hidden: true });
  const drawHomeRow = () => {
    const { home, work, trips } = savedPlaces();
    const lastMinutes = (p: SavedPlace) =>
      trips.find((t) => !t.from && t.to.name === p.name && t.to.station === p.station)?.minutes;
    const pill = (kind: "home" | "work", place: SavedPlace, text: string) => {
      const mins = lastMinutes(place);
      return h(
        "button",
        {
          type: "button",
          class: `go-place go-place-${kind}`,
          "aria-label": `${text} from where you are`,
          onclick: () => replay({ from: null, to: place, lines: [], minutes: 0 }),
        },
        h("span", { class: "go-place-icon" }, icon(kind, 18)),
        h("span", { class: "go-place-text" }, h("strong", {}, text), mins ? h("small", {}, `about ${mins} min`) : null),
      );
    };
    homeRow.replaceChildren(
      ...[home ? pill("home", home, "Get me home") : null, work ? pill("work", work, "To work") : null].filter(
        (x): x is HTMLButtonElement => x !== null,
      ),
    );
    homeRow.hidden = !home && !work;
  };
  const drawQuick = () => {
    drawHomeRow();
    const { home, work, recent } = savedPlaces();
    const chip = (icon: string | HTMLElement, text: string, place: SavedPlace, kind = "") =>
      h(
        "button",
        {
          type: "button",
          class: `place-tile${kind ? ` tile-${kind}` : ""}`,
          title: text,
          onpointerdown: (e: Event) => e.preventDefault(),
          onclick: () => fill(place),
        },
        h("span", { class: "tile-icon", "aria-hidden": "true" }, icon),
        h("span", { class: "tile-name" }, text),
      );
    const chips = [
      home ? chip(icon("home", 22), "Home", home, "home") : null,
      work ? chip(icon("work", 22), "Work", work, "work") : null,
      ...recent
        .filter((r) => !(home && r.name === home.name) && !(work && r.name === work.name))
        .slice(0, 4)
        .map((r) => {
          // A recent station wears its first line's bullet; an address gets a pin.
          const line = r.station ? data.stations[r.station]?.routes[0] : undefined;
          return chip(
            line ? bullet(line, "lg") : icon("pin", 22),
            r.name.replace(/ \(.*\)$/, ""),
            r,
            line ? "line" : "spot",
          );
        }),
    ].filter((c): c is HTMLButtonElement => c !== null);
    quick.replaceChildren(...chips);
    quick.hidden = chips.length === 0;
  };
  // Leave now, or at a time you pick (the schedule then, instead of live trains).
  const leaveAt = h("input", { type: "datetime-local", class: "leave-at", "aria-label": "Leave at" });
  const nowBtn = h(
    "button",
    { type: "button", class: "chip chip-on", "aria-pressed": "true", onclick: () => setLeave("") },
    "Now",
  );
  const setLeave = (value: string) => {
    leaveAt.value = value;
    const now = !value;
    nowBtn.classList.toggle("chip-on", now);
    nowBtn.setAttribute("aria-pressed", String(now));
    leaveAt.classList.toggle("leave-set", !now);
    drawTime();
  };
  leaveAt.addEventListener("change", () => setLeave(leaveAt.value));
  // "Leave at" a time, or "Arrive by" one (the planner then works out when to leave).
  const mode = h(
    "select",
    { class: "leave-mode", "aria-label": "Leave at or arrive by" },
    h("option", { value: "leave" }, "Leave at"),
    h("option", { value: "arrive" }, "Arrive by"),
  ) as HTMLSelectElement;
  mode.addEventListener("change", () => {
    leaveAt.setAttribute("aria-label", mode.value === "arrive" ? "Arrive by" : "Leave at");
    if (mode.value === "arrive" && !leaveAt.value) leaveAt.focus();
    drawTime();
  });
  const localInput = (ms: number) => {
    const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
    return d.toISOString().slice(0, 16);
  };
  // The time opens a sheet with wheels; picking a time there plans the trip right away.
  const timeBtn = h("button", {
    type: "button",
    class: "chip time-chip",
    "aria-haspopup": "dialog",
    onclick: () => {
      haptic();
      const at = leaveAt.value ? new Date(leaveAt.value).getTime() : NaN;
      openTimeSheet(
        { mode: mode.value === "arrive" ? "arrive" : "leave", at: Number.isFinite(at) ? at : null },
        (pick) => {
          mode.value = pick.mode;
          leaveAt.setAttribute("aria-label", pick.mode === "arrive" ? "Arrive by" : "Leave at");
          setLeave(pick.at ? localInput(pick.at) : "");
          if (to.value.trim()) form.requestSubmit();
        },
      );
    },
  });
  // Back to "now" in one tap, without opening the sheet.
  const timeClear = h(
    "button",
    {
      type: "button",
      class: "time-clear",
      "aria-label": "Leave now instead",
      hidden: true,
      onclick: () => {
        haptic();
        mode.value = "leave";
        setLeave("");
        if (to.value.trim() && lastTrip) form.requestSubmit();
      },
    },
    "✕",
  );
  const drawTime = () => {
    const t = leaveAt.value ? new Date(leaveAt.value) : null;
    const when = t && Number.isFinite(t.getTime()) ? clockTime(Math.floor(t.getTime() / 1000)) : null;
    // Two lines: what kind of time, then the time itself (now, ticking, or the one picked).
    timeBtn.replaceChildren(
      when ? icon("clock", 18) : h("span", { class: "time-live", "aria-hidden": "true" }),
      h(
        "span",
        { class: "time-text" },
        h("span", { class: "time-kicker" }, mode.value === "arrive" && when ? "Arrive by" : "Leave"),
        h("strong", {}, when ?? `Now · ${clockTime(Math.floor(Date.now() / 1000))}`),
      ),
      h("span", { class: "time-caret", "aria-hidden": "true" }, "▾"),
    );
    timeBtn.setAttribute(
      "aria-label",
      when ? `${mode.value === "arrive" ? "Arrive by" : "Leave"} ${when}` : "Leave now",
    );
    timeBtn.classList.toggle("chip-on", Boolean(when));
    timeClear.hidden = !when;
  };
  drawTime();
  // Keep "Now · 3:41 PM" honest while the screen is open.
  const tick = window.setInterval(() => {
    if (!timeBtn.isConnected) return clearInterval(tick);
    if (!leaveAt.value) drawTime();
  }, 20_000);
  /** Now (nothing), a departure, or an arrival deadline, in unix seconds. */
  const timeChoice = (): { at?: number; arriveBy?: number } => {
    const t = leaveAt.value ? new Date(leaveAt.value).getTime() : NaN;
    if (!Number.isFinite(t)) return {};
    if (mode.value === "arrive") return t > Date.now() ? { arriveBy: Math.floor(t / 1000) } : {};
    return t > Date.now() + 5 * 60_000 ? { at: Math.floor(t / 1000) } : {};
  };

  /** A trip end the way the rider would want it back: a station label or a named point. */
  const keep = (end: TripEnd, name: string): SavedPlace | null => {
    if (typeof end === "string") return { name: labelOf.get(end) ?? name, station: end };
    return end.name ? { name: end.name, lat: end.lat, lon: end.lon } : null; // never your GPS position
  };
  const near = h("p", { class: "near muted small", role: "status" });
  from.addEventListener("input", () => {
    if (from.value !== MY_LOCATION) here = null;
  });
  /** The subway or LIRR station you're near, or null: outside New York there isn't one. */
  const nearText = async (at: Point): Promise<string | null> => {
    try {
      const planner = await localPlanner();
      const [id, walkS] = [...planner.nearby(at.lat, at.lon)].sort((a, b) => a[1] - b[1])[0] ?? ["", Infinity];
      if (walkS > LONG_WALK_MIN * 60) return null;
      return `You're near ${planner.name(id)} · about ${Math.max(1, Math.round(walkS / 60))} min walk`;
    } catch {
      return null;
    }
  };
  /** Find the phone and make it the start. False (with the reason shown) if it can't. */
  const findMe = async (): Promise<boolean> => {
    near.textContent = "Finding you…";
    try {
      here = await locate();
      from.value = MY_LOCATION;
      fromSuggest.setPlace(null);
      near.textContent = (await nearText(here)) ?? "Got your location.";
      return true;
    } catch (err) {
      near.textContent = err instanceof Error ? err.message : "Couldn't find your location.";
      return false;
    }
  };
  const locateBtn = h(
    "button",
    {
      class: "locate",
      type: "button",
      "aria-label": "Start from my location",
      title: "Start from my location",
      onclick: async () => {
        locateBtn.disabled = true;
        const ok = await findMe();
        locateBtn.disabled = false;
        if (!ok) return;
        if (to.value.trim()) form.requestSubmit();
        else to.focus();
      },
    },
    icon("locate", 20),
  );
  // A place picked on a map: plan there, from where you are unless you typed a start.
  goHere = (place) => {
    to.value = place.name;
    toSuggest.setPlace({ name: place.name, detail: "", lat: place.lat, lon: place.lon });
    haptic();
    form.requestSubmit(); // from where you are unless you typed a start
  };
  const error = h("p", { class: "form-error", role: "alert" });
  const go = h(
    "button",
    { class: "btn btn-primary go-btn", type: "submit", "aria-label": "Find the fastest route" },
    h("span", { class: "go-label" }, "Go"),
    h("span", { class: "go-arrow", "aria-hidden": "true" }),
  );
  (go.lastElementChild as HTMLElement).innerHTML =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h13M13 6l6 6-6 6"/></svg>';
  const swap = h(
    "button",
    {
      class: "swap",
      type: "button",
      "aria-label": "Swap start and destination",
      onclick: () => {
        if (from.value === MY_LOCATION) return; // "my location" can't be a destination
        const [fromPlace, toPlace] = [fromSuggest.place(), toSuggest.place()];
        [from.value, to.value] = [to.value, from.value];
        fromSuggest.setPlace(toPlace);
        toSuggest.setPlace(fromPlace);
      },
    },
    "⇅",
  );

  const form = h(
    "form",
    { class: "card plan-form", novalidate: true },
    h(
      "div",
      { class: "plan-fields" },
      h(
        "div",
        { class: "plan-pins", "aria-hidden": "true" },
        h("span", { class: "pin pin-from" }),
        h("span", { class: "pin-line" }),
        h("span", { class: "pin pin-to" }),
      ),
      h(
        "div",
        { class: "plan-inputs" },
        h("div", { class: "from-row" }, fieldBox("From", from), locateBtn),
        fromSuggest.box,
        fieldBox("To", to),
        toSuggest.box,
      ),
      swap,
    ),
    homeRow,
    quick,
    h("div", { class: "plan-actions" }, h("span", { class: "plan-actions-left" }, timeBtn, timeClear), go),
    error,
  );
  // Once a trip shows, the form folds into one line ("Bedford Av → Columbus Circle") so the
  // routes get the screen. Tap it to change the trip.
  let lastTrip: [TripEnd, TripEnd] | null = null;
  const summaryText = h("span", { class: "summary-text" });
  const summaryTime = h("small", { class: "summary-time" });
  const summary = h(
    "div",
    { class: "trip-summary", hidden: true },
    h(
      "button",
      {
        type: "button",
        class: "summary-edit",
        "aria-label": "Edit trip",
        onclick: () => {
          compact(false);
          to.focus();
        },
      },
      h(
        "span",
        { class: "plan-pins", "aria-hidden": "true" },
        h("span", { class: "pin pin-from" }),
        h("span", { class: "pin-line" }),
        h("span", { class: "pin pin-to" }),
      ),
      summaryText,
    ),
    h(
      "button",
      {
        type: "button",
        class: "summary-refresh",
        "aria-label": "Refresh this trip",
        onclick: () => {
          haptic();
          if (lastTrip) void search(...lastTrip);
        },
      },
      h("span", { "aria-hidden": "true" }, "↻"),
      summaryTime,
    ),
  );
  const compact = (on: boolean) => {
    form.hidden = on;
    summary.hidden = !on;
    nearBox.hidden = on;
    tripsBox.hidden = on || savedPlaces().trips.length === 0;
  };
  clear(formBox);
  formBox.append(summary, form, near, tripsBox);
  drawTrips();

  let latest = 0; // only the newest search may draw results (a remembered trip can still be loading)
  /**
   * Plan a trip and show it. With `cached`, show that plan at once; `quiet` keeps what's on
   * screen while a fresh plan loads (coming back to a trip that's a little old).
   */
  const search = async (origin: TripEnd, toId: TripEnd, cached?: PlanResponse, quiet = false) => {
    const mine = ++latest;
    error.textContent = "";
    if (!cached && !quiet) {
      clear(results);
      heroLive.card(null);
      results.append(routeSkeleton());
      heroLive.status("Finding routes…");
    }
    // From where you are, the map up top flies to you and follows you while the trip loads.
    if (gps(origin)) heroLive.follow();
    go.disabled = !cached;
    try {
      const when = timeChoice();
      const plan =
        cached ??
        (when.arriveBy ? await planArriveBy(origin, toId, when.arriveBy) : await findRoute(origin, toId, when.at));
      if (signal.aborted || mine !== latest) return;
      // Remember it for this visit (see PlanSession); trips for later aren't kept.
      if (!cached)
        session =
          when.arriveBy || when.at
            ? null
            : { origin, to: toId, fromText: from.value, toText: to.value, here, plan, at: Date.now() };
      if (typeof origin === "string" && typeof toId === "string") {
        remember(origin, toId);
        history.replaceState(null, "", `#plan?${new URLSearchParams({ from: origin, to: toId }).toString()}`);
      } else {
        // Locations and addresses (maybe someone's home) stay out of the URL and its history.
        remember(null);
        history.replaceState(null, "", "#plan");
      }
      clear(results);
      const fromPlace = keep(origin, plan.from_name);
      const toPlace = keep(toId, plan.to_name);
      for (const place of [fromPlace, toPlace]) if (place) addRecent(place);
      const best = plan.options[0];
      if (toPlace && best) {
        const lines = best.steps.flatMap((step) =>
          step.kind === "ride" && step.route && !isElsewhere(step.route) ? [step.route] : [],
        );
        addTrip({ from: fromPlace, to: toPlace, lines: [...new Set(lines)], minutes: best.total_minutes });
      }
      drawQuick();
      drawTrips();
      lastTrip = [origin, toId];
      const short = (name: string) => name.replace(/ \(.*\)$/, "");
      summaryText.replaceChildren(
        h("strong", {}, short(plan.from_name)),
        h("span", { class: "summary-to" }, short(plan.to_name)),
      );
      summaryTime.textContent = clockTime(cached ? plan.generated_at : Math.floor(Date.now() / 1000));
      const wasOpen = !form.hidden;
      compact(true);
      if (wasOpen) window.scrollTo({ top: 0, behavior: "smooth" });
      // The trip first; saving the place comes after it.
      const showOnMap = (o: PlanOption) => {
        heroLive.route(o, origin, toId);
        heroLive.card(
          goCard(plan, o, () => startGo(plan, o, toId, (way) => void openRouteMap(way, origin, toId, goHere))),
        );
      };
      // Your choices (step-free first, which kinds of transit) sort and filter what was found.
      const holder = h("div", { class: "plan-holder" });
      const draw = () => {
        const mine = applyPrefs(plan.options);
        holder.replaceChildren(
          planView({ ...plan, options: mine.options }, origin, toId, showOnMap, mine.hidden, () =>
            openPrefsSheet(draw),
          ),
        );
        if (mine.options[0]) showOnMap(mine.options[0]);
      };
      results.append(holder);
      heroLive.status(null);
      draw();
      if (toPlace) results.append(favoriteBar(toPlace, drawQuick));
      if (!cached && !quiet) haptic("success");
    } catch (err) {
      if (signal.aborted || mine !== latest) return;
      if (quiet) return; // keep the trip on screen; the next refresh may work
      heroLive.status(null);
      clear(results);
      results.append(problem(err, () => void search(origin, toId)));
    } finally {
      go.disabled = false;
    }
  };

  /**
   * What a box means: a station from the list, a place picked from the suggestions, or,
   * for text typed without picking, the one station it matches or else the best place.
   */
  const resolve = async (
    input: HTMLInputElement,
    picked: () => NamedPoint | null,
  ): Promise<{ end: TripEnd } | { problem: string }> => {
    const text = input.value.trim();
    if (!text) return { problem: "Enter where you're starting and where you're going." };
    const station = labels.get(text);
    if (station) return { end: station };
    const place = picked();
    if (place) return { end: { lat: place.lat, lon: place.lon, name: place.name } };
    const [only, ...more] = matchStations(stationNames, text);
    const onlyId = only && !more.length ? labels.get(only) : undefined;
    if (only && onlyId) {
      input.value = only;
      return { end: onlyId };
    }
    if (navigator.onLine === false)
      return { problem: "No signal: pick a station from the list, or use your location." };
    const best = (await api.places(text).catch(() => []))[0];
    if (!best) return { problem: "Couldn't find that. Try a station, an address, or a place like “Barclays Center”." };
    input.value = best.name;
    return { end: { lat: best.lat, lon: best.lon, name: best.name } };
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    error.textContent = "";
    void (async () => {
      if (!from.value.trim()) {
        if (!to.value.trim()) {
          error.textContent = "Where are you going?";
          to.focus();
          return;
        }
        if (!(await findMe())) {
          error.textContent = "Type where you're starting, or turn on location.";
          from.focus();
          return;
        }
      }
      const a = here && from.value === MY_LOCATION ? { end: here } : await resolve(from, fromSuggest.place);
      if ("problem" in a) {
        error.textContent = a.problem;
        from.focus();
        return;
      }
      const b = await resolve(to, toSuggest.place);
      if ("problem" in b) {
        error.textContent = b.problem;
        to.focus();
        return;
      }
      const [fromEnd, toEnd] = [a.end, b.end];
      if (fromEnd === toEnd) {
        error.textContent = "Pick two different stations.";
        return;
      }
      from.blur();
      to.blur();
      void search(fromEnd, toEnd);
    })();
  });

  let closeSheet: (() => void) | null = null;
  /** Put a stop in the From or To box, and plan if that completes the trip. */
  const useStop = (stop: LineWay["stop"], side: "from" | "to") => {
    closeSheet?.(); // a stop's sheet may still be open under the line's
    const input = side === "from" ? from : to;
    compact(false);
    input.value = labelOf.get(stop.id) ?? stop.name;
    // A bus stop isn't in the station list: use its spot.
    (side === "from" ? fromSuggest : toSuggest).setPlace(
      labelOf.has(stop.id) ? null : { name: stop.name, detail: "", lat: stop.lat, lon: stop.lon },
    );
    if (side === "from") here = null;
    haptic();
    window.scrollTo({ top: 0, behavior: "smooth" });
    // "Go here" with no start means from where you are, like picking a place on the map.
    if (to.value.trim() && (from.value.trim() || side === "to")) form.requestSubmit();
    else (side === "from" ? to : from).focus();
  };

  // Tap a stop on the route map: lines there, and plan from or to it.
  root.addEventListener("stop-pick", (e) => {
    const stop = (e as CustomEvent<PlanStop>).detail;
    const use = (side: "from" | "to") => {
      close();
      useStop(stop, side);
    };
    const lines = data.stations[stop.id]?.routes ?? [];
    const sheet = h(
      "div",
      { class: "sheet", role: "dialog", "aria-modal": "true", "aria-label": stop.name },
      h(
        "div",
        { class: "sheet-top" },
        h("strong", { class: "sheet-title" }, stop.name),
        walkThere(stop.name, stop.lat, stop.lon, null, () => close()),
      ),
      lines.length
        ? h(
            "div",
            { class: "sheet-lines" },
            lines.filter((r) => !isLirr(r)).map((r) => bullet(r, "md")),
            // One LIRR pill, then the branches by name.
            lines.some(isLirr)
              ? [
                  bullet(lines.find(isLirr) ?? "", "md"),
                  h("span", { class: "muted small" }, lines.filter(isLirr).map(routeName).join(", ")),
                ]
              : null,
          )
        : null,
      stop.id && !stop.id.startsWith("@") ? stationBoard(stop.id) : null,
      h(
        "div",
        { class: "sheet-actions" },
        h("button", { type: "button", class: "btn btn-ghost", onclick: () => use("from") }, "Start here"),
        h("button", { type: "button", class: "btn btn-primary", onclick: () => use("to") }, "Go here"),
      ),
    );
    const backdrop = h("div", { class: "sheet-backdrop", onclick: () => close() }, sheet);
    sheet.addEventListener("click", (ev) => ev.stopPropagation());
    const onKey = (ev: KeyboardEvent) => ev.key === "Escape" && close();
    const close = () => {
      closeSheet = null;
      backdrop.remove();
      document.removeEventListener("keydown", onKey);
    };
    closeSheet = close;
    document.addEventListener("keydown", onKey);
    document.body.append(backdrop);
    sheet.querySelector<HTMLButtonElement>(".btn-primary")?.focus();
    haptic();
  });

  drawQuick();
  if (onPlanWith(useStop, signal)) return; // sent here by "Go here" on another screen
  // Coming back to the tab: the trip you were looking at, unless a link asks for another.
  const linked = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const kept = session;
  const linkedOther = linked.get("from") && !(linked.get("from") === kept?.origin && linked.get("to") === kept?.to);
  if (kept && !linkedOther) {
    from.value = kept.fromText;
    to.value = kept.toText;
    here = kept.here;
    await search(kept.origin, kept.to, kept.plan);
    if (Date.now() - kept.at > SESSION_FRESH_MS) void search(kept.origin, kept.to, undefined, true);
    return;
  }
  const start = initialTrip();
  if (start && labelOf.has(start.from) && labelOf.has(start.to)) {
    from.value = labelOf.get(start.from) ?? "";
    to.value = labelOf.get(start.to) ?? "";
    void search(start.from, start.to);
  }
}

const MOVED_M = 200; // about two blocks

/**
 * "Trains near me": departure boards for the stations within a short walk. Opens by itself
 * when location is already allowed; otherwise it waits for a tap, so the app never asks
 * for location just for being opened. Tapping a station opens its stop sheet.
 */
function nearMe(explore: () => void): HTMLElement {
  const box = h("section", { class: "card near-me" });
  const exploreBtn = () => h("button", { type: "button", class: "chip", onclick: explore }, icon("map", 16), "Explore");
  const head = () => h("div", { class: "near-head" }, h("h2", {}, "Trains & buses near you"), exploreBtn());
  // On the move, the list moves with you: a new one each time you're a couple of blocks on.
  let stopFollowing: (() => void) | null = null;
  const follow = (from: { lat: number; lon: number }, show: (at: { lat: number; lon: number }) => void) => {
    let shown = from;
    stopFollowing?.();
    stopFollowing = watchLocation((p) => {
      if (!box.isConnected) return stopFollowing?.();
      if ((p.accuracy ?? 0) > MOVED_M || distanceM(p.lat, p.lon, shown.lat, shown.lon) < MOVED_M) return;
      shown = p;
      show(p);
    });
  };
  const open = () => {
    box.replaceChildren(head(), h("p", { class: "muted small" }, "Finding you…"));
    locate()
      .then((found) => {
        const pick = (s: LineWay["stop"]) =>
          box.dispatchEvent(
            new CustomEvent("stop-pick", {
              bubbles: true,
              detail: { id: s.id, name: s.name, lat: s.lat, lon: s.lon, offset_s: 0 },
            }),
          );
        const show = (here: { lat: number; lon: number }) =>
          box.replaceChildren(
            head(),
            nearList({
              load: (signal) => api.departures(here, signal),
              pick,
              empty: "No stations or bus stops around here. Plan a trip above.",
            }),
          );
        show(found);
        follow(found, show);
      })
      .catch((err: Error) => {
        box.replaceChildren(head(), h("p", { class: "muted small" }, err.message), button());
      });
  };
  const button = () =>
    h("button", { type: "button", class: "btn btn-ghost", onclick: open }, icon("pin", 16), "Show what's near me");
  box.append(
    head(),
    h("p", { class: "muted small near-hint" }, "Live times at the stations and bus stops around you."),
    button(),
  );
  void locationAllowed().then((ok) => ok && open());
  return box;
}

/** "Save Barclays Center as Home / Work" under a search, or which one it is already. */
function favoriteBar(place: SavedPlace, changed: () => void): HTMLElement {
  const bar = h("div", { class: "fav-bar" });
  const draw = () => {
    const { home, work } = savedPlaces();
    const is = (p?: SavedPlace) => p?.name === place.name;
    const button = (kind: "home" | "work", glyph: HTMLElement, text: string, saved: boolean) =>
      h(
        "button",
        {
          type: "button",
          class: `chip${saved ? " chip-on" : ""}`,
          "aria-pressed": String(saved),
          onclick: () => {
            setFavorite(kind, saved ? undefined : place);
            haptic("success");
            draw();
            changed();
          },
        },
        glyph,
        saved ? `${text} ✓` : text,
      );
    bar.replaceChildren(
      h("span", { class: "muted small" }, "Save as"),
      button("home", icon("home", 16), "Home", is(home)),
      button("work", icon("work", 16), "Work", is(work)),
    );
  };
  draw();
  return bar;
}

/**
 * The chosen trip, floating on the map: when to leave, when you get there, the lines as a
 * colored strip, and one big GO that starts the step-by-step guide.
 */
function goCard(plan: PlanResponse, option: PlanOption, go: () => void): HTMLElement | null {
  if (!option.steps.some((s) => s.kind === "ride")) return null;
  const leave = option.arrive_at - option.total_minutes * 60;
  // "Go in 12 min", counting down while it's on screen; a time when it's a while off.
  const head = h("strong", {});
  const tick = () => {
    const mins = Math.round((leave - Date.now() / 1000) / 60);
    head.textContent =
      mins <= 1 ? "Go now" : mins < 60 ? `Go in ${minutesLabel(mins)}` : `Leave at ${clockTime(leave)}`;
    return head.isConnected || mins > 1e9;
  };
  tick();
  const timer = window.setInterval(() => {
    if (!tick()) clearInterval(timer);
  }, 20_000);
  return h(
    "div",
    { class: "hero-go" },
    h(
      "div",
      { class: "hero-go-text" },
      head,
      h(
        "span",
        {},
        [`Arrive ${clockTime(option.arrive_at)}`, minutesLabel(option.total_minutes), fareLabel(tripFare(option))]
          .filter(Boolean)
          .join(" · "),
      ),
      tripBar(option),
    ),
    remindButton(leave, plan.to_name),
    h(
      "button",
      {
        type: "button",
        class: "hero-go-btn",
        "aria-label": `Start the trip to ${plan.to_name}`,
        onclick: () => {
          haptic("success");
          go();
        },
      },
      "Start",
    ),
  );
}

/** Cards in the shape of the results, shimmering, while the planner works. */
function routeSkeleton(): HTMLElement {
  const card = () =>
    h(
      "div",
      { class: "route skeleton-route", "aria-hidden": "true" },
      h("span", { class: "sk sk-line sk-short" }),
      h("span", { class: "sk sk-bar" }),
      h("span", { class: "sk sk-line" }),
    );
  return h(
    "div",
    { class: "routes-loading", role: "status", "aria-label": "Finding the fastest route…" },
    card(),
    card(),
    card(),
  );
}

function planView(
  plan: PlanResponse,
  origin: TripEnd,
  destination: TripEnd,
  onShow: (option: PlanOption) => void = () => undefined,
  hidden = 0,
  customize?: () => void,
): HTMLElement {
  const box = h("div", { class: "plan" });
  const list = h("div", { class: "routes", role: "group", "aria-label": "Route options" });
  const tags = optionTags(plan.options);
  const now = Date.now() / 1000;
  const fastest = Math.min(...plan.options.map((o) => o.total_minutes));
  // Every option sits on one clock, so you see at a glance which leaves first and which
  // gets there first, not just which is shortest.
  const starts = plan.options.map((o) => o.arrive_at - o.total_minutes * 60);
  const span = { from: Math.min(...starts), to: Math.max(...plan.options.map((o) => o.arrive_at)) };

  // Each option is a card: the summary always shows, the steps open under it.
  const cards = plan.options.map((option, i) => {
    const rides = option.steps.filter((s) => s.kind === "ride");
    const leave = option.arrive_at - option.total_minutes * 60;
    const head = h(
      "button",
      {
        type: "button",
        class: "route-head",
        "aria-expanded": "false",
        "aria-label": `Option ${i + 1}: ${option.total_minutes} minutes, ${rides.map((r) => `${routeLabel(r.route ?? "")} ${vehicleOf(r.route ?? "")}`).join(" then ")}`,
      },
      h(
        "span",
        { class: "route-top" },
        h(
          "span",
          { class: "route-when" },
          tags[i] ? h("span", { class: `option-tag${i ? "" : " tag-best"}` }, tags[i]) : null,
          boardingLine(plan, option, now),
        ),
        h(
          "span",
          { class: "route-time" },
          h("strong", {}, String(option.total_minutes)),
          h("small", {}, "min"),
          option.total_minutes > fastest
            ? h("span", { class: "route-extra" }, `+${option.total_minutes - fastest}`)
            : null,
        ),
      ),
      plan.options.length > 1 ? onClock(tripBar(option), leave, option.arrive_at, span) : tripBar(option),
      h(
        "span",
        { class: "route-meta" },
        h("strong", {}, `${clockTime(leave)} → ${clockTime(option.arrive_at)}`),
        h("span", {}, optionMeta(option)),
      ),
    );
    const body = h("div", { class: "route-body", hidden: true });
    const card = h(
      "article",
      { class: "route", "aria-label": `Route taking ${option.total_minutes} minutes` },
      head,
      body,
    );
    const colors = rides.map((r) => routeColor(r.route ?? ""));
    card.style.setProperty("--from", colors[0] ?? "#4d9bff");
    card.style.setProperty("--to", colors[colors.length - 1] ?? "#4d9bff");
    head.addEventListener("click", () => {
      haptic();
      show(card.classList.contains("is-open") ? -1 : i);
    });
    return { card, head, body, option };
  });

  const show = (index: number) => {
    for (const [i, { card, head, body, option }] of cards.entries()) {
      const open = i === index;
      card.classList.toggle("is-open", open);
      head.setAttribute("aria-expanded", String(open));
      if (open && !body.firstChild) body.append(...tripCard(plan, option, origin, destination));
      if (open) onShow(option);
      body.hidden = !open;
      if (open && index >= 0 && cards.length > 1) card.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  if (plan.offline) {
    box.append(
      h(
        "div",
        { class: "banner offline-note", role: "note" },
        h("strong", {}, icon("signal", 16), " No signal. "),
        "Planned on your phone from the schedule; live times come back when you're online.",
      ),
    );
  }
  const credit = plan.options.some((o) => o.steps.some((x) => isElsewhere(x.route ?? ""))) ? dataCredit() : null;
  if (plan.alerts_ok === false)
    box.append(
      h(
        "div",
        { class: "banner offline-note", role: "note" },
        h("strong", {}, "The MTA's alerts aren't loading. "),
        "Closed or delayed lines may be missing from these trips.",
      ),
    );
  if (plan.arrive_by) {
    const first = plan.options[0];
    const leave = first ? first.arrive_at - first.total_minutes * 60 : plan.generated_at;
    box.append(
      plan.late
        ? h(
            "div",
            { class: "banner sev-delays", role: "note" },
            `No trip gets there by ${clockTime(plan.arrive_by)}. The earliest arrives at ${clockTime(first?.arrive_at ?? 0)}.`,
          )
        : h(
            "div",
            { class: "banner sev-good", role: "note", "data-testid": "leave-by" },
            h("strong", {}, `Leave by ${clockTime(leave)}`),
            ` to get there by ${clockTime(plan.arrive_by)}.`,
          ),
    );
  }
  list.append(...cards.map((c) => c.card));
  // Several ways to go: see them all first, then open one for its steps.
  const tune = customize
    ? h(
        "button",
        {
          type: "button",
          class: `chip routes-tune${customized() ? " chip-on" : ""}`,
          onclick: () => {
            haptic();
            customize();
          },
        },
        icon("tune", 16),
        "Customize",
      )
    : null;
  if (cards.length > 1 || tune)
    box.append(
      h(
        "div",
        { class: "routes-intro" },
        h(
          "p",
          {},
          h("strong", {}, cards.length > 1 ? `${cards.length} ways to go` : "1 way to go"),
          h(
            "span",
            { class: "muted" },
            hidden ? ` · ${hidden} left out by your choices` : cards.length > 1 ? " · tap for steps" : "",
          ),
        ),
        tune,
      ),
    );
  if (cards.length > 2) box.append(sortBar(cards, list));
  if (cards.length > 1) box.append(clockAxis(span));
  box.append(list);
  if (credit) box.append(credit);
  if (cards.length === 1) show(0);
  // Count down to each first train while the options are on screen, like the step list.
  let shown = false;
  const timer = setInterval(() => {
    if (box.isConnected) shown = true;
    else if (shown) return clearInterval(timer);
    const at = Date.now() / 1000;
    for (const el of list.querySelectorAll<HTMLElement>(".route-soon"))
      el.textContent = boardingText(Number(el.dataset.at), at);
  }, 15_000);
  return box;
}

type SortKey = "fastest" | "changes" | "walking";
const SORTS: [SortKey, string, (o: PlanOption) => number][] = [
  ["fastest", "Fastest", (o) => o.total_minutes],
  ["changes", "Fewest changes", (o) => o.transfers],
  ["walking", "Least walking", (o) => walkMinutes(o)],
];

/** Re-order the options by what matters to you right now; ties go to the faster trip. */
export function sortOptions<T extends { option: PlanOption }>(cards: T[], key: SortKey): T[] {
  const score = SORTS.find(([k]) => k === key)?.[2] ?? ((o: PlanOption) => o.total_minutes);
  return [...cards].sort(
    (a, b) => score(a.option) - score(b.option) || a.option.total_minutes - b.option.total_minutes,
  );
}

function sortBar(cards: { card: HTMLElement; option: PlanOption }[], list: HTMLElement): HTMLElement {
  const bar = h("div", { class: "route-sort", role: "group", "aria-label": "Sort the ways to go" });
  const pick = (key: SortKey) => {
    haptic();
    for (const b of bar.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.key === key));
    // Slide the cards to their new places (FLIP): measure, move, then animate from the old spot.
    const before = new Map(cards.map((c) => [c.card, c.card.getBoundingClientRect().top]));
    list.classList.add("is-sorted");
    list.append(...sortOptions(cards, key).map((c) => c.card));
    for (const { card } of cards) {
      const dy = (before.get(card) ?? 0) - card.getBoundingClientRect().top;
      if (!dy || matchMedia("(prefers-reduced-motion: reduce)").matches) continue;
      card.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], {
        duration: 380,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      });
    }
  };
  bar.append(
    ...SORTS.map(([key, label]) =>
      h(
        "button",
        {
          type: "button",
          class: "chip",
          "data-key": key,
          "aria-pressed": String(key === "fastest"),
          onclick: () => pick(key),
        },
        label,
      ),
    ),
  );
  return bar;
}

function boardingText(at: number, now: number): string {
  const soon = at - now < 3600 ? untilLabel(at, now) : "";
  if (soon) return soon === "now" ? "leaving now" : soon;
  return at < now ? "just left" : dayAndTime(at, now);
}

/** When the first train or bus comes: "(L) in 7 min", or "(L) 5:10 PM" when it's a while off. */
function boardingLine(plan: PlanResponse, option: PlanOption, now: number): HTMLElement {
  let at = plan.generated_at; // the same clock the step list runs on
  for (const step of option.steps) {
    if (step.kind === "ride") {
      at = step.departs_at ?? at + step.wait_minutes * 60;
      const when = h("span", { class: "route-soon", "data-at": String(at) }, boardingText(at, now));
      return h("span", { class: "route-leave" }, bullet(step.route ?? "", "sm"), when);
    }
    at += step.minutes * 60;
  }
  return h("span", { class: "route-leave" }, icon("walk", 16), "Walk there");
}

const walkMinutes = (o: PlanOption) => o.steps.reduce((n, s) => n + (s.kind === "walk" ? s.minutes : 0), 0);

/** What each option is best at: the first is the fastest; others earn a tag only by beating it. */
export function optionTags(options: PlanOption[]): string[] {
  const [first] = options;
  if (!first) return [];
  const fewest = Math.min(...options.map((o) => o.transfers));
  const least = Math.min(...options.map(walkMinutes));
  let gotTransfers = false;
  let gotWalk = false;
  return options.map((o, i) => {
    if (i === 0) return "Fastest";
    if (!gotTransfers && o.transfers === fewest && o.transfers < first.transfers) {
      gotTransfers = true;
      return o.transfers ? "Fewer transfers" : "No transfers";
    }
    if (!gotWalk && walkMinutes(o) === least && least < walkMinutes(first)) {
      gotWalk = true;
      return "Less walking";
    }
    return "";
  });
}

/** Elevators out where this trip gets on or off a train, each with the MTA's way around it. */
function elevatorNote(option: PlanOption): HTMLElement | null {
  const seen = new Set<string>();
  const outages = option.steps
    .flatMap((s) => s.elevators ?? [])
    .filter((o) => !seen.has(o.station_name + o.serving) && seen.add(o.station_name + o.serving));
  if (!outages.length) return null;
  // One line for everyone; opened out from the start if you asked for step-free trips.
  return h(
    "details",
    { class: "banner sev-planned elevators", open: loadPrefs().stepFree || undefined },
    h(
      "summary",
      { class: "elevators-head" },
      icon("access", 16),
      ` ${outages.length === 1 ? "An elevator is" : `${outages.length} elevators are`} out on this trip`,
    ),
    ...outages.map((o) =>
      h(
        "details",
        {},
        h(
          "summary",
          {},
          `${o.station_name}: ${o.serving}`,
          o.until ? h("span", { class: "muted small" }, ` · back about ${dayAndTime(o.until)}`) : null,
        ),
        h(
          "p",
          { class: "small" },
          o.alternative && !/not available/i.test(o.alternative)
            ? o.alternative
            : "The MTA lists no step-free way around this one. A nearby accessible station may be the better start or end.",
        ),
      ),
    ),
  );
}

/** "5:00 PM" today, "Tue 5:00 PM" another day. */
export function dayAndTime(at: number, now = Date.now() / 1000): string {
  const day = (t: number) => new Date(t * 1000).toDateString();
  if (day(at) === day(now)) return clockTime(at);
  return `${new Date(at * 1000).toLocaleDateString("en-US", { weekday: "short" })} ${clockTime(at)}`;
}

function optionMeta(o: PlanOption): string {
  const transfers = o.transfers ? `${o.transfers} transfer${o.transfers > 1 ? "s" : ""}` : "direct";
  const walk = walkMinutes(o);
  const fare = fareLabel(tripFare(o));
  return [transfers, walk ? `${walk} min walk` : "", fare].filter(Boolean).join(" · ");
}

function tripCard(plan: PlanResponse, option: PlanOption, origin: TripEnd, destination: TripEnd): HTMLElement[] {
  const rides = option.steps.filter((s) => s.kind === "ride");

  const warnings =
    option.worst_severity >= 2
      ? h(
          "div",
          { class: `banner sev-${SEVERITY[option.worst_severity] ?? "delays"}`, role: "note" },
          option.worst_severity >= 3 ? "Part of this route is suspended: " : "Delays on ",
          ...rides.filter((s) => s.alerts.some((a) => a.severity >= 2)).map((s) => bullet(s.route ?? "", "sm")),
        )
      : null;

  // When an end of the trip is far from any stop, say so plainly.
  const first = option.steps[0];
  const last = option.steps[option.steps.length - 1];
  const longWalk = [
    typeof origin !== "string" && first?.kind === "walk" ? first : null,
    typeof destination !== "string" && last?.kind === "walk" && last !== first ? last : null,
  ].find((s) => s && s.minutes >= LONG_WALK_MIN);
  const farNote = longWalk
    ? h(
        "div",
        { class: "banner sev-planned", role: "note" },
        `${longWalk.to_id ? longWalk.from_name : longWalk.to_name} is a long way from the closest stop: about ` +
          `${minutesLabel(longWalk.minutes)} on foot. A ride for that part may be faster.`,
      )
    : null;

  const card = h(
    "div",
    { class: "trip" },
    option.steps.some((s) => s.kind === "ride")
      ? h(
          "div",
          { class: "trip-go" },
          h(
            "button",
            {
              type: "button",
              class: "btn btn-primary",
              onclick: () =>
                startGo(plan, option, destination, (way) => void openRouteMap(way, origin, destination, goHere)),
            },
            icon("play", 16),
            "Start trip",
          ),
          h(
            "button",
            {
              type: "button",
              class: "btn btn-ghost",
              "aria-label": "Show on map",
              onclick: () => void openRouteMap(option, origin, destination, goHere),
            },
            icon("map", 18),
            "Map",
          ),
        )
      : null,
    farNote,
    warnings,
    elevatorNote(option),
    tripMap(plan, option, origin, destination),
  );

  const legs = rides
    .filter((r) => r.route && r.stops.length >= 2 && (r.mode ?? "subway") === "subway") // alerts cover the subway
    .map((r) => ({
      route: r.route ?? "",
      origin: r.stops[0]?.id ?? "",
      destination: r.stops[r.stops.length - 1]?.id ?? "",
    }));
  if (!legs.length) return [card]; // a walk-only trip has nothing to watch or share
  card.append(
    h(
      "div",
      { class: "card-actions trip-actions" },
      h(
        "button",
        {
          class: "btn btn-primary",
          type: "button",
          onclick: () =>
            openEditor(
              null,
              () => {
                toast("Saved. We'll watch this route for you.");
                location.hash = "#commutes";
              },
              { name: `To ${plan.to_name}`.slice(0, 60), legs },
            ),
        },
        "Get alerts for this trip",
      ),
      typeof origin !== "string" || typeof destination !== "string"
        ? null // only station-to-station trips are shareable links (see search())
        : h(
            "button",
            {
              class: "btn btn-ghost",
              type: "button",
              onclick: () => {
                const url = location.href;
                if (navigator.share) void navigator.share({ title: "Subway trip", url }).catch(() => undefined);
                else void navigator.clipboard?.writeText(url).then(() => toast("Link copied"));
              },
            },
            "Share",
          ),
    ),
  );
  return [card];
}

/** A bar for the trip, one piece per part, sized by how long it takes. */
function tripBar(option: PlanOption): HTMLElement {
  // Three rides or more: drop the small stuff so every line's name still fits.
  const busy = option.steps.filter((s) => s.kind === "ride").length >= 3;
  const bar = h("span", { class: `trip-bar${busy ? " is-busy" : ""}`, "aria-hidden": "true" });
  for (const step of option.steps) {
    if (step.kind === "walk") {
      if (step.minutes)
        bar.append(piece("walk", step.minutes, h("span", { class: "bar-walk-icon" }, icon("walk", 13))));
      continue;
    }
    if (step.wait_minutes) bar.append(piece("wait", step.wait_minutes));
    const ride = piece("ride", step.minutes, bullet(step.route ?? "", "sm"));
    ride.style.setProperty("--line", routeColor(step.route ?? ""));
    bar.append(ride);
  }
  return bar;
}

/** Place a trip's bar on the clock shared by all the options. */
function onClock(bar: HTMLElement, from: number, to: number, span: { from: number; to: number }): HTMLElement {
  const total = Math.max(60, span.to - span.from);
  bar.style.marginLeft = `${((from - span.from) / total) * 100}%`;
  bar.style.width = `${Math.max(12, ((to - from) / total) * 100)}%`;
  return h("span", { class: "trip-track" }, bar);
}

/** Clock marks over the options: every 15, 30 or 60 minutes, whatever fits. */
function clockAxis(span: { from: number; to: number }): HTMLElement {
  const total = Math.max(60, span.to - span.from);
  const step = [15, 30, 60, 120].find((m) => total / (m * 60) <= 5) ?? 180;
  const axis = h("div", { class: "clock-axis", "aria-hidden": "true" });
  for (let t = Math.ceil(span.from / (step * 60)) * step * 60; t <= span.to; t += step * 60) {
    const mark = h("span", {}, clockTime(t).replace(/:00(?= )/, ""));
    mark.style.left = `${((t - span.from) / total) * 100}%`;
    axis.append(mark);
  }
  return axis;
}

function piece(kind: string, minutes: number, ...children: HTMLElement[]): HTMLElement {
  const el = h("span", { class: `bar-${kind}` }, ...children);
  el.style.flexGrow = String(Math.max(1, minutes));
  return el;
}

/** When each stop is reached, assuming you leave now. Falls back to even spacing when
 * the response has no per-stop times. */
function stopTimes(step: PlanStep, departs: number): number[] {
  const n = step.stops.length;
  const hasOffsets = step.stops.some((s) => typeof s.offset_s === "number" && s.offset_s > 0);
  return step.stops.map((s, i) =>
    hasOffsets ? departs + s.offset_s : departs + Math.round((step.minutes * 60 * i) / Math.max(1, n - 1)),
  );
}

/** "in 4 min", "now", or "" once it's in the past. */
export function untilLabel(at: number, now: number): string {
  if (at - now < -30) return "";
  const mins = Math.round((at - now) / 60);
  if (mins >= 60) return `in ${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ""}`;
  return mins <= 0 ? "now" : `in ${minutesLabel(mins)}`;
}

/** The route as a strip map: clock times on the left, one colored line per train, and the
 * stations as dots on it. Boarding and arrival stations get black NYC-style signs. Every
 * stop counts down ("in 4 min") while the trip is on screen. */
function tripMap(plan: PlanResponse, option: PlanOption, origin: TripEnd, destination: TripEnd): HTMLElement {
  const map = h("ol", { class: "trip-map" });
  const rides = option.steps.filter((s) => s.kind === "ride");
  const endsOnFoot = option.steps[option.steps.length - 1]?.kind === "walk";
  let t = plan.generated_at; // running clock, unix seconds
  let lastStop: PlanStop | null = null;
  const spot = (end: TripEnd, name: string): PlanStop | null =>
    typeof end === "string" ? null : { id: "", name, lat: end.lat, lon: end.lon, offset_s: 0 };
  const startSpot = spot(origin, plan.from_name);
  const endSpot = spot(destination, plan.to_name);
  const here = gps(origin);

  if (startSpot && !here) {
    // Starting from a typed place: show it like a station sign at the top.
    map.append(
      row(
        "tm-stop tm-origin tm-place",
        plan.generated_at,
        sign(plan.from_name, true),
        h("span", { class: "tm-instruction" }, "Start here"),
      ),
    );
  }

  option.steps.forEach((step, index) => {
    if (step.kind === "walk") {
      t += step.minutes * 60;
      const next = option.steps.slice(index + 1).find((s) => s.kind === "ride") ?? null;
      const first = index === 0 && startSpot !== null; // from your location or a place to a station
      const last = step.to_id === null && endSpot !== null; // from the last station to a place
      const guided = first && here !== null;
      // To or from a bus stop is a walk on the street too, not a passage inside a station.
      const prevBus =
        option.steps
          .slice(0, index)
          .reverse()
          .find((s) => s.kind === "ride")?.mode === "bus";
      const elsewhere = option.steps.some((s) => isElsewhere(s.route ?? "")); // no promises about their passages
      const kind = first || last || prevBus || next?.mode === "bus" || elsewhere ? "street" : "transfer";
      const from = first ? startSpot : lastStop;
      const target = last ? endSpot : (next?.stops[0] ?? null);
      map.append(
        row(
          guided ? "tm-walk tm-walk-here" : "tm-walk",
          null,
          walkBox(step, kind, from, target, next, guided ? here : null, plan),
        ),
      );
      return;
    }

    const route = step.route ?? "";
    const stops = step.stops;
    const isFirst = rides[0] === step;
    const isLast = rides[rides.length - 1] === step;
    const isEnd = isLast && !endsOnFoot; // the train takes you all the way
    const departs = step.departs_at ?? t + step.wait_minutes * 60;
    const walk = isFirst ? Math.round((t - plan.generated_at) / 60) : 0; // from where you set off
    const times = stopTimes(step, departs);
    if (isEnd) times[times.length - 1] = option.arrive_at;
    const arrives = times[times.length - 1] ?? departs;
    t = arrives;
    lastStop = stops[stops.length - 1] ?? null;

    const rows: HTMLElement[] = [];
    rows.push(
      row(
        `tm-stop tm-board${isFirst ? " tm-origin" : ""}`,
        departs,
        stopButton(stops[0], sign(stops[0]?.name ?? "", isFirst)),
        h(
          "span",
          { class: "tm-instruction" },
          "Take the ",
          bullet(route, "sm"),
          step.mode === "lirr" && step.route_name ? ` ${step.route_name}` : "",
          // LIRR trains on one branch end at different terminals: name where to get off.
          step.mode === "lirr"
            ? ` to ${stops[stops.length - 1]?.name ?? "your stop"}`
            : step.toward
              ? ` toward ${step.toward}`
              : "",
        ),
        step.mode === "bus"
          ? busWait(step, plan, departs, walk)
          : step.mode === "lirr"
            ? h(
                "span",
                {},
                step.next_trains.length
                  ? upcoming(step, plan, departs, "trains", step.live, walk)
                  : h("span", { class: "muted small" }, "Timetable train"),
                h("span", { class: "muted small tm-fare" }, "LIRR fares are separate from the subway"),
              )
            : (step.live || step.mode === "other") && step.next_trains.length
              ? upcoming(step, plan, departs, "trains", step.live, walk)
              : h(
                  "span",
                  { class: "muted small" },
                  step.wait_minutes ? `About ${step.wait_minutes} min wait (schedule)` : "Trains come often",
                ),
        carTip(option, index),
      ),
    );

    const hops = stops.length - 1;
    rows.push(
      row(
        "tm-ride",
        null,
        h(
          "button",
          {
            type: "button",
            class: "tm-chip tm-ride-chip",
            "aria-expanded": "false",
            onclick: (e: Event) => {
              const btn = e.currentTarget as HTMLElement;
              const open = btn.getAttribute("aria-expanded") !== "true";
              btn.setAttribute("aria-expanded", String(open));
              for (const r of midRows) r.hidden = !open;
            },
          },
          `${hops} stop${hops > 1 ? "s" : ""} · ${minutesLabel(step.minutes)}`,
          hops > 1 ? h("span", { class: "tm-caret", "aria-hidden": "true" }) : null,
        ),
        step.alerts.length ? h("div", { class: "alert-list" }, step.alerts.map(alertCard)) : null,
      ),
    );
    rows[rows.length - 1]?.querySelector(".tm-rail")?.append(h("span", { class: "tm-train" }));

    const middle = stops.slice(1, -1);
    const midRows = middle.map((s, i) =>
      row("tm-mid", times[i + 1] ?? null, stopButton(s, h("span", { class: "tm-mid-name" }, s.name))),
    );
    for (const r of midRows) r.hidden = true; // the chip above opens them
    rows.push(...midRows);

    rows.push(
      row(
        `tm-stop tm-alight${isEnd ? " tm-destination" : ""}`,
        arrives,
        stopButton(stops[stops.length - 1], sign(stops[stops.length - 1]?.name ?? "", isLast)),
        h(
          "span",
          { class: "tm-instruction" },
          isEnd ? "You've arrived" : "Get off here",
          hops > 1 ? h("span", { class: "muted small" }, ` · stop ${hops} after boarding`) : null,
        ),
      ),
    );

    for (const r of rows) {
      r.style.setProperty("--line", routeColor(route));
      map.append(r);
    }
  });

  if (endsOnFoot && endSpot) {
    map.append(
      row(
        "tm-stop tm-destination tm-place",
        option.arrive_at,
        sign(plan.to_name, true),
        h("span", { class: "tm-instruction" }, "You've arrived"),
      ),
    );
  }

  // Count down to every stop while this trip is on screen; dim the ones already passed.
  let shown = false;
  const tick = (): boolean => {
    if (map.isConnected) shown = true;
    else if (shown) return false; // the trip was closed
    const now = Date.now() / 1000;
    for (const li of map.querySelectorAll<HTMLElement>("li[data-at]")) {
      const at = Number(li.dataset.at);
      li.classList.toggle("tm-passed", at - now < -30);
      const eta = li.querySelector(".tm-eta");
      if (eta) eta.textContent = untilLabel(at, now).replace(/(\d) h (\d+) min/, "$1h $2m"); // a narrow column
    }
    for (const card of map.querySelectorAll<HTMLElement>(".tm-next-card")) {
      const at = Number(card.dataset.next);
      card.classList.toggle("is-gone", at < now - 30);
      const n = card.querySelector("strong");
      if (n) n.textContent = nextLabel(at, now);
    }
    return true;
  };
  tick();
  const timer = setInterval(() => {
    if (!tick()) clearInterval(timer);
  }, 15_000);
  return map;
}

/**
 * A walk, as a chip you tap open for directions. From your location it opens on a live
 * compass guide. Other street walks (from a typed place, or from the last station to
 * where you're going) say how far and which way, with a little map. Walks between trains
 * say which passage and signs to follow.
 */
function walkBox(
  step: PlanStep,
  kind: "street" | "transfer",
  from: PlanStop | null,
  target: PlanStop | null,
  next: PlanStep | null,
  live: Point | null,
  plan: PlanResponse,
): HTMLElement {
  const samePlace = kind === "transfer" && step.from_name === step.to_name;
  const label = samePlace
    ? `Change platforms · ${minutesLabel(step.minutes)}`
    : `Walk to ${step.to_name ?? "the next station"} · ${minutesLabel(step.minutes)}`;
  const box = h(
    "details",
    { class: "tm-walkbox", open: Boolean(live) },
    h(
      "summary",
      { class: "tm-chip tm-walk-chip" },
      icon("walk", 18),
      label,
      h("span", { class: "tm-caret", "aria-hidden": "true" }),
    ),
  );

  // Walk to (or from) the right entrance, not the middle of the station.
  const door = step.entrance;
  if (door && kind === "street") {
    if (step.to_id && target) target = { ...target, lat: door.lat, lon: door.lon };
    else if (!step.to_id && from) from = { ...from, lat: door.lat, lon: door.lon };
  }
  if (live && target?.lat) {
    // The first train leaves after the walk plus the wait; the guide says if you're on pace.
    const catchAt = next?.departs_at ?? plan.generated_at + (step.minutes + (next?.wait_minutes ?? 0)) * 60;
    box.append(
      walkGuide(target, live, {
        catchAt,
        route: next?.route ?? "",
        toward: next?.toward ?? null,
        bus: next?.mode === "bus",
        walkS: step.minutes * 60,
      }),
    );
    return box;
  }

  const steps = h("ol", { class: "walk-steps" });
  const route = next?.route ?? "";
  const where =
    from?.lat && target?.lat
      ? {
          meters: distanceM(from.lat, from.lon, target.lat, target.lon),
          dir: compassPoint(bearing(from.lat, from.lon, target.lat, target.lon)),
        }
      : null;
  const doorLine = door && kind === "street" ? h("li", { class: "entrance" }, entranceText(door, !step.to_id)) : null;
  if (doorLine && !step.to_id) steps.append(doorLine); // leaving: which exit comes first
  if (samePlace) {
    steps.append(h("li", {}, `Stay inside ${step.to_name ?? "the station"}: it's one station complex.`));
  } else if (kind === "street" && where) {
    steps.append(
      h(
        "li",
        {},
        `${step.to_id ? "From" : "Leave"} ${step.from_name ?? "the station"}${step.to_id ? "," : " and"} head ${where.dir}: ` +
          `${step.to_name ?? "it"} is about ${distanceLabel(where.meters)} away as the crow flies.`,
      ),
    );
  } else if (where) {
    steps.append(
      h(
        "li",
        {},
        `Free transfer inside the station: ${step.to_name ?? "the next platform"} is about ${distanceLabel(where.meters)} ${where.dir} ` +
          `of ${step.from_name ?? "here"} through the passageway.`,
      ),
    );
  }
  if (doorLine && step.to_id) steps.append(doorLine); // arriving: head that way, then which door
  if (!samePlace && from?.lat && target?.lat) {
    // A little map of the two ends, so you can see which way to go.
    box.append(walkMap({ ...target, name: step.to_name ?? target.name }, from, [], false).svg);
  }
  if (next?.mode === "bus") {
    steps.append(
      h(
        "li",
        {},
        `The stop is ${next.stops[0]?.name ?? "on the corner"}: look for the `,
        bullet(route, "sm"),
        " sign.",
      ),
    );
    if (next.toward) steps.append(h("li", {}, `Take the bus toward ${next.toward}.`));
  } else if (route)
    steps.append(h("li", {}, "Follow the signs for the ", bullet(route, "sm"), ` ${vehicleOf(route)}.`));
  if (next?.mode === "lirr") {
    const stop = next.stops[next.stops.length - 1]?.name;
    steps.append(h("li", {}, `Check the departure board for a train that stops at ${stop ?? "your stop"}.`));
  } else if (next?.toward && next.mode !== "bus")
    steps.append(h("li", {}, `Go to the platform for trains toward ${next.toward}.`));
  steps.append(
    h(
      "li",
      { class: "muted" },
      kind === "street"
        ? `About ${minutesLabel(step.minutes)} on foot at an easy pace.`
        : `Allow about ${minutesLabel(step.minutes)} (the MTA's minimum time for this transfer).`,
    ),
  );
  box.append(steps);
  return box;
}

function row(kind: string, time: number | null, ...body: (HTMLElement | null)[]): HTMLElement {
  return h(
    "li",
    { class: kind, "data-at": time === null ? undefined : String(time) },
    h(
      "span",
      { class: "tm-time" },
      time === null ? "" : clockTime(time).replace(/ [AP]M$/, ""),
      time === null ? null : h("small", { class: "tm-eta" }),
    ),
    h("span", { class: "tm-rail", "aria-hidden": "true" }, h("span", { class: "tm-dot" })),
    h("div", { class: "tm-body" }, ...body),
  );
}

/** Station names at the ends of the trip look like the black signs in NYC stations. */
/** A stop on the map you can tap: the plan screen opens a sheet for it (see "stop-pick"). */
function stopButton(stop: PlanStop | undefined, label: HTMLElement): HTMLElement {
  if (!stop?.id) return label;
  return h(
    "button",
    {
      type: "button",
      class: "stop-btn",
      "aria-label": `${stop.name}: plan from or to here`,
      onclick: (e: Event) =>
        e.currentTarget?.dispatchEvent(new CustomEvent("stop-pick", { bubbles: true, detail: stop })),
    },
    label,
  );
}

function sign(name: string, big: boolean): HTMLElement {
  return h("strong", { class: big ? "tm-sign" : "tm-name" }, name);
}

/**
 * The next few live departures as little cards: the one this trip takes is lit,
 * ones already gone are crossed out. The timeline's ticker keeps the minutes current.
 */
function upcoming(
  step: PlanStep,
  plan: PlanResponse,
  departs: number,
  noun: string,
  live = true,
  walk = 0,
): HTMLElement {
  const now = Date.now() / 1000;
  const choices = departureChoices(step, plan.generated_at, departs, now).slice(0, 4);
  return h(
    "span",
    { class: "tm-next", role: "group", "aria-label": `Next ${noun}, ${live ? "live" : "timetable"}` },
    live
      ? h("span", { class: "tm-next-live" }, liveIcon(), "Live")
      : h("span", { class: "tm-next-live is-timetable" }, "Times"),
    ...choices.map((c) =>
      h(
        "button",
        {
          type: "button",
          class: `tm-next-card${c.picked ? " is-yours" : ""}${c.missed ? " is-gone" : ""}`,
          "data-next": String(c.at),
          disabled: c.missed,
          "aria-label": `${clockTime(c.at)}${c.picked ? ", the one this trip takes" : ""}: details`,
          onclick: () => stepSheet(step, choices, c.at, live, walk),
        },
        h("strong", {}, nextLabel(c.at, now)),
        h(
          "small",
          {},
          c.picked ? "yours" : c.at - now >= 3600 ? untilLabel(c.at, now).replace(/^in | min$/g, "") : clockTime(c.at),
        ),
      ),
    ),
  );
}

/** The line sheet for a ride in a trip, on the departure that was tapped. */
function stepSheet(step: PlanStep, choices: { at: number }[], at: number, live: boolean, walk: number): void {
  const stop = step.stops[0];
  const route = step.route ?? "";
  if (!stop) return;
  const fetchedAt = Date.now();
  const line: NearLine = {
    key: route,
    route,
    bus: step.mode === "bus",
    agency: step.agency ?? null,
    color: step.color ?? routeColor(route),
    textColor: "#ffffff",
    ways: [
      {
        toward: step.toward ?? step.stops[step.stops.length - 1]?.name ?? "",
        stop,
        walk,
        minutes: choices.map((c) => (c.at - fetchedAt / 1000) / 60),
        live,
        every: null,
      },
    ],
  };
  openLineSheet({ get: () => ({ line, fetchedAt }), at });
}

function nextLabel(at: number, now: number): string {
  const mins = Math.round((at - now) / 60);
  if (mins >= 60) return clockTime(at).replace(/ [AP]M$/, "");
  return at < now - 30 ? "gone" : mins <= 0 ? "now" : `${mins}m`;
}

/** When the bus comes: live from Bus Time, NICE's timetable, or how often it runs. */
function busWait(step: PlanStep, plan: PlanResponse, departs: number, walk: number): HTMLElement {
  const nice = step.agency === "NICE";
  if (step.live && step.next_trains.length) return upcoming(step, plan, departs, "buses", true, walk);
  if ((nice || isElsewhere(step.route ?? "")) && step.next_trains.length)
    return upcoming(step, plan, departs, "buses", false, walk);
  return h(
    "span",
    { class: "muted small" },
    step.wait_minutes ? `About ${step.wait_minutes} min wait (schedule)` : "Buses come often",
  );
}

/**
 * A glance at the whole subway before you plan: which lines have delays or are suspended
 * right now, each tappable to its alerts on the Status page. Quiet when all is well.
 */
export function serviceSummary(lines: LineStatus[]): { bad: LineStatus[]; planned: number } {
  const bad = lines.filter((l) => l.severity >= 2).sort((a, b) => b.severity - a.severity);
  return { bad, planned: lines.filter((l) => l.severity === 1).length };
}

function serviceNow(signal: AbortSignal): HTMLElement {
  const box = h("section", { class: "card service-now", "aria-label": "Service right now" });
  box.append(h("h2", {}, "Service right now"), h("p", { class: "muted" }, "Checking the lines…"));
  api
    .status([], [], signal)
    .then(({ lines }) => {
      const { bad, planned } = serviceSummary(lines);
      const more = h("a", { class: "service-more", href: "#status" }, "All lines ›");
      const plannedNote = planned
        ? h("p", { class: "muted service-planned" }, `${planned} line${planned === 1 ? "" : "s"} with planned work.`)
        : null;
      if (!bad.length) {
        box.replaceChildren(
          h("div", { class: "service-row" }, h("h2", {}, "Service right now"), more),
          h("p", { class: "service-ok" }, h("span", { "aria-hidden": "true" }, "✓"), " No delays on any subway line"),
          ...(plannedNote ? [plannedNote] : []),
        );
        return;
      }
      box.replaceChildren(
        h("div", { class: "service-row" }, h("h2", {}, "Service right now"), more),
        h(
          "div",
          { class: "service-lines" },
          ...bad.map((l) =>
            h(
              "a",
              {
                class: `service-line sev-${l.severity === 3 ? "suspended" : "delays"}`,
                href: "#status",
                "aria-label": `${l.route}: ${l.status}`,
              },
              bullet(l.route, "md"),
              h("span", {}, l.severity === 3 ? "Suspended" : "Delays"),
            ),
          ),
        ),
        ...(plannedNote ? [plannedNote] : []),
      );
    })
    .catch(() => box.remove()); // nice to have: the trip planner works without it
  return box;
}

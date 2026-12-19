import {
  type AlertOut,
  type DeparturesResponse,
  type LineStatus,
  type StatusResponse,
  api,
  storageGet,
  storageSet,
} from "../api";
import { bullet, isBus, isLirr, richText, routeColor, routeName, setRoutes } from "../bullets";
import { icon } from "../icons";
import { alertCard } from "./alertcard";
import { skyline } from "./skyline";
import { clear, h } from "../dom";
import { agoLabel, severityClass } from "../format";
import { type Point, locate, locationBlocked } from "../locate";
import { haptic } from "../native";
import { localPlanner } from "../offline/data";
import { distanceM } from "../offline/planner";
import { savedPlaces } from "../saved-places";
import { loading, problem } from "./common";
import { nearList } from "./nearby";
import { suggestions } from "./suggest";
import { rideCard } from "./ride";

// Lines that share a trunk are shown together, like on station signs.
const GROUPS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7"],
  ["A", "C", "E"],
  ["B", "D", "F", "M"],
  ["G"],
  ["J", "Z"],
  ["L"],
  ["N", "Q", "R", "W"],
  ["GS", "FS", "H"],
  ["SI"],
];

const LIVE_MIN = 10; // minutes: older than this isn't "live"
const ageWords = (min: number) => (min < 60 ? `${Math.round(min)} min` : `${Math.round(min / 60)} h`);

const SEV_LABEL = ["Good service", "Planned work", "Delays", "Suspended"];

type Open = (lines: LineStatus[], from: HTMLElement) => void;

/** Lines hit by the same alert share one row, so a Queens-wide outage reads once, not four times. */
export function groupTrouble(lines: LineStatus[]): LineStatus[][] {
  const groups = new Map<string, LineStatus[]>();
  for (const line of lines) {
    const first = line.alerts.find((a) => a.active_now) ?? line.alerts[0];
    const key = `${line.severity}|${line.status}|${first?.id ?? line.route}`;
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  return [...groups.values()];
}

/** Every alert on these lines, once each. */
function alertsOf(lines: LineStatus[]): AlertOut[] {
  const seen = new Map<string, AlertOut>();
  for (const l of lines) for (const a of l.alerts) if (!seen.has(a.id)) seen.set(a.id, a);
  return [...seen.values()];
}

/**
 * Lines with trouble: a wide row with the first alert's headline so you can skim. Under the
 * "Planned work" heading the row doesn't repeat "Planned work" on screen (`underHeading`),
 * but screen readers still hear it as part of the button's name.
 */
function lineRow(lines: LineStatus[], onOpen: Open, underHeading = false): HTMLElement {
  const [lead] = lines as [LineStatus, ...LineStatus[]];
  const alerts = alertsOf(lines);
  const first = alerts.find((a) => a.active_now) ?? alerts[0];
  const more = alerts.length - 1;
  const btn: HTMLElement = h(
    "button",
    {
      class: `line line-row sev-${severityClass(lead.severity)}`,
      "data-route": lead.route,
      "data-routes": lines.map((l) => l.route).join(" "),
      type: "button",
      "aria-expanded": "false",
      onclick: () => onOpen(lines, btn),
    },
    h(
      "span",
      { class: "line-row-bullets" },
      lines.map((l) => bullet(l.route, lines.length > 2 ? "md" : "lg")),
    ),
    h(
      "span",
      { class: "line-row-text" },
      h(
        "span",
        { class: underHeading && !isLirr(lead.route) ? "line-status sr-only" : "line-status" },
        isLirr(lead.route) ? `${lines.map((l) => routeName(l.route)).join(", ")} · ${lead.status}` : lead.status,
      ),
      first ? h("span", { class: "line-row-head" }, ...richText(first.header)) : null,
      more > 0 ? h("span", { class: "line-row-more" }, `+${more} more alert${more > 1 ? "s" : ""}`) : null,
    ),
    h("span", { class: "line-row-chev", "aria-hidden": "true" }, "›"),
  );
  return btn;
}

/** A line running fine: just its bullet with a small check. */
function lineChip(line: LineStatus, onOpen: Open): HTMLElement {
  const btn: HTMLElement = h(
    "button",
    {
      class: `line line-chip sev-${severityClass(line.severity)}`,
      "data-route": line.route,
      type: "button",
      "aria-expanded": "false",
      onclick: () => onOpen([line], btn),
    },
    bullet(line.route, "lg"),
    h("span", { class: "line-status sr-only" }, line.status),
    h("span", { class: "line-chip-ok", "aria-hidden": "true" }, "✓"),
  );
  return btn;
}

/** A LIRR branch running fine: its name, since every LIRR bullet just says "LIRR". */
function lirrRow(line: LineStatus, onOpen: Open): HTMLElement {
  const btn: HTMLElement = h(
    "button",
    {
      class: `line line-row line-rail sev-${severityClass(line.severity)}`,
      "data-route": line.route,
      type: "button",
      "aria-expanded": "false",
      onclick: () => onOpen([line], btn),
    },
    h("span", { class: "line-row-bullets" }, bullet(line.route, "md")),
    h(
      "span",
      { class: "line-row-text" },
      h("span", { class: "line-row-name" }, routeName(line.route)),
      h("span", { class: "line-status" }, line.status),
    ),
    h("span", { class: "line-chip-ok", "aria-hidden": "true" }, "✓"),
  );
  return btn;
}

/** The whole system at a glance: one bar split by how many lines are in each state. */
function overview(lines: LineStatus[], scope: string, old: number, show: (severity: number) => void): HTMLElement {
  const counts = [0, 1, 2, 3].map((sev) => lines.filter((l) => Math.max(0, Math.min(3, l.severity)) === sev).length);
  const [, plannedN = 0, delaysN = 0, suspendedN = 0] = counts;
  const bad = delaysN + suspendedN;
  const mood = suspendedN ? "suspended" : delaysN ? "delays" : plannedN ? "planned" : "good";
  const title = !bad
    ? plannedN
      ? "Trains are running · some planned work"
      : `Good service on ${scope}`
    : [
        suspendedN ? `${suspendedN} line${suspendedN > 1 ? "s" : ""} suspended` : "",
        delaysN ? `${delaysN}${suspendedN ? "" : ` line${delaysN > 1 ? "s" : ""}`} with delays` : "",
      ]
        .filter(Boolean)
        .join(" · ");
  return h(
    "section",
    { class: `status-hero sev-${mood}` },
    skyline(
      suspendedN ? "stopped" : delaysN ? "slow" : "running",
      routeColor((lines.find((l) => l.severity === (suspendedN ? 3 : delaysN ? 2 : 0)) ?? lines[0])?.route ?? "A"),
    ),
    h(
      "div",
      { class: "status-hero-top" },
      h("p", { class: "status-hero-title" }, title),
      // "Live" only while it is: the MTA's feed sometimes stops updating for a while.
      old <= LIVE_MIN
        ? h("span", { class: "live-badge", title: "Live from the MTA" }, "Live")
        : h("span", { class: "live-badge is-old", title: "The MTA hasn't updated this since" }, `${ageWords(old)} old`),
    ),
    h(
      "div",
      { class: "status-bar", role: "img", "aria-label": SEV_LABEL.map((l, i) => `${counts[i]} ${l}`).join(", ") },
      counts.map((n, i) => (n ? h("span", { class: `sev-${severityClass(i)}`, style: `flex-grow:${n}` }) : null)),
    ),
    h(
      "div",
      { class: "status-counts" },
      counts.map((n, i) =>
        h(
          "button",
          { type: "button", class: `status-count sev-${severityClass(i)}`, disabled: !n, onclick: () => show(i) },
          h("strong", {}, String(n)),
          SEV_LABEL[i],
        ),
      ),
    ),
  );
}

/** The lines that stop near you: subway and LIRR at the stations around, MTA buses at the stops. */
export interface Nearby {
  at: number;
  place: string | null;
  subway: Set<string>;
  lirr: string[];
  buses: string[];
  picked?: boolean; // a place the rider chose, not their location
}

interface NetData {
  routes: Record<string, { mode?: string }>;
  stations: Record<string, { name: string; lat: number; lon: number; routes: string[] }>;
}

const WALK_M = 1000; // stations this close count as "near you"
const SUBWAY_FAR_M = 2500; // with none that close: the closest subway, if it's still this close
const LIRR_FAR_M = 12000; // ...and the closest LIRR station, which people drive or get dropped at
const NEARBY_MS = 5 * 60_000; // you don't walk far while the tab is open
const PICKED_MS = 30 * 60_000;
const APP_START = Date.now(); // this launch: anything saved before it is from another visit
const NEAR_KEY = "subway-alerts:near"; // the lines near you last time (not where you were)
const STATUS_KEY = "subway-alerts:status"; // the last answer, shown at once on the next visit

export function nearbyLines(dep: DeparturesResponse, now = Date.now()): Nearby {
  const subway = new Set(dep.stations.flatMap((s) => s.boards.filter((b) => b.mode === "subway").map((b) => b.route)));
  const lirr = [...new Set(dep.stations.flatMap((s) => s.boards.filter((b) => b.mode === "lirr").map((b) => b.route)))];
  // NICE buses aren't in the MTA alert feed, so we can't vouch for them here.
  const buses = [
    ...new Set((dep.bus_stops ?? []).flatMap((s) => s.boards.filter((b) => b.agency !== "NICE").map((b) => b.route))),
  ];
  return {
    at: now,
    place: (dep.stations.find((s) => s.boards.some((b) => b.mode === "subway")) ?? dep.stations[0])?.name ?? null,
    subway,
    lirr,
    buses,
  };
}

/**
 * The lines near a point, from the app's own station list (no network needed). Stations a
 * short walk away if there are any. Otherwise, out where stations are far apart (Hicksville),
 * the closest LIRR station and the closest subway only if it's within reach, so the page
 * doesn't fill with subway lines you'd never take. Farther out still, just the closest
 * station of all. Null only with no stations at all.
 */
export function linesNear(data: NetData, lat: number, lon: number, now = Date.now()): Nearby | null {
  const rail = (r: string) => data.routes[r]?.mode === "lirr";
  const byDistance = Object.values(data.stations)
    .map((s) => ({ d: distanceM(lat, lon, s.lat, s.lon), s }))
    .sort((a, b) => a.d - b.d);
  let picked = byDistance.filter((x) => x.d <= WALK_M).slice(0, 6);
  if (!picked.length) {
    const lirr = byDistance.find((x) => x.s.routes.some(rail));
    const subway = byDistance.find((x) => x.s.routes.some((r) => !rail(r)));
    picked = [
      ...(subway && subway.d <= SUBWAY_FAR_M ? [subway] : []),
      ...(lirr && lirr.d <= LIRR_FAR_M ? [lirr] : []),
    ].sort((a, b) => a.d - b.d);
    // Farther out than that, wherever you are: still your closest station.
    if (!picked.length && byDistance[0]) picked = [byDistance[0]];
  }
  const first = picked[0];
  if (!first) return null;
  const routes = picked.flatMap((x) => x.s.routes);
  return {
    at: now,
    place: first.s.name,
    subway: new Set(routes.filter((r) => !rail(r))),
    lirr: [...new Set(routes.filter(rail))],
    buses: [],
  };
}

let nearbyCache: Nearby | null = readNear();
let showAll = false; // "All lines" stays picked while the app is open
let plannedOpen = false; // the folded planned-work list, once opened
const PLANNED_SHOWN = 3;

function readNear(): Nearby | null {
  try {
    const raw = JSON.parse(storageGet(NEAR_KEY) ?? "null") as (Omit<Nearby, "subway"> & { subway: string[] }) | null;
    return raw ? { ...raw, subway: new Set(raw.subway), at: 0 } : null; // at 0: look again soon
  } catch {
    return null;
  }
}

function saveNear(near: Nearby | null): void {
  nearbyCache = near;
  storageSet(NEAR_KEY, near ? JSON.stringify({ ...near, subway: [...near.subway] }) : null);
}

function readStatus(): StatusResponse | null {
  try {
    return JSON.parse(storageGet(STATUS_KEY) ?? "null") as StatusResponse | null;
  } catch {
    return null;
  }
}

/** "Couldn't find you" in words that say what to do about it. */
function locationTrouble(err: unknown): string {
  const message = err instanceof Error ? err.message : "Couldn't find your location.";
  const mac = /Macintosh|Mac OS X/.test(navigator.userAgent) && !("ontouchend" in document);
  return mac && !message.includes("Settings")
    ? `${message} On a Mac, check System Settings → Privacy & Security → Location Services for your browser. Or type where you are below.`
    : `${message} Or type where you are below.`;
}

export async function renderStatus(root: HTMLElement, signal: AbortSignal): Promise<void> {
  let data = readStatus(); // last time's answer: something to read while the fresh one loads
  let fresh = false;
  let failed: unknown = null;
  let finding = false;
  let note: string | null = null;
  let refreshTimer: number | undefined;
  let ctrl: AbortController | null = null;
  signal.addEventListener("abort", () => {
    clearTimeout(refreshTimer);
    ctrl?.abort();
    root.classList.remove("status-settled");
  });

  const detail = h("section", { class: "line-detail", "aria-live": "polite" });
  let selected: string | null = null;
  let nearNow: HTMLElement | null = null; // the next trains and buses around you; keeps itself fresh
  let place: HTMLElement | null = null; // "type where you are", while it's open

  // Alerts open right under the line you tapped; tap it again to close.
  const showDetail = (lines: LineStatus[] | undefined, from?: HTMLElement) => {
    root.querySelector('.line[aria-expanded="true"]')?.setAttribute("aria-expanded", "false");
    clear(detail);
    const lead = lines?.[0];
    if (!lines || !lead || !from) {
      selected = null;
      detail.remove();
      return;
    }
    selected = lead.route;
    from.setAttribute("aria-expanded", "true");
    const alerts = alertsOf(lines);
    detail.append(
      h(
        "div",
        { class: "line-detail-head" },
        h(
          "span",
          { class: "line-row-bullets" },
          lines.map((l) => bullet(l.route, "lg")),
        ),
        h(
          "div",
          {},
          h("h2", {}, lines.length === 1 ? routeName(lead.route) : `${lines.length} lines`),
          h("p", { class: "muted" }, lead.status),
        ),
        h(
          "button",
          { class: "line-detail-close", type: "button", "aria-label": "Close", onclick: () => showDetail(undefined) },
          "✕",
        ),
      ),
      alerts.length
        ? h("div", { class: "alert-list" }, alerts.map(alertCard))
        : h("p", { class: "muted" }, "No active alerts. Trains are running normally."),
    );
    // Chips sit in a wrapping group, so the details go after the whole group.
    const anchor = from.classList.contains("line-chip") ? (from.parentElement ?? from) : from;
    anchor.after(detail);
    detail.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  const toggle: Open = (lines, from) =>
    selected === lines[0]?.route ? showDetail(undefined) : showDetail(lines, from);

  const mine = () => !showAll && nearbyCache !== null;

  /** Fetch the status for what's on screen (the LIRR and buses near you need asking for). */
  const fetchStatus = async () => {
    clearTimeout(refreshTimer);
    ctrl?.abort();
    ctrl = new AbortController();
    const near = mine() ? nearbyCache : null;
    try {
      data = await api.status(near?.buses ?? [], near?.lirr ?? [], ctrl.signal);
      fresh = true;
      failed = null;
      storageSet(STATUS_KEY, JSON.stringify(data));
    } catch (err) {
      if (ctrl.signal.aborted) return;
      failed = err;
    }
    if (signal.aborted) return;
    draw();
    refreshTimer = window.setTimeout(() => void fetchStatus(), 60_000);
  };

  /** Lines near a point: from the station list at once, the buses from the server after. */
  const useSpot = async (spot: Point, picked: boolean) => {
    const planner = await localPlanner();
    setRoutes(planner.data.routes); // LIRR branch names and colours
    const found = linesNear(planner.data, spot.lat, spot.lon);
    if (!found) {
      note = "Couldn't load the station list. Showing every subway line.";
      saveNear(null);
      return;
    }
    found.picked = picked;
    note = null;
    place = null;
    saveNear(found);
    // One request for both: the board you see, and which buses to ask the status of.
    const board = api.departures(spot, signal);
    let first: Promise<DeparturesResponse> | null = board;
    nearNow = nearList({
      load: (s) => {
        const ready = first;
        first = null;
        return ready ?? api.departures(spot, s);
      },
      empty: "Nothing due close by right now.",
      max: 4,
    });
    void board
      .then((dep) => {
        const buses = nearbyLines(dep).buses;
        if (nearbyCache !== found || buses.join() === found.buses.join()) return;
        saveNear({ ...found, buses });
        void fetchStatus();
      })
      .catch(() => undefined); // buses are a bonus
  };

  const findMe = async () => {
    if (await locationBlocked()) {
      note = "Location is off for this app. Turn it on in Settings, or type where you are below.";
      draw();
      return;
    }
    finding = true;
    draw();
    try {
      await useSpot(await locate(10000, false), false);
    } catch (err) {
      if (signal.aborted) return;
      note = locationTrouble(err);
    } finally {
      finding = false;
    }
    if (signal.aborted) return;
    draw();
    await fetchStatus();
  };

  /** "Type where you are": a station, a town or an address, for when location can't help. */
  const picker = (): HTMLElement => {
    const input = h("input", {
      type: "text",
      class: "status-place-input",
      placeholder: "Station, town or address",
      "aria-label": "Where are you?",
      autocomplete: "off",
    });
    const box = h("div", { class: "status-picker" }, input);
    input.addEventListener("blur", () =>
      setTimeout(() => {
        if (redrawn && document.activeElement !== input) {
          redrawn = false;
          draw();
        }
      }, 400),
    );
    const home = savedPlaces().home;
    void localPlanner().then((planner) => {
      const byName = new Map<string, Point>();
      for (const s of Object.values(planner.data.stations)) if (!byName.has(s.name)) byName.set(s.name, s);
      const suggest = suggestions(input, [...byName.keys()], () => {
        const spot = suggest.place() ?? byName.get(input.value);
        if (!spot) return;
        haptic();
        showAll = false;
        void useSpot(spot, true).then(() => {
          draw();
          return fetchStatus();
        });
      });
      box.append(suggest.box);
    });
    if (home?.lat !== undefined && home.lon !== undefined) {
      const spot = { lat: home.lat, lon: home.lon };
      box.append(
        h(
          "button",
          {
            type: "button",
            class: "chip",
            onclick: () => void useSpot(spot, true).then(() => (draw(), fetchStatus())),
          },
          icon("home", 16),
          "Home",
        ),
      );
    }
    return box;
  };

  /** Open (or close) the box for picking another place. */
  const choosePlace = () => {
    haptic();
    note = note ? null : "Type a station, town or address:";
    place = null;
    draw();
    if (!note) return;
    root.querySelector(".status-note")?.scrollIntoView({ behavior: "smooth", block: "center" });
    root.querySelector<HTMLInputElement>(".status-place-input")?.focus({ preventScroll: true });
  };

  let drawn = 0;
  let redrawn = false; // a refresh came in while you were typing a place
  const draw = () => {
    if (signal.aborted) return;
    // A refresh takes the page apart and puts it back: hold the keyboard where it was, or
    // typing a place would stop halfway.
    const typing = document.activeElement;
    if (note && !showAll && typing instanceof HTMLInputElement && root.contains(typing)) {
      redrawn = true;
      return; // the new status shows as soon as you've picked or left the box
    }
    clear(root);
    // Animate the first real draw only: refreshes and location updates shouldn't flash.
    root.classList.toggle("status-settled", drawn > 0);
    drawn += data ? 1 : 0;
    if (!data) {
      root.append(failed ? problem(failed, () => void fetchStatus()) : loading("Checking the MTA feed…"));
      return;
    }
    const near = mine() ? nearbyCache : null;
    const wanted = near ? new Set([...near.subway, ...near.lirr, ...near.buses]) : null;
    const shown = wanted
      ? data.lines.filter((l) => wanted.has(l.route))
      : data.lines.filter((l) => !isBus(l.route) && !isLirr(l.route));
    const order = GROUPS.flat();
    const rank = (r: string) => (order.includes(r) ? order.indexOf(r) : order.length);
    const lines = [...shown].sort((a, b) => b.severity - a.severity || rank(a.route) - rank(b.route));
    const trouble = lines.filter((l) => l.severity >= 2);
    const planned = lines.filter((l) => l.severity === 1);
    const good = new Map(lines.filter((l) => l.severity < 1).map((l) => [l.route, l]));
    const goodBuses = [...good.values()].filter((l) => isBus(l.route));
    const goodRail = [...good.values()].filter((l) => isLirr(l.route));
    const section = (title: string, ...body: (HTMLElement | null)[]) =>
      h("section", { class: "status-section" }, h("h2", { class: "status-h", tabindex: "-1" }, title), ...body);
    // Tap a count: go to those lines, with the planned work unfolded if that's the one.
    const showCount = (severity: number) => {
      haptic();
      if (severity === 1 && !plannedOpen) {
        plannedOpen = true;
        draw();
      }
      const want = lines.find((l) => (severity === 0 ? l.severity < 1 : l.severity === severity));
      const row = [...root.querySelectorAll<HTMLElement>(".line")].find((el) =>
        (el.dataset.routes ?? el.dataset.route ?? "").split(" ").includes(want?.route ?? ""),
      );
      const title = row?.closest(".status-section")?.querySelector<HTMLElement>(".status-h");
      title?.scrollIntoView({ behavior: "smooth", block: "start" });
      title?.focus({ preventScroll: true });
    };
    // Planned work rarely changes today's trip, so a long list folds after a few lines.
    const plannedSection = (groups: LineStatus[][]) => {
      const folded = !plannedOpen && groups.length > PLANNED_SHOWN + 1;
      const rows = h(
        "div",
        { class: "line-rows" },
        (folded ? groups.slice(0, PLANNED_SHOWN) : groups).map((g) => lineRow(g, toggle, true)),
      );
      const rest = groups.slice(PLANNED_SHOWN);
      return section(
        "Planned work",
        rows,
        folded
          ? h(
              "button",
              {
                type: "button",
                class: "status-more",
                onclick: () => {
                  haptic();
                  plannedOpen = true;
                  draw();
                },
              },
              h(
                "span",
                { class: "status-more-bullets", "aria-hidden": "true" },
                rest
                  .flat()
                  .slice(0, 8)
                  .map((l) => bullet(l.route, "sm")),
              ),
              `${rest.flat().length} more with planned work`,
            )
          : null,
      );
    };
    const chips = (ls: LineStatus[]) =>
      h(
        "div",
        { class: "line-group" },
        ls.map((l) => lineChip(l, toggle)),
      );
    const scope = h(
      "div",
      { class: "status-scope", role: "group", "aria-label": "Which lines" },
      h(
        "button",
        {
          type: "button",
          class: `chip${showAll ? "" : " is-on"}${finding ? " is-busy" : ""}`,
          "aria-pressed": String(!showAll),
          onclick: () => {
            haptic();
            showAll = false;
            (document.activeElement as HTMLElement | null)?.blur(); // done typing a place
            void findMe(); // look again, even with an answer: you may have moved
          },
        },
        finding ? h("span", { class: "spinner spinner-sm", "aria-hidden": "true" }) : icon("pin", 16),
        " Near me",
      ),
      h(
        "button",
        {
          type: "button",
          class: `chip${showAll ? " is-on" : ""}`,
          "aria-pressed": String(showAll),
          onclick: () => {
            haptic();
            showAll = true;
            draw();
          },
        },
        "All subway lines",
      ),
    );
    const where = near
      ? `Near ${near.place ?? "you"}${near.picked ? " (picked)" : ""}`
      : finding
        ? "Finding the lines near you…"
        : "Every subway line";
    const updated = fresh ? `updated ${agoLabel(data.feed_timestamp)}` : "refreshing…";
    const parts: (HTMLElement | null)[] = [
      h(
        "header",
        { class: "view-head" },
        h("h1", {}, "Line status"),
        h(
          "p",
          { class: "muted small status-where" },
          near
            ? h(
                "button",
                { type: "button", class: "status-place", "aria-expanded": String(!!note), onclick: choosePlace },
                where,
                h("span", { class: "time-caret", "aria-hidden": "true" }, "▾"),
              )
            : where,
          ` · ${updated}`,
        ),
      ),
      scope,
      !showAll && note
        ? h("div", { class: "status-note", role: "status" }, h("p", {}, icon("pin", 16), note), (place ??= picker()))
        : null,
      failed && data
        ? h("p", { class: "status-note" }, "Showing the last update: can't reach the server right now.")
        : null,
      overview(
        lines,
        near ? "every line near you" : "every line",
        (Date.now() / 1000 - data.feed_timestamp) / 60,
        showCount,
      ),
      rideCard(signal),
      trouble.length
        ? section(
            "Needs attention",
            h(
              "div",
              { class: "line-rows" },
              groupTrouble(trouble).map((g) => lineRow(g, toggle)),
            ),
          )
        : null,
      near && nearNow ? section("Next near you", nearNow) : null,
      planned.length ? plannedSection(groupTrouble(planned)) : null,
      goodRail.length
        ? section(
            "LIRR",
            h(
              "div",
              { class: "line-rows" },
              goodRail.map((l) => lirrRow(l, toggle)),
            ),
          )
        : null,
      good.size > goodRail.length
        ? section(
            "Good service",
            h(
              "div",
              { class: "line-grid" },
              GROUPS.map((group) => {
                const ok = group.map((r) => good.get(r)).filter((l): l is LineStatus => !!l);
                return ok.length ? chips(ok) : null;
              }),
              goodBuses.length ? chips(goodBuses) : null,
            ),
          )
        : null,
      near && !showAll && !note
        ? h(
            "button",
            { type: "button", class: "status-change", onclick: choosePlace },
            "Not where you are? Pick a place",
          )
        : null,
    ];
    root.append(...parts.filter((p): p is HTMLElement => p !== null));
    root
      .querySelectorAll<HTMLElement>(".line")
      .forEach((el, i) => el.style.setProperty("--i", String(Math.min(i, 20))));
    if (selected) {
      // Reopen what was open, as the line's row now groups it (or undefined: it closes).
      const btn = root.querySelector<HTMLElement>(`.line[data-route="${CSS.escape(selected)}"]`) ?? undefined;
      const routes = (btn?.dataset.routes ?? selected).split(" ");
      const again = data.lines.filter((l) => routes.includes(l.route));
      showDetail(btn ? again : undefined, btn);
    }
  };

  draw(); // at once: last time's status and lines, or a spinner on the very first visit
  // Your location, by itself: on every launch, and every few minutes after. A place you
  // typed holds for this visit (or half an hour), then your location takes over again,
  // unless location is off for the app (then the typed place is all we have).
  const age = nearbyCache ? Date.now() - nearbyCache.at : Infinity;
  const fromBefore = !!nearbyCache && nearbyCache.at < APP_START;
  const stale = nearbyCache?.picked
    ? (fromBefore || age > PICKED_MS) && !(await locationBlocked())
    : fromBefore || age > NEARBY_MS;
  if (!showAll && stale) void findMe(); // in the background: the status doesn't wait for GPS
  // Back to the app after a while (iPhone apps stay open in the background): look again.
  const onBack = () => {
    if (document.visibilityState !== "visible" || showAll || finding) return;
    const old = !nearbyCache || Date.now() - nearbyCache.at > (nearbyCache.picked ? PICKED_MS : NEARBY_MS);
    if (old) void findMe();
  };
  document.addEventListener("visibilitychange", onBack);
  signal.addEventListener("abort", () => document.removeEventListener("visibilitychange", onBack));
  if (nearbyCache?.lirr.length) setRoutes((await localPlanner().catch(() => null))?.data.routes ?? {});
  await fetchStatus();
}

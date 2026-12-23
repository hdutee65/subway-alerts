// The lines around a point as one list: each line once, at its closest stop, with a button
// to flip direction. Used for "near you" on the plan screen and for any spot you pick on
// the Explore map.

import { type DeparturesResponse, type LineStatus, api } from "../api";
import { bullet, isElsewhere, isLirr, routeColor, routeLabel, routeName } from "../bullets";
import { h } from "../dom";
import { clockTime, severityClass } from "../format";
import { icon } from "../icons";
import { haptic } from "../native";
import { liveBoards, liveIcon, minutesNow } from "./departures";
import { openLineSheet } from "./linesheet";
import type { TripSide } from "./planlink";

/** One direction of a line, from the closest stop that has it. */
export interface LineWay {
  toward: string;
  stop: { id: string; name: string; lat: number; lon: number };
  walk: number; // minutes
  minutes: number[];
  live: boolean;
  every: number | null; // buses with no times: how often they run
}

export interface NearLine {
  key: string;
  route: string;
  bus: boolean;
  agency: string | null;
  color: string;
  textColor: string;
  ways: LineWay[];
}

/** Every line around a point, closest first; at the same distance, the next to come first. */
export function nearLines(data: DeparturesResponse): NearLine[] {
  const lines = new Map<string, NearLine>();
  const add = (line: Omit<NearLine, "ways">, way: LineWay) => {
    const known = lines.get(line.key);
    if (!known) return void lines.set(line.key, { ...line, ways: [way] });
    const same = known.ways.findIndex((w) => w.toward === way.toward);
    const old = known.ways[same];
    if (!old) known.ways.push(way);
    else if (way.walk < old.walk) known.ways[same] = way; // the same line, at a closer station
  };
  for (const s of data.stations)
    for (const b of s.boards)
      add(
        {
          key: b.route,
          route: b.route,
          bus: false,
          agency: null,
          color: b.color ?? routeColor(b.route),
          textColor: b.text_color ?? "#ffffff",
        },
        {
          toward: b.toward ?? (isLirr(b.route) ? routeName(b.route) : b.direction === "N" ? "Uptown" : "Downtown"),
          stop: { id: s.id, name: s.name, lat: s.lat, lon: s.lon },
          walk: s.walk_minutes ?? 0,
          minutes: b.minutes,
          live: b.live,
          every: null,
        },
      );
  for (const s of data.bus_stops ?? [])
    for (const b of s.boards)
      add(
        {
          key: `bus:${b.agency ?? ""}:${b.route}`,
          route: b.route,
          bus: true,
          agency: b.agency,
          color: b.color ?? "#0039A6",
          textColor: b.text_color ?? "#ffffff",
        },
        {
          toward: b.destination,
          stop: { id: s.code, name: s.name, lat: s.lat, lon: s.lon },
          walk: s.walk_minutes ?? 0,
          minutes: b.minutes,
          live: b.live,
          every: b.every_minutes,
        },
      );
  const soonest = (w: LineWay) => w.minutes[0] ?? 999;
  const out = [...lines.values()];
  for (const l of out) l.ways.sort((a, b) => a.walk - b.walk || soonest(a) - soonest(b));
  const first = (l: NearLine) => l.ways[0] as LineWay;
  return out.sort((a, b) => first(a).walk - first(b).walk || soonest(first(a)) - soonest(first(b)));
}

/** The first one you can still reach on foot, when that isn't simply the next one. */
export function catchable(minutes: number[], walk: number): number | null {
  const next = minutes[0];
  if (next === undefined || next >= walk) return null;
  return minutes.find((m) => m >= walk) ?? null;
}

const FAR_OFF = 60; // minutes: from here on a clock time reads better than a count
const clock = (minutes: number) => clockTime(Math.floor(Date.now() / 1000) + minutes * 60);

export interface NearListOptions {
  load: (signal: AbortSignal) => Promise<DeparturesResponse>;
  pick?: (stop: LineWay["stop"]) => void; // everything at one stop, from the line's sheet
  plan?: (stop: LineWay["stop"], side: TripSide) => void; // "Go here" there (default: the trip planner)
  empty: string;
  max?: number; // rows before "Show all"
}

/** Transitous asks to be named, with a link to where its timetables come from. */
export function dataCredit(): HTMLElement {
  return h(
    "p",
    { class: "muted small data-credit" },
    "Times outside our own map come from ",
    h("a", { href: "https://transitous.org/sources/", target: "_blank", rel: "noopener" }, "Transitous"),
    ", a volunteer project.",
  );
}

/** The list itself, keeping its own times fresh while it's on screen. */
export function nearList({ load, pick, plan, empty, max = 8 }: NearListOptions): HTMLElement {
  // Kept here, not in the rows: they're drawn again every few seconds.
  const way = new Map<string, number>();
  const status = new Map<string, LineStatus>();
  let latest: { lines: NearLine[]; fetchedAt: number } = { lines: [], fetchedAt: 0 };
  let all = false;
  let asked = false;
  let again: () => void = () => undefined;

  const askStatus = (lines: NearLine[]) => {
    if (asked) return;
    asked = true;
    const buses = lines.filter((l) => l.bus && l.agency !== "NICE" && !isElsewhere(l.route)).map((l) => l.route);
    const lirr = lines.filter((l) => isLirr(l.route)).map((l) => l.route);
    api
      .status(buses.slice(0, 20), lirr.slice(0, 20))
      .then((s) => {
        for (const l of s.lines) status.set(l.route, l);
        again();
      })
      .catch(() => undefined); // the times matter more; they stand without it
  };

  const row = (line: NearLine, fetchedAt: number): HTMLElement => {
    const at = (way.get(line.key) ?? 0) % line.ways.length;
    const w = line.ways[at] as LineWay;
    const times = w.minutes.map((m) => minutesNow(m, fetchedAt, Date.now()));
    const next = times[0];
    const reach = catchable(times, w.walk);
    const bad = status.get(line.route);
    const tag = line.bus
      ? h("span", { class: "near-bus", "aria-label": `${routeLabel(line.route)} bus` }, routeLabel(line.route))
      : bullet(line.route, "lg");
    const open = () =>
      openLineSheet({
        get: () => {
          const now = latest.lines.find((l) => l.key === line.key);
          return now ? { line: now, fetchedAt: latest.fetchedAt } : null;
        },
        toward: w.toward,
        status: status.get(line.route),
        pickStop: pick,
        plan,
      });
    const el = h(
      "li",
      {
        class: "near-line",
        // The whole row opens it, so there's nothing small to aim for; the time is the
        // button a keyboard or a screen reader gets.
        onclick: (e: Event) => {
          if (!(e.target as Element).closest("button")) open();
        },
      },
      tag,
      h(
        "div",
        { class: "near-main" },
        h("strong", { class: "near-toward" }, w.toward),
        h("span", { class: "near-stop" }, w.stop.name),
        h(
          "span",
          { class: "near-notes" },
          w.walk ? h("span", {}, `${w.walk} min walk`) : null,
          reach !== null && w.walk >= 3 ? h("span", { class: "near-reach" }, `catch the ${clock(reach)}`) : null,
          isLirr(line.route) && w.toward !== routeName(line.route) ? h("span", {}, routeName(line.route)) : null,
          !w.live && times.length ? h("span", {}, "timetable") : null,
          bad && bad.severity > 0
            ? h("span", { class: `near-alert sev-${severityClass(bad.severity)}` }, icon("alert", 12), bad.status)
            : null,
        ),
      ),
      line.ways.length > 1
        ? h(
            "button",
            {
              type: "button",
              class: "near-flip",
              "aria-label": `${routeLabel(line.route)} to ${w.toward}. Show the other direction`,
              onclick: () => {
                way.set(line.key, at + 1);
                haptic();
                again();
              },
            },
            icon("swap", 18),
          )
        : null,
      h(
        "button",
        {
          type: "button",
          class: "near-time",
          onclick: open,
          "aria-label": `${routeLabel(line.route)} to ${w.toward} from ${w.stop.name}, ${
            times.length
              ? `in ${times.join(", ")} minutes`
              : w.every
                ? `about every ${w.every} minutes`
                : "no times right now"
          }. Open`,
        },
        next !== undefined
          ? h(
              "span",
              { class: "near-next" },
              h(
                "strong",
                { class: next <= 0 || next >= FAR_OFF ? "near-word" : "" },
                next <= 0 ? "Now" : next >= FAR_OFF ? clock(next) : String(next),
              ),
              w.live ? liveIcon() : null,
            )
          : h(
              "span",
              { class: "near-next" },
              h("strong", { class: "near-word near-every" }, w.every ? `~${w.every}` : "—"),
            ),
        h(
          "small",
          {},
          next !== undefined
            ? [
                next > 0 && next < FAR_OFF ? "min" : "",
                next >= FAR_OFF
                  ? ""
                  : times
                      .slice(1, 3)
                      .map((t) => t || "now")
                      .join(", "),
              ]
                .filter(Boolean)
                .join(" · ")
            : w.every
              ? "min apart"
              : "",
        ),
      ),
    );
    el.style.setProperty("--c", line.color);
    el.style.setProperty("--ct", line.textColor);
    return el;
  };

  const { el, redraw } = liveBoards(load, (data, fetchedAt) => {
    const lines = nearLines(data);
    latest = { lines, fetchedAt };
    if (!lines.length) return [h("p", { class: "muted small" }, empty)];
    askStatus(lines);
    const shown = all ? lines : lines.slice(0, max);
    return [
      h(
        "ul",
        { class: "near-list" },
        shown.map((l) => row(l, fetchedAt)),
      ),
      ...(lines.length > shown.length
        ? [
            h(
              "button",
              {
                type: "button",
                class: "near-all",
                onclick: () => {
                  all = true;
                  again();
                },
              },
              `Show all ${lines.length} lines`,
            ),
          ]
        : []),
      ...(lines.some((l) => isElsewhere(l.route)) ? [dataCredit()] : []),
    ];
  });
  again = redraw;
  return el;
}

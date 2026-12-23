// The rest of a GO trip as a timeline: every walk, wait and ride still ahead, with the time
// you'd reach each stop. Times move with you: miss a bus here and everything after it shifts
// to the next one you can make, from live departures when there are any.

import type { DeparturesResponse, PlanStep } from "../api";
import { bullet, isElsewhere, isLirr, routeColor, routeLabel } from "../bullets";
import { h } from "../dom";
import { clockTime, minutesLabel } from "../format";
import { icon } from "../icons";
import { haptic } from "../native";
import { onTimeNote } from "../ontime";
import { liveIcon } from "./departures";
import type { GoLeg } from "./go";

const SAME_S = 150; // two times this close are the same departure, asked about twice
const CATCH_S = 45; // times are rounded to the minute: this much early still makes it

/** When a line leaves a stop, in unix seconds, and whether that's live. */
export interface LegTimes {
  at: number[];
  live: boolean;
}

/** The departures of one ride's own line and direction, from its boarding stop's board. */
export function timesFor(step: PlanStep, data: DeparturesResponse): LegTimes | null {
  const base = data.generated_at;
  if (isElsewhere(step.route ?? "")) {
    // One stop can have the same line to several places: the sign must match yours.
    const mine = [
      ...data.stations.flatMap((s) => s.boards.map((b) => ({ ...b, to: b.toward }))),
      ...(data.bus_stops ?? []).flatMap((s) => s.boards.map((b) => ({ ...b, to: b.destination }))),
    ].find((b) => b.route === step.route && b.to === step.toward);
    return mine?.minutes.length ? { at: mine.minutes.map((m) => base + m * 60), live: mine.live } : null;
  }
  const boards =
    step.mode === "bus"
      ? (data.bus_stops ?? []).flatMap((s) => s.boards.filter((b) => b.route === step.route))
      : data.stations.flatMap((s) => s.boards.filter((b) => b.route === step.route && b.direction === step.direction));
  // A bus stop usually has one direction of a route. Where it has both, go by the sign; with
  // no match it's better to keep the plan's time than to show the bus going the other way.
  const board = boards.length > 1 ? boards.find((b) => "destination" in b && b.destination === step.toward) : boards[0];
  if (!board?.minutes.length) return null;
  return { at: board.minutes.map((m) => base + m * 60), live: board.live };
}

export interface LegSpan {
  start: number;
  end: number;
}

/**
 * When each leg after the current one starts and ends, given when the current one will. A
 * ride leaves at the time you picked if you can make it, else the first known departure
 * after you get there, else after the wait the plan expected.
 */
export function projectLegs(
  legs: GoLeg[],
  current: number,
  currentEnd: number,
  times: ReadonlyMap<number, LegTimes>,
  picks: ReadonlyMap<number, number>,
): LegSpan[] {
  const out: LegSpan[] = [];
  let t = currentEnd;
  for (let i = current + 1; i < legs.length; i++) {
    const leg = legs[i] as GoLeg;
    let start = t;
    if (leg.kind === "ride") {
      const reach = t - CATCH_S;
      const chosen = picks.get(i);
      // Live times drift by a few seconds each time: your pick is the departure closest to it.
      const pick =
        chosen === undefined ? undefined : (times.get(i)?.at.find((at) => Math.abs(at - chosen) <= SAME_S) ?? chosen);
      const known = times.get(i)?.at.find((at) => at >= reach);
      // The LIRR and NICE run to a timetable: the plan's train leaves when it leaves, not
      // some minutes after you get there. Other lines just come every so often.
      const timetabled = leg.step.mode === "lirr" || leg.step.agency === "NICE" || isElsewhere(leg.step.route ?? "");
      const planned = timetabled && (leg.step.departs_at ?? 0) >= reach ? leg.step.departs_at : null;
      start = pick !== undefined && pick >= reach ? pick : (known ?? planned ?? t + leg.step.wait_minutes * 60);
    }
    const end = start + (leg.end - leg.start);
    out.push({ start, end });
    t = end;
  }
  return out;
}

/** Where to pay for a ride: the operator's own site, never a price or a sale of ours. */
export function payLink(step: PlanStep): { text: string; href: string } | null {
  if (isElsewhere(step.route ?? ""))
    return step.agency_url ? { text: `Fares: ${step.agency ?? "operator"}`, href: step.agency_url } : null;
  if (isLirr(step.route ?? "")) return { text: "LIRR tickets (TrainTime)", href: "https://www.mta.info/traintime" };
  if (step.agency === "NICE") return { text: "NICE fares", href: "https://www.nicebus.com/" };
  return { text: "Tap to pay with OMNY", href: "https://omny.info/" };
}

export interface TimelineInput {
  legs: GoLeg[];
  current: number;
  currentEnd: number;
  spans: LegSpan[];
  times: ReadonlyMap<number, LegTimes>;
  to: string;
  now: number;
  open: Set<number>; // legs with their stops unfolded; kept between redraws
  pick: (leg: number, at: number) => void;
  toggle: () => void;
}

/** "n22", "Q", or "Port Jefferson Branch": LIRR ids mean nothing to a rider. */
const rideName = (step: PlanStep) =>
  (isLirr(step.route ?? "") ? step.route_name : null) ?? routeLabel(step.route ?? "");

const point = (time: number | null, name: string, kind: string) =>
  h(
    "div",
    { class: `gt-point gt-${kind}` },
    h("time", {}, time === null ? "" : clockTime(time)),
    h("span", { class: "gt-dot", "aria-hidden": "true" }),
    h("span", { class: "gt-name" }, name),
  );

function rideCard(x: TimelineInput, i: number, leg: GoLeg, span: LegSpan): HTMLElement {
  const { step } = leg;
  const stops = step.stops;
  const total = leg.end - leg.start;
  const last = stops[stops.length - 1];
  // Each stop's time: the timetable's when it has one, else spread evenly.
  const timed = stops.some((s) => s.offset_s > 0);
  const at = (n: number) =>
    span.start + (timed ? (stops[n]?.offset_s ?? 0) : Math.round((total * n) / Math.max(1, stops.length - 1)));
  const middle = stops.slice(1, -1);
  const known = x.times.get(i);
  const choices = (known?.at ?? []).filter((t) => t >= x.now - 30).slice(0, 5);
  const reachBy = (i === x.current + 1 ? x.currentEnd : (x.spans[i - x.current - 2]?.end ?? 0)) - CATCH_S;
  const note = onTimeNote(step.route ?? "");
  const pay = payLink(step);
  const open = x.open.has(i);
  const card = h(
    "li",
    { class: "gt-ride" },
    h(
      "div",
      { class: "gt-head" },
      bullet(step.route ?? "", "md"),
      h(
        "span",
        { class: "gt-toward" },
        h("strong", {}, step.toward ?? last?.name ?? ""),
        h("small", {}, `${minutesLabel(Math.max(1, Math.round(total / 60)))} ride`, note ? ` · ${note}` : ""),
      ),
      known?.live ? liveIcon() : null,
    ),
    point(span.start, stops[0]?.name ?? "", "on"),
    middle.length
      ? h(
          "button",
          {
            type: "button",
            class: "gt-more",
            "aria-expanded": String(open),
            onclick: () => {
              if (open) x.open.delete(i);
              else x.open.add(i);
              haptic();
              x.toggle();
            },
          },
          open ? "Hide stops" : `${middle.length} ${middle.length === 1 ? "stop" : "stops"} on the way`,
        )
      : null,
    ...(open ? middle.map((s, n) => point(at(n + 1), s.name, "mid")) : []),
    point(span.end, last?.name ?? "", "off"),
    choices.length > 1
      ? h(
          "div",
          { class: "gt-times", role: "group", "aria-label": `Which ${routeLabel(step.route ?? "")} to take` },
          choices.map((t) => {
            const picked = t === span.start;
            const tooSoon = t < reachBy;
            return h(
              "button",
              {
                type: "button",
                class: `gt-time${picked ? " is-picked" : ""}`,
                "aria-pressed": String(picked),
                disabled: tooSoon,
                onclick: () => {
                  haptic();
                  x.pick(i, t);
                },
              },
              h("strong", {}, clockTime(t)),
              h("small", {}, tooSoon ? "too soon" : `in ${minutesLabel(Math.max(0, Math.round((t - x.now) / 60)))}`),
            );
          }),
        )
      : null,
    pay
      ? h(
          "a",
          { class: "gt-pay", href: pay.href, target: "_blank", rel: "noopener" },
          icon("ticket", 16),
          ` ${pay.text}`,
        )
      : null,
  );
  card.style.setProperty("--c", step.color ?? routeColor(step.route ?? ""));
  return card;
}

/** Everything after the step you're on, ending at the place itself. */
export function timeline(x: TimelineInput): HTMLElement[] {
  const rows: HTMLElement[] = [];
  const wait = (i: number, from: number) => {
    const span = x.spans[i - x.current - 1];
    const leg = x.legs[i];
    if (!span || leg?.kind !== "ride") return null;
    const mins = Math.round((span.start - from) / 60);
    return mins > 0 ? `Wait ${minutesLabel(mins)} for the ${rideName(leg.step)}` : null;
  };
  const gap = (walk: string | null, waiting: string | null) =>
    walk || waiting
      ? h(
          "li",
          { class: "gt-gap" },
          walk ? h("span", {}, icon("walk", 16), ` ${walk}`) : null,
          waiting ? h("span", {}, icon("clock", 16), ` ${waiting}`) : null,
        )
      : null;
  const first = gap(null, wait(x.current + 1, x.currentEnd));
  if (first) rows.push(first);
  x.spans.forEach((span, n) => {
    const i = x.current + 1 + n;
    const leg = x.legs[i] as GoLeg;
    if (leg.kind === "ride") {
      rows.push(rideCard(x, i, leg, span));
      // Straight from one ride to the next: just the wait between them.
      const between = gap(null, wait(i + 1, span.end));
      if (between) rows.push(between);
      return;
    }
    const mins = Math.round((span.end - span.start) / 60);
    const row = gap(
      mins > 0 ? `Walk ${minutesLabel(mins)} to ${leg.target?.name ?? x.to}` : null,
      wait(i + 1, span.end),
    );
    if (row) rows.push(row);
  });
  const end = x.spans[x.spans.length - 1]?.end ?? x.currentEnd;
  rows.push(
    h(
      "li",
      { class: "gt-end" },
      icon("pin", 22),
      h("span", {}, h("strong", {}, x.to), h("small", {}, `Arrive about ${clockTime(end)}`)),
    ),
  );
  return rows;
}

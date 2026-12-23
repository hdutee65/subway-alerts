// One line at one stop, opened by tapping it anywhere it's listed: which way it's going,
// its next times as buttons, and when to leave to catch the one you tap.

import type { LineStatus } from "../api";
import { bullet, isLirr, routeLabel, routeName, vehicleOf } from "../bullets";
import { h } from "../dom";
import { clockTime, severityClass } from "../format";
import { icon } from "../icons";
import { haptic } from "../native";
import { alertCard } from "./alertcard";
import { liveIcon } from "./departures";
import { walkThere } from "./walkthere";
import type { LineWay, NearLine } from "./nearby";
import { planWith, type TripSide } from "./planlink";
import { remindButton } from "./remindbutton";

export interface LineSheet {
  /** The line as it is now: its list keeps refreshing behind the sheet. */
  get: () => { line: NearLine; fetchedAt: number } | null;
  toward?: string; // the direction that was showing
  at?: number; // the time that was tapped, unix seconds
  status?: LineStatus;
  pickStop?: (stop: LineWay["stop"]) => void; // everything at this stop
  plan?: (stop: LineWay["stop"], side: TripSide) => void;
}

const SAME_S = 150; // a live time moves a little: still the same train
const HOUR = 60;

/** When to set off for a train or bus: the walk, taken off the time it comes. */
export function leaveFor(at: number, walk: number, now: number): { leave: number; state: "later" | "now" | "missed" } {
  const leave = at - walk * 60;
  return { leave, state: leave - now >= 60 ? "later" : leave - now >= -30 ? "now" : "missed" };
}

/** The one to show first: what you tapped, else the first you can walk to in time. */
export function firstPick(ats: number[], walk: number, now: number, tapped?: number): number | undefined {
  const near = (t: number) => ats.find((a) => Math.abs(a - t) <= SAME_S);
  return (
    (tapped !== undefined ? near(tapped) : undefined) ??
    ats.find((a) => leaveFor(a, walk, now).state !== "missed") ??
    ats[0]
  );
}

export function openLineSheet(x: LineSheet): void {
  const opened = x.get();
  if (!opened) return;
  let toward = x.toward ?? opened.line.ways[0]?.toward ?? "";
  let tapped = x.at;
  let drawn = "";
  const { line } = opened;
  const noun = line.bus ? "bus" : vehicleOf(line.route);
  const body = h("div", { class: "ls-body" });
  const stops = h("div", { class: "ls-stop" });
  const times = h("div", { class: "ls-times", role: "group", "aria-label": "Next times" });
  const leave = h("div", { class: "ls-leave", "aria-live": "polite" });
  const title = `${isLirr(line.route) ? routeName(line.route) : routeLabel(line.route)} ${noun}`;

  const now = () => Date.now() / 1000;
  const state = () => {
    const live = x.get() ?? opened;
    const w = live.line.ways.find((v) => v.toward === toward) ?? (live.line.ways[0] as LineWay);
    const ats = w.minutes.map((m) => Math.round(live.fetchedAt / 1000) + m * 60).filter((a) => a > now() - 45);
    return { w, ats };
  };

  const ways = h("div", { class: "ls-ways", role: "group", "aria-label": "Direction" });
  const drawWays = () => {
    const all = (x.get() ?? opened).line.ways;
    ways.hidden = false;
    ways.replaceChildren(
      ...all.map((w) =>
        h(
          "button",
          {
            type: "button",
            class: "ls-way",
            "aria-pressed": String(w.toward === toward),
            onclick: () => {
              toward = w.toward;
              tapped = undefined;
              haptic();
              drawWays();
              draw(true);
            },
          },
          h("small", {}, "To"),
          h("strong", {}, w.toward),
        ),
      ),
    );
  };

  const draw = (force = false) => {
    const { w, ats } = state();
    const t = now();
    const picked = firstPick(ats, w.walk, t, tapped);
    // Redrawn only when a number on it changed, so a tap never lands on a button being replaced.
    const sign = JSON.stringify([w.toward, w.stop.id, picked, ats, ats.map((a) => Math.round((a - t) / 60))]);
    if (!force && sign === drawn) return;
    drawn = sign;
    const hadFocus = times.contains(document.activeElement);

    stops.replaceChildren(
      x.pickStop && w.stop.id
        ? h(
            "button",
            {
              type: "button",
              class: "ls-stop-btn",
              onclick: () => {
                close();
                x.pickStop?.(w.stop);
              },
            },
            icon("pin", 18),
            h("span", {}, h("strong", {}, w.stop.name), h("small", {}, "See everything here")),
          )
        : h("span", { class: "ls-stop-btn" }, icon("pin", 18), h("strong", {}, w.stop.name)),
      walkThere(w.stop.name, w.stop.lat, w.stop.lon, w.walk || null, close),
    );

    times.replaceChildren(
      ...ats.map((at) => {
        const mins = Math.round((at - t) / 60);
        const missed = leaveFor(at, w.walk, t).state === "missed";
        return h(
          "button",
          {
            type: "button",
            class: `ls-time${missed ? " is-missed" : ""}`,
            "aria-pressed": String(at === picked),
            onclick: () => {
              tapped = at;
              haptic();
              draw(true);
            },
          },
          h("strong", {}, mins <= 0 ? "Now" : mins >= HOUR ? clockTime(at) : `${mins} min`),
          h("small", {}, mins >= HOUR ? (w.live ? "live" : "timetable") : clockTime(at)),
        );
      }),
    );
    if (hadFocus) times.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();

    if (picked === undefined) {
      leave.replaceChildren(
        h(
          "p",
          {},
          w.every
            ? `Comes about every ${w.every} min. There are no exact times for this stop right now.`
            : "No times for this stop right now.",
        ),
      );
      return;
    }
    const plan = leaveFor(picked, w.walk, t);
    const words = !w.walk
      ? `Be there by ${clockTime(picked)}`
      : plan.state === "later"
        ? `Leave by ${clockTime(plan.leave)}`
        : plan.state === "now"
          ? "Leave now"
          : "Too soon to walk there";
    leave.className = `ls-leave is-${plan.state}`;
    leave.replaceChildren(
      h(
        "div",
        {},
        h("strong", {}, words),
        h(
          "small",
          {},
          w.walk ? `${w.walk} min walk · ` : "",
          `${noun} at ${clockTime(picked)} · `,
          w.live ? "live" : "timetable",
          w.live ? liveIcon() : null,
        ),
      ),
      ...[w.walk ? remindButton(plan.leave, `the ${routeLabel(line.route)} at ${w.stop.name}`) : null].filter(
        (b) => b !== null,
      ),
    );
  };

  const go = (side: TripSide) => {
    const { w } = state();
    close();
    (x.plan ?? planWith)(w.stop, side);
  };
  const tag = line.bus
    ? h("span", { class: "near-bus", "aria-hidden": "true" }, routeLabel(line.route))
    : h("span", { "aria-hidden": "true" }, bullet(line.route, "lg"));
  const bad = x.status && x.status.severity > 0 ? x.status : null;
  body.append(
    h(
      "div",
      { class: "sheet-top" },
      h("div", { class: "ls-title" }, tag, h("strong", { class: "sheet-title" }, title)),
      h("button", { type: "button", class: "ls-close", "aria-label": "Close", onclick: () => close() }, "✕"),
    ),
    ways,
    stops,
    times,
    leave,
    ...(bad
      ? [
          h(
            "details",
            { class: `ls-alerts sev-${severityClass(bad.severity)}` },
            h("summary", {}, icon("alert", 16), bad.status),
            h("div", { class: "alert-list" }, bad.alerts.map(alertCard)),
          ),
        ]
      : []),
  );
  const sheet = h(
    "div",
    { class: "sheet line-sheet", role: "dialog", "aria-modal": "true", "aria-label": title },
    body,
    h(
      "div",
      { class: "sheet-actions" },
      h("button", { type: "button", class: "btn btn-ghost", onclick: () => go("from") }, "Start here"),
      h("button", { type: "button", class: "btn btn-primary", onclick: () => go("to") }, "Go here"),
    ),
  );
  sheet.style.setProperty("--c", line.color);
  sheet.style.setProperty("--ct", line.textColor);
  const before = document.activeElement as HTMLElement | null;
  const backdrop = h("div", { class: "sheet-backdrop", onclick: () => close() }, sheet);
  sheet.addEventListener("click", (e) => e.stopPropagation());
  // First in line for Escape, so it closes this and not the map underneath too.
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopImmediatePropagation();
    close();
  };
  const timer = window.setInterval(() => draw(), 5000);
  const close = () => {
    clearInterval(timer);
    backdrop.remove();
    window.removeEventListener("keydown", onKey, true);
    if (before?.isConnected) before.focus({ preventScroll: true });
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("hashchange", close, { once: true });
  drawWays();
  draw(true);
  document.body.append(backdrop);
  sheet.querySelector<HTMLButtonElement>(".ls-close")?.focus({ preventScroll: true });
  haptic();
}

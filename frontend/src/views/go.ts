// GO mode: follow a trip step by step while you ride. One big instruction at a time
// ("Walk to Bedford Av", "Board the L", "3 stops to go · next: 1 Av", "Get off at the
// next stop"), with a buzz and a notification one stop before yours.
//
// Where you are comes from two sources. Above ground, GPS says which station you're
// near. Underground GPS doesn't work, so on a train the app counts stops by the clock
// from when you boarded, using the timetable's minutes between stops; a GPS fix at a
// later stop (an outdoor stretch, or Wi-Fi in a station) moves it forward.
//
// The screen stays on while GO is open (Wake Lock), because phones stop running web
// pages in the background, so an alert can't fire with the app closed.

import { type RideAlert, cancelReminder, cancelRideAlerts, scheduleRideAlerts } from "../remind";
import { isNativeApp } from "../push";
import { type PlanOption, type PlanResponse, type PlanStep, type PlanStop, type TripEnd, api } from "../api";
import { carTip } from "../boarding";
import { bullet, isElsewhere, isLirr, routeColor, routeLabel, vehicleOf } from "../bullets";
import { h } from "../dom";
import { clockTime, entranceText, minutesLabel } from "../format";
import { haptic } from "../native";
import { distanceM } from "../offline/planner";
import { type LiveFix, watchLocation } from "../locate";
import { type Motion, type MotionFix, addFix, hasBoarded, hasLeft, motionOf, mph, walkMinutes } from "../motion";
import { liveIcon } from "./departures";
import { turnText } from "../turns";
import { goMap } from "./routemap";
import { icon } from "../icons";
import { type CameWhen, rememberRide } from "../ontime";
import { type LegTimes, projectLegs, timeline, timesFor } from "./gotimeline";
import { compassPoint, distanceLabel } from "./compass";
import { skyline } from "./skyline";
import { applyPrefs } from "./tripprefs";
import {
  type ChangeAt,
  type Trouble,
  betterWay,
  changeAt,
  findTrouble,
  isLate,
  joinTrip,
  ridesAhead,
} from "../reroute";

const NEAR_M = 150; // this close to a station counts as being at it
const TICK_MS = 5000;
const LEAVE_TRAIN_S = 60; // after the last stop, move on to the next step this much later
const TIMES_MS = 30_000; // how often to ask for live departures of the rides ahead
const SAME_TRAIN_S = 240; // a live time this close to the one you wait for is that same train
const FAR_WALK_M = 5000; // further off than this, you planned it from somewhere else
const CHECK_MS = 60_000; // how often to ask if the rest of the trip still runs
const BOARD_GRACE_S = 120; // a train due "now" still has to be boarded: wait this long for a tap

export interface GoLeg {
  kind: "walk" | "ride";
  step: PlanStep;
  start: number; // planned unix seconds: the walk starts, or the train leaves
  end: number;
  target: PlanStop | null; // walks: where you're walking to (null: the end of the trip)
}

/** Each step with its planned times, from the plan's departure. */
export function goLegs(plan: PlanResponse, option: PlanOption, destination?: TripEnd): GoLeg[] {
  const legs: GoLeg[] = [];
  let t = plan.generated_at;
  option.steps.forEach((step, i) => {
    if (step.kind === "walk") {
      const next = option.steps.slice(i + 1).find((s) => s.kind === "ride");
      const end = destination && typeof destination !== "string" ? destination : null;
      const station = next?.stops[0];
      // Walking to a station: aim for its entrance nearest to you when the plan has one.
      const door = step.entrance && step.to_id ? step.entrance : null;
      const target = station
        ? door
          ? { ...station, lat: door.lat, lon: door.lon }
          : station
        : end
          ? { id: "", name: plan.to_name, lat: end.lat, lon: end.lon, offset_s: 0 }
          : null;
      legs.push({ kind: "walk", step, start: t, end: t + step.minutes * 60, target });
      t += step.minutes * 60;
      return;
    }
    const depart = step.departs_at ?? t + step.wait_minutes * 60;
    const end = depart + rideSeconds(step);
    legs.push({ kind: "ride", step, start: depart, end, target: step.stops[step.stops.length - 1] ?? null });
    t = end;
  });
  return legs;
}

/** Seconds after the train leaves the first stop that it reaches each stop. */
function offsets(step: PlanStep): number[] {
  const n = step.stops.length;
  if (step.stops.some((s) => s.offset_s > 0)) return step.stops.map((s) => s.offset_s);
  return step.stops.map((_, i) => Math.round((step.minutes * 60 * i) / Math.max(1, n - 1)));
}

const rideSeconds = (step: PlanStep) => {
  const o = offsets(step);
  return o[o.length - 1] || step.minutes * 60;
};

export interface GoState {
  leg: number;
  boardedAt: number | null; // ride legs: when you got on (tapped, or the planned time)
  waitUntil: number; // ride legs: assume you're on board from this time
}

export interface GoView {
  leg: GoLeg;
  phase: "walk" | "wait" | "ride" | "arrived";
  stopIndex: number; // ride: the last stop the train has reached
  stopsLeft: number; // ride: stops until yours
  nextStop: PlanStop | null;
}

/**
 * Where you are on the trip now. `near` is the station id GPS puts you at, if any; on a
 * train it only ever moves the count forward (a fix can't be trusted to move it back).
 */
export function goView(legs: GoLeg[], state: GoState, now: number, near?: string): GoView {
  const leg = legs[Math.min(state.leg, legs.length - 1)] as GoLeg;
  if (state.leg >= legs.length) return { leg, phase: "arrived", stopIndex: 0, stopsLeft: 0, nextStop: null };
  if (leg.kind === "walk") return { leg, phase: "walk", stopIndex: 0, stopsLeft: 0, nextStop: leg.target };
  const stops = leg.step.stops;
  const boarded = state.boardedAt ?? (now >= state.waitUntil + BOARD_GRACE_S ? state.waitUntil : null);
  if (boarded === null)
    return { leg, phase: "wait", stopIndex: 0, stopsLeft: stops.length - 1, nextStop: stops[1] ?? null };
  const elapsed = now - boarded;
  let index = 0;
  offsets(leg.step).forEach((o, i) => {
    if (o <= elapsed) index = i;
  });
  const seen = near ? stops.findIndex((s) => s.id === near) : -1;
  if (seen > index) index = seen;
  const stopsLeft = stops.length - 1 - index;
  return { leg, phase: "ride", stopIndex: index, stopsLeft, nextStop: stops[index + 1] ?? null };
}

/**
 * When you'll get there, from how far off plan you are now. Walking slower than planned,
 * waiting for a later train, or boarding late pushes it back; an earlier train pulls it in.
 * Later steps are assumed to take their planned time (a simple, honest estimate).
 */
export function goEta(legs: GoLeg[], state: GoState, view: GoView, now: number): number {
  const last = legs[legs.length - 1];
  if (!last) return now;
  if (view.phase === "arrived") return now;
  return last.end + goDelay(state, view, now);
}

/** Seconds the step you're on is running behind its plan (negative: ahead). */
export function goDelay(state: GoState, view: GoView, now: number): number {
  const leg = view.leg;
  return view.phase === "walk"
    ? Math.max(0, now - leg.end)
    : view.phase === "wait"
      ? Math.max(state.waitUntil, now - BOARD_GRACE_S) - leg.start
      : (state.boardedAt ?? state.waitUntil) - leg.start;
}

/** One piece of the progress bar, in planned seconds. */
export interface GoSegment {
  kind: "walk" | "wait" | "ride";
  start: number;
  end: number;
  leg: number;
}

/** The trip as pieces: each walk and ride, with the wait before a ride as its own piece. */
export function goSegments(legs: GoLeg[]): GoSegment[] {
  const out: GoSegment[] = [];
  legs.forEach((leg, i) => {
    const before = i > 0 ? (legs[i - 1]?.end ?? leg.start) : leg.start - leg.step.wait_minutes * 60;
    if (leg.kind === "ride" && leg.start > before) out.push({ kind: "wait", start: before, end: leg.start, leg: i });
    out.push({ kind: leg.kind, start: leg.start, end: leg.end, leg: i });
  });
  return out;
}

/** How far along the trip you are, 0 to 1, on the same planned-time scale as the bar. */
export function goPosition(legs: GoLeg[], view: GoView, state: GoState, now: number): number {
  const segments = goSegments(legs);
  const first = segments[0];
  const last = segments[segments.length - 1];
  if (!first || !last) return 0;
  if (view.phase === "arrived") return 1;
  const leg = view.leg;
  let at: number;
  if (view.phase === "walk") {
    // Never past the end of the walk until you're there.
    const span = leg.end - leg.start;
    const done = span > 0 ? Math.min(0.9, Math.max(0, (now - leg.start) / span)) : 0;
    at = leg.start + done * span;
  } else if (view.phase === "wait") {
    at = segments.find((s) => s.leg === state.leg)?.start ?? leg.start; // on the platform
  } else {
    const n = Math.max(1, leg.step.stops.length - 1);
    at = leg.start + (view.stopIndex / n) * (leg.end - leg.start);
  }
  const total = last.end - first.start;
  return total > 0 ? Math.min(1, Math.max(0, (at - first.start) / total)) : 0;
}

/** The trains you could catch, from the plan's list: times, and which one you're on. */
export function departureChoices(
  step: PlanStep,
  generatedAt: number,
  chosen: number,
  now: number,
): { at: number; missed: boolean; picked: boolean }[] {
  return choicesFrom(planTimes(step, generatedAt), chosen, now);
}

/** The departures the plan itself knew about, in unix seconds. */
const planTimes = (step: PlanStep, generatedAt: number) =>
  [...new Set(step.next_trains)].sort((a, b) => a - b).map((m) => generatedAt + m * 60);

function choicesFrom(times: number[], chosen: number, now: number): ReturnType<typeof departureChoices> {
  if (!times.length) return [];
  const closest = times.reduce((best, t) => (Math.abs(t - chosen) < Math.abs(best - chosen) ? t : best));
  return times.slice(0, 5).map((at) => ({ at, missed: at < now - 30, picked: at === closest }));
}

/** The station GPS puts you at, among the ones this leg cares about. */
export function nearStop(leg: GoLeg, lat: number, lon: number): PlanStop | null {
  const candidates = leg.kind === "ride" ? leg.step.stops : leg.target ? [leg.target] : [];
  let best: PlanStop | null = null;
  let bestM = NEAR_M;
  for (const s of candidates) {
    const d = distanceM(lat, lon, s.lat, s.lon);
    if (d <= bestM) {
      best = s;
      bestM = d;
    }
  }
  return best;
}

/** A buzz, a notification if they're allowed, and the text on screen does the rest. */
async function alertRider(title: string, body: string): Promise<void> {
  haptic("success");
  navigator.vibrate?.([250, 120, 250]);
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) await reg.showNotification(title, { body, tag: "go-mode" });
      else new Notification(title, { body, tag: "go-mode" });
    }
  } catch {
    /* the on-screen alert is enough */
  }
}

const lineName = (step: PlanStep) =>
  isLirr(step.route ?? "")
    ? `LIRR ${step.route_name ?? ""}`.trim()
    : step.mode === "bus"
      ? `${step.agency === "NICE" ? "NICE " : ""}${step.route ?? ""} bus`
      : `${routeLabel(step.route ?? "")} ${vehicleOf(step.route ?? "")}`;

/** What happened, in as few words as will do. */
function troubleTitle(trouble: Trouble, legs: GoLeg[]): string {
  const step = legs[trouble.leg]?.step;
  if (!step || trouble.kind === "late") return "There's a faster way from here";
  const line = lineName(step);
  if (trouble.kind === "delays") return `Delays on the ${line}`;
  const stop = step.stops[trouble.stop]?.name ?? "";
  if (trouble.kind === "skips") return `The ${line} is skipping ${stop}`;
  return trouble.stop === 0 ? `No ${line}s from ${stop}` : `The ${line} only goes as far as ${stop}`;
}

/** Where the new way begins, if you're on a train now. */
function newWayText(change: ChangeAt, legs: GoLeg[], state: GoState, view: GoView, way: PlanOption): string {
  const first = way.steps.find((s) => s.kind === "ride");
  const take = first ? `take the ${lineName(first)}` : "walk";
  const from = first?.stops[0]?.name;
  if (change.keep === null) return `From here, ${take}${from ? ` from ${from}` : ""}.`;
  const stop = legs[state.leg]?.step.stops[change.keep]?.name ?? "your stop";
  return `${change.keep <= view.stopIndex ? "Get off at" : "Stay on until"} ${stop}, then ${take}.`;
}

/** Our mark for a trip under way: a little train in the line's color. Its windows run while
 * you're moving. */
const trainMark = () => h("span", { class: "go-train", "aria-hidden": "true" }, h("i", {}), h("i", {}), h("i", {}));

/** Open GO for one trip option. `onMap` opens it (or the way you changed to) on the map. */
export function startGo(
  plan: PlanResponse,
  option: PlanOption,
  destination: TripEnd,
  onMap?: (option: PlanOption) => void,
  resume?: { boardedAt?: number | null; from?: { lat: number; lon: number } }, // a new way taken mid-trip: you may already be on its first train; where you are, if we just asked
): void {
  const legs = goLegs(plan, option, destination);
  if (!legs.length) return;
  void cancelReminder(); // you're on your way: no "time to leave" now
  // iOS asks for the compass only from a tap, and this runs from the GO tap.
  const orient = (window as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } })
    .DeviceOrientationEvent;
  void orient?.requestPermission?.().catch(() => undefined);
  document.querySelector(".go")?.dispatchEvent(new Event("go-end")); // one trip at a time
  const now = () => Math.floor(Date.now() / 1000);
  const state: GoState = { leg: 0, boardedAt: resume?.boardedAt ?? null, waitUntil: legs[0]?.start ?? now() };
  let near: string | undefined;
  const alerted = new Set<string>();
  // Departures of each ride still ahead: the plan's, then live ones as they come in.
  const times = new Map<number, LegTimes>();
  legs.forEach((leg, i) => {
    if (leg.kind === "ride" && leg.step.next_trains.length)
      times.set(i, { at: planTimes(leg.step, plan.generated_at), live: leg.step.live });
  });
  const picks = new Map<number, number>(); // rides you chose a departure for yourself
  const openStops = new Set<number>();

  // The top: when you'll get there, and a bar of the whole trip with you on it.
  const etaTime = h("strong", { class: "go-eta-time" });
  const etaState = h("span", { class: "go-eta-state" });
  const etaLeft = h("span", { class: "go-eta-left" });
  const puck = h("span", { class: "go-puck", "aria-hidden": "true" });
  const bar = h("div", { class: "go-bar", "aria-hidden": "true" });
  const segments = goSegments(legs);
  const total = Math.max(1, (segments[segments.length - 1]?.end ?? 1) - (segments[0]?.start ?? 0));
  for (const seg of segments) {
    const piece = h("span", { class: `go-seg go-seg-${seg.kind}` });
    piece.style.flexGrow = String(Math.max(0.04, (seg.end - seg.start) / total));
    const leg = legs[seg.leg];
    if (seg.kind === "ride" && leg)
      piece.style.setProperty("--seg", leg.step.color ?? routeColor(leg.step.route ?? ""));
    bar.append(piece);
  }
  bar.append(puck);

  // What the phone says you're doing: walking, standing still, riding.
  const motionText = h("span", {});
  const motionChip = h(
    "p",
    { class: "go-motion", hidden: true },
    h("span", { class: "go-motion-dot", "aria-hidden": "true" }),
    motionText,
  );
  const instruction = h("h2", { class: "go-title", "aria-live": "polite" });
  // On a walk: the next turn, and how far it is.
  const turnBox = h("div", { class: "go-turn", hidden: true, "aria-live": "polite" });
  const detail = h("p", { class: "go-detail" });
  const picker = h("div", { class: "go-picker", role: "group", "aria-label": "Pick your train" });
  const unchecked = h(
    "p",
    { class: "go-unchecked", hidden: true },
    "Can't check for closures right now: the MTA's alerts aren't loading.",
  );
  const notice = h("section", { class: "go-notice", "aria-live": "polite", hidden: true });
  const progress = h("ol", { class: "go-stops", "aria-label": "Stops on this train" });
  const action = h("button", { type: "button", class: "btn btn-primary go-action" });
  const ask = h("div", { class: "go-ask", hidden: true });
  const nextHead = h("h3", { class: "go-subhead" }, "Coming up");
  const upcoming = h("ol", { class: "go-next", "aria-label": "Next steps" });
  const tipBox = h("p", { class: "go-tip" });
  const actions = h("div", { class: "go-actions" }, action);
  const card = h(
    "section",
    { class: "go-card" },
    motionChip,
    instruction,
    detail,
    tipBox,
    picker,
    ask,
    progress,
    actions,
  );
  const end = h("button", { type: "button", class: "go-icon go-end", "aria-label": "End trip" }, "✕");
  const minimize = h("button", { type: "button", class: "go-icon", "aria-label": "Minimize trip" }, "⌄");
  // Let someone know when you'll be there: text only, never your location.
  let shareText = "";
  const share = h(
    "button",
    { type: "button", class: "go-icon", "aria-label": "Share arrival time" },
    icon("share", 18),
  );
  share.addEventListener("click", () => {
    haptic();
    if (navigator.share) void navigator.share({ text: shareText }).catch(() => undefined);
    else void navigator.clipboard?.writeText(shareText);
  });
  const mapBtn = onMap
    ? h("button", { type: "button", class: "go-icon", "aria-label": "Show trip on map" }, icon("map", 18))
    : null;
  // A live map: you, the trip, and the street route to wherever you're walking.
  const life = new AbortController();
  const mapBox = h("div", { class: "go-map", "aria-hidden": "true" });
  const liveMap = goMap(mapBox, option, destination, life.signal, () => draw());
  let mapLeg = -1;
  let here: LiveFix | null = resume?.from ? { ...resume.from, speed: null, heading: null, accuracy: null } : null;
  if (here) liveMap.me(here);
  let track: MotionFix[] = [];
  const motion = (): Motion => motionOf(track, Date.now());
  let shownStop = -1; // the stop the list last scrolled to (reset for each train)
  const panel = h(
    "div",
    { class: "go", role: "dialog", "aria-modal": "true", "aria-label": "Trip in progress" },
    h(
      "header",
      { class: "go-head" },
      trainMark(),
      h("span", { class: "go-to" }, plan.to_name),
      h("span", { class: "go-tools" }, share, mapBtn, minimize, end),
    ),
    h(
      "section",
      { class: "go-eta" },
      h("span", { class: "go-eta-label" }, "Arrive"),
      etaTime,
      h("span", { class: "go-eta-side" }, etaState, etaLeft),
      bar,
    ),
    unchecked,
    notice,
    turnBox,
    mapBox,
    card,
    nextHead,
    upcoming,
    h("p", { class: "muted small go-note" }, "Keep the app open: it buzzes one stop before yours."),
  );

  // Minimized, the trip rides along as a pill on every screen. Tap it to come back.
  const pillText = h("span", { class: "go-pill-text" });
  const pillEta = h("span", { class: "go-pill-eta" });
  const pillFill = h("span", { class: "go-pill-fill" });
  const pill = h(
    "button",
    { type: "button", class: "go-pill", "aria-label": "Open trip in progress", hidden: true },
    trainMark(),
    h("span", { class: "go-pill-main" }, pillText, pillEta),
    h("span", { class: "go-pill-track", "aria-hidden": "true" }, pillFill),
  );
  const setMinimized = (on: boolean) => {
    panel.hidden = on;
    pill.hidden = !on;
    document.body.classList.toggle("go-open", !on);
    if (!on) action.focus();
  };
  minimize.addEventListener("click", () => setMinimized(true));
  pill.addEventListener("click", () => setMinimized(false));
  mapBtn?.addEventListener("click", () => {
    setMinimized(true);
    onMap?.(option);
  });

  const advance = () => {
    state.leg += 1;
    state.boardedAt = null;
    near = undefined;
    const next = legs[state.leg];
    if (next) {
      const t = now();
      const picked = picks.get(state.leg);
      // The one you picked, else the first that hasn't left yet, else the plan's.
      state.waitUntil =
        picked !== undefined && picked > t
          ? picked
          : (times.get(state.leg)?.at.find((at) => at >= t) ?? Math.max(next.start, t));
    }
    haptic();
    draw();
    void refreshTimes();
  };

  // Re-plan the locked-phone alerts whenever the ride's timing changes.
  let alertsFor = "";
  const planRideAlerts = () => {
    const leg = legs[state.leg];
    const key = leg?.kind === "ride" ? `${state.leg}:${state.boardedAt ?? state.waitUntil}` : "";
    if (key === alertsFor) return;
    alertsFor = key;
    if (!leg || leg.kind !== "ride") return void cancelRideAlerts();
    const o = offsets(leg.step);
    const board = state.boardedAt ?? state.waitUntil;
    const stop = leg.target?.name ?? "";
    const alerts: RideAlert[] = [
      { at: board + (o[o.length - 1] ?? 0) - 20, title: `Get off now: ${stop}`, body: "This is your stop." },
    ];
    if (o.length > 2)
      alerts.unshift({ at: board + (o[o.length - 2] ?? 0) + 20, title: "Your stop is next", body: stop });
    void scheduleRideAlerts(alerts);
  };

  const drawMotion = (view: GoView) => {
    const { kind, mps } = motion();
    const text =
      view.phase === "arrived"
        ? ""
        : kind === "riding"
          ? `Moving · ${mph(mps)}`
          : kind === "walking"
            ? view.phase === "ride"
              ? "Moving slowly"
              : "You're walking"
            : kind === "still"
              ? view.phase === "ride"
                ? "Stopped"
                : "Standing still"
              : view.phase === "ride"
                ? "No fresh GPS: counting stops by the clock"
                : "";
    const going = kind === "walking" || kind === "riding";
    panel.classList.toggle("is-moving", going);
    pill.classList.toggle("is-moving", going);
    motionChip.hidden = !text;
    motionChip.dataset.kind = kind;
    if (motionText.textContent !== text) motionText.textContent = text;
  };

  /** Meters left on this walk from where you really are, or null when that isn't known. */
  const walkLeft = (leg: GoLeg): number | null => {
    const goal = leg.target ?? (typeof destination === "string" ? null : destination);
    const path = liveMap.walk();
    if (path) return path.left;
    // Streets aren't straight: x1.3.
    return here && goal ? distanceM(here.lat, here.lon, goal.lat, goal.lon) * 1.3 : null;
  };

  const drawTurn = (view: GoView) => {
    const path = view.phase === "walk" ? liveMap.walk() : null;
    turnBox.hidden = !path;
    if (!path) return;
    const { next, on } = path;
    const arrow = h("span", { class: "go-turn-arrow", "aria-hidden": "true" }, icon("up", 30));
    arrow.style.transform = `rotate(${next ? Math.round(next.by) : 0}deg)`;
    const far = path.in < 15 ? "Now" : distanceLabel(path.in);
    const title = next ? turnText(next) : on.street ? `Stay on ${on.street}` : "Straight on";
    const small = next
      ? on.street
        ? `You're on ${on.street}`
        : `Head ${compassPoint(on.heading)}`
      : `${view.leg.target?.name ?? plan.to_name} is ahead`;
    const sign = `${title}|${far}|${small}`;
    if (turnBox.dataset.sign === sign) return; // read aloud only when it changes
    turnBox.dataset.sign = sign;
    turnBox.replaceChildren(
      arrow,
      h("span", { class: "go-turn-far" }, far),
      h("strong", {}, title),
      h("small", {}, small),
    );
  };

  const draw = () => {
    const t = now();
    planRideAlerts();
    const view = goView(legs, state, t, near);
    drawMotion(view);
    const step = view.leg.step;
    if (mapLeg !== state.leg) {
      mapLeg = state.leg;
      shownStop = -1;
      const leg = view.leg;
      // The last walk goes to the place itself, when it's a place and not a station.
      const goal = leg.target ?? (typeof destination === "string" ? null : destination);
      // The map is a bonus: if it trips over bad data, the guide carries on without it.
      try {
        liveMap.focus(leg.kind, leg.kind === "ride" ? leg.step.stops : goal ? [goal] : [], goal);
      } catch {
        /* keep guiding */
      }
    }
    const color = step.color ?? routeColor(step.route ?? "");
    const lineColor = view.leg.kind === "ride" && view.phase !== "arrived" ? color : "var(--accent)";
    panel.style.setProperty("--line", lineColor);
    pill.style.setProperty("--line", lineColor);
    progress.replaceChildren();
    progress.hidden = true;
    picker.replaceChildren();
    picker.hidden = true;
    // On a train, where to stand so the transfer or exit is right there (boarding.ts).
    const tip =
      view.leg.kind === "ride" && view.phase !== "arrived" && view.stopsLeft > 0 ? carTip(option, state.leg) : null;
    tipBox.replaceChildren(...(tip ? [tip] : []));
    tipBox.hidden = !tip;
    card.classList.remove("go-soon", "go-now", "go-done");
    if (view.phase !== "arrived") card.querySelector(".skyline")?.remove();
    action.hidden = false;

    // Arrival, and how it compares to the plan.
    // This step's end, then every ride after it on the next departure you can make.
    // On a walk, from where you are now at your own pace: stand still and the arrival slips.
    const walkM = view.phase === "walk" ? walkLeft(view.leg) : null;
    const stepEnd =
      walkM !== null && walkM < FAR_WALK_M
        ? t + walkMinutes(walkM, motion()) * 60
        : view.leg.end + goDelay(state, view, t);
    const spans = view.phase === "arrived" ? [] : projectLegs(legs, state.leg, stepEnd, times, picks);
    const eta = view.phase === "arrived" ? t : (spans[spans.length - 1]?.end ?? stepEnd);
    const late = Math.round((eta - (legs[legs.length - 1]?.end ?? eta)) / 60); // vs. the plan GO started with
    lastEta = eta;
    // Advice about a part of the trip you've finished goes away; the next check has fresh advice.
    if (!notice.hidden && !noticeHolds()) notice.hidden = true;
    etaTime.textContent = clockTime(eta);
    shareText =
      view.phase === "arrived"
        ? `I made it to ${plan.to_name}.`
        : `On my way to ${plan.to_name}. I should get there around ${clockTime(eta)}.`;
    etaState.textContent =
      view.phase === "arrived" ? "Arrived" : late > 0 ? `+${late} min` : late < 0 ? `${-late} min early` : "On time";
    etaState.className = `go-eta-state ${late > 1 ? "is-late" : "is-ok"}`;
    const left = Math.max(0, Math.round((eta - t) / 60));
    etaLeft.textContent = view.phase === "arrived" ? "" : left ? `${minutesLabel(left)} left` : "Almost there";
    const pos = goPosition(legs, view, state, t);
    puck.style.left = `${(pos * 100).toFixed(2)}%`;
    pillFill.style.width = `${(pos * 100).toFixed(2)}%`;
    pillEta.textContent =
      view.phase === "arrived"
        ? plan.to_name
        : `Arrive ${clockTime(eta)} · ${left ? `${minutesLabel(left)} left` : "almost there"}`;
    drawAsk(view.phase === "ride" && view.stopsLeft > 0);

    drawTurn(view);
    if (view.phase !== "walk") {
      panel.classList.remove("go-walking");
    }
    if (view.phase === "arrived") {
      card.classList.add("go-done");
      // Drawn once: this runs every second, and the train should pull in only the first time.
      if (!card.querySelector(".skyline")) {
        const last = [...legs].reverse().find((l) => l.kind === "ride");
        card.prepend(skyline("arrived", last?.step.route ? routeColor(last.step.route) : "#93abff"));
      }
      instruction.textContent = "You've arrived";
      detail.textContent = `${plan.to_name} · ${clockTime(t)}`;
      pillText.textContent = "You've arrived";
      action.textContent = "Done";
      action.onclick = close;
    } else if (view.phase === "walk") {
      panel.classList.add("go-walking");
      const last = state.leg === legs.length - 1;
      const to = view.leg.target?.name ?? plan.to_name;
      const isBus = legs[state.leg + 1]?.step.mode === "bus";
      const elsewhere = isElsewhere(legs[state.leg + 1]?.step.route ?? ""); // their names often say "Station" or "Pier"
      instruction.textContent = last
        ? `Walk to ${to}`
        : isBus
          ? `Walk to the ${to} stop`
          : elsewhere
            ? `Walk to ${to}`
            : `Walk to ${to} station`;
      pillText.replaceChildren(icon("walk", 14), ` Walk to ${to}`);
      // How far, from where you are now when GPS has you; else the planned minutes.
      // How far and how long from where you are right now, at the pace you're walking; the
      // planned minutes until GPS has you.
      const meters = walkM;
      const away = meters === null ? "—" : distanceLabel(meters);
      const mins = meters === null ? step.minutes : walkMinutes(meters, motion());
      const stat = (value: string, label: string) =>
        h("span", { class: "go-stat" }, h("strong", {}, value), h("small", {}, label));
      detail.replaceChildren(
        h(
          "span",
          { class: "go-walk-stats" },
          stat(away, "to go"),
          stat(mins ? minutesLabel(mins) : "Here", "walking"),
          stat(clockTime(t + mins * 60), "you get there"),
        ),
        step.entrance ? h("span", { class: "go-entrance" }, entranceText(step.entrance, !step.to_id)) : "",
      );
      // A very long walk: say so, quietly.
      tipBox.replaceChildren(
        h("span", { class: "go-long-walk" }, icon("walk", 14), " A long walk. A ride may be faster for this part."),
      );
      tipBox.hidden = mins < 30;
      action.textContent = last ? "I've arrived" : isBus ? "I'm at the stop" : "I'm at the station";
      action.onclick = advance;
      if (near && view.leg.target && near === view.leg.target.id && !last) return advance(); // which draws the next step itself
    } else {
      const stops = step.stops;
      const alight = stops[stops.length - 1];
      instruction.replaceChildren(bullet(step.route ?? "", "md"), " ");
      if (view.phase === "wait") {
        const due = Math.max(0, Math.round((state.waitUntil - t) / 60));
        instruction.append(`Board the ${lineName(step)}`);
        pillText.replaceChildren(bullet(step.route ?? "", "sm"), due ? ` in ${minutesLabel(due)}` : " leaving now");
        detail.textContent = `${step.toward && step.toward !== alight?.name ? `Toward ${step.toward} · ` : ""}${stops.length - 1} stop${stops.length > 2 ? "s" : ""} to ${alight?.name ?? ""}`;
        // Missed it, or want a later one? Pick the train; the arrival time follows.
        const known = times.get(state.leg);
        const choices = choicesFrom(known?.at ?? [], state.waitUntil, t);
        if (choices.length > 1) {
          picker.hidden = false;
          if (known?.live) picker.append(h("span", { class: "go-picker-live", title: "Live times" }, liveIcon()));
          for (const c of choices) {
            const mins = Math.round((c.at - t) / 60);
            picker.append(
              h(
                "button",
                {
                  type: "button",
                  class: `go-choice${c.picked ? " is-picked" : ""}${c.missed ? " is-missed" : ""}`,
                  "aria-pressed": String(c.picked),
                  disabled: c.missed,
                  onclick: () => {
                    state.waitUntil = c.at;
                    picks.set(state.leg, c.at);
                    haptic();
                    draw();
                  },
                },
                h("strong", {}, c.missed ? clockTime(c.at) : mins <= 0 ? "Now" : String(mins)),
                h("small", {}, c.missed ? "Missed" : mins <= 0 ? clockTime(c.at) : "min"),
              ),
            );
          }
        }
        action.textContent = `I'm on the ${vehicleOf(step.route ?? "")}`;
        action.onclick = () => {
          state.boardedAt = now();
          haptic();
          draw();
        };
      } else if (view.stopsLeft === 0) {
        card.classList.add("go-now");
        instruction.append(`Get off at ${alight?.name ?? "this stop"}`);
        pillText.textContent = `Get off now: ${alight?.name ?? ""}`;
        detail.textContent = state.leg < legs.length - 1 ? "Then follow the next step" : "";
        action.textContent = "Next";
        action.onclick = advance;
        notifyOnce(`${state.leg}:here`, `Get off now: ${alight?.name ?? ""}`, "This is your stop.");
        // Move on by itself shortly after, in case the phone is in a pocket.
        const boarded = state.boardedAt ?? state.waitUntil;
        if (t > boarded + rideSeconds(step) + LEAVE_TRAIN_S + 30) return advance();
      } else {
        const one = view.stopsLeft === 1;
        instruction.append(one ? "Your stop is next: get off at the next stop" : `${view.stopsLeft} stops to go`);
        pillText.replaceChildren(
          bullet(step.route ?? "", "sm"),
          one ? " Your stop is next" : ` Get off in ${view.stopsLeft} stops · ${alight?.name ?? ""}`,
        );
        detail.textContent = one
          ? (alight?.name ?? "")
          : `Next: ${view.nextStop?.name ?? ""} · get off at ${alight?.name ?? ""}`;
        action.textContent = "I got off";
        action.onclick = advance;
        if (one) {
          card.classList.add("go-soon");
          notifyOnce(`${state.leg}:next`, "Your stop is next", alight?.name ?? "");
        }
      }
      if (view.phase === "ride") {
        progress.hidden = false;
        stops.forEach((s, i) =>
          progress.append(
            h(
              "li",
              {
                class: [
                  i < view.stopIndex ? "past" : i === view.stopIndex ? "here" : "",
                  i === stops.length - 1 ? "yours" : "",
                ]
                  .filter(Boolean)
                  .join(" "),
              },
              h("span", { class: "go-dot", "aria-hidden": "true" }),
              h("span", {}, s.name),
            ),
          ),
        );
        // Keep the current stop in view inside the list only: scrolling the whole screen
        // every tick would move the buttons out from under your thumb.
        const hereRow = progress.querySelector<HTMLElement>(".here");
        if (hereRow && view.stopIndex !== shownStop) {
          shownStop = view.stopIndex;
          progress.scrollTop = Math.max(0, hereRow.offsetTop - progress.offsetTop - 40);
        }
      }
    }

    // Only redrawn when something in it changed: a redraw every few seconds would close what
    // you're reading and lose a tap halfway.
    const sign = JSON.stringify([state.leg, view.phase, spans, [...times], [...openStops], Math.floor(t / 60)]);
    if (sign !== drawnTimeline) {
      drawnTimeline = sign;
      const scrolled = [...upcoming.querySelectorAll(".gt-times")].map((el) => el.scrollLeft);
      upcoming.replaceChildren(
        ...(view.phase === "arrived"
          ? []
          : timeline({
              legs,
              current: state.leg,
              currentEnd: stepEnd,
              spans,
              times,
              to: plan.to_name,
              now: t,
              open: openStops,
              pick: (i, at) => {
                picks.set(i, at);
                draw();
              },
              toggle: draw,
            })),
      );
      upcoming.querySelectorAll(".gt-times").forEach((el, i) => (el.scrollLeft = scrolled[i] ?? 0));
      nextHead.hidden = view.phase === "arrived";
    }
    const marks = legs.flatMap((leg, i) => {
      const board = leg.step.stops[0];
      if (leg.kind !== "ride" || i < state.leg || !board) return [];
      const at = i === state.leg ? (state.boardedAt ?? state.waitUntil) : spans[i - state.leg - 1]?.start;
      return at === undefined
        ? []
        : [{ lat: board.lat, lon: board.lon, route: leg.step.route ?? "", text: clockTime(at) }];
    });
    const ride = legs.slice(state.leg).find((leg) => leg.kind === "ride") ?? null;
    const aboard = view.phase === "ride";
    try {
      liveMap.marks(marks);
      // Waiting, the buses coming to your stop; aboard, the ones coming to where you get off.
      const stop = aboard ? ride?.step.stops[ride.step.stops.length - 1] : ride?.step.stops[0];
      liveMap.bus(
        ride?.step.mode === "bus" && stop && !isElsewhere(ride.step.route ?? "")
          ? { stop: stop.id, route: ride.step.route ?? "" }
          : null,
      );
    } catch {
      /* keep guiding */
    }
  };
  let drawnTimeline = "";

  // After you board: did it come when we said? Your answers stay on this phone (ontime.ts).
  const answered = new Set<number>();
  const drawAsk = (riding: boolean) => {
    const route = legs[state.leg]?.step.route;
    const show = riding && !!route && state.boardedAt !== null && !answered.has(state.leg);
    if (ask.hidden === !show) return;
    ask.hidden = !show;
    if (!show || !route) return;
    const leg = state.leg;
    const done = (came: CameWhen | null) => {
      answered.add(leg);
      if (came) rememberRide(route, came);
      haptic();
      draw();
    };
    const answer = (text: string, came: CameWhen) =>
      h("button", { type: "button", class: "go-ask-btn", onclick: () => done(came) }, text);
    ask.replaceChildren(
      h(
        "div",
        { class: "go-ask-head" },
        h("strong", {}, "Was it on time?"),
        h("button", { type: "button", class: "go-ask-skip", onclick: () => done(null) }, "Skip"),
      ),
      h(
        "div",
        { class: "go-ask-row", role: "group", "aria-label": "Was it on time?" },
        answer("Earlier", "early"),
        answer("On time", "ok"),
        answer("Later", "late"),
      ),
      h("small", {}, "Only you see this. It stays on your phone."),
    );
  };

  // Live departures for the next two rides, every 30 s while you look.
  let asking = false;
  const refreshTimes = async () => {
    if (asking || document.visibilityState !== "visible") return;
    asking = true;
    const ahead = legs
      .map((leg, i) => ({ leg, i }))
      .filter(({ leg, i }) => leg.kind === "ride" && i >= state.leg && !(i === state.leg && state.boardedAt !== null))
      .slice(0, 2);
    await Promise.all(
      ahead.map(async ({ leg, i }) => {
        const id = leg.step.stops[0]?.id;
        if (!id) return;
        const found = await api
          .departures(id, life.signal, leg.step.stops.at(-1)?.id)
          .then((d) => timesFor(leg.step, d))
          .catch(() => null); // no signal: the plan's times stand
        if (!found) return;
        times.set(i, found);
        if (i !== state.leg || state.boardedAt !== null) return;
        // The train you're waiting for, at its latest live time.
        const same = found.at.reduce((best, at) =>
          Math.abs(at - state.waitUntil) < Math.abs(best - state.waitUntil) ? at : best,
        );
        if (Math.abs(same - state.waitUntil) <= SAME_TRAIN_S) state.waitUntil = same;
      }),
    );
    asking = false;
    if (!life.signal.aborted) draw();
  };
  const timesTimer = setInterval(() => void refreshTimes(), TIMES_MS);

  // Is the rest of the trip still running? If not, or if you're far behind, find another way.
  const knownAlerts = new Set(legs.flatMap((l) => l.step.alerts.map((a) => a.id)));
  const turnedDown = new Set<string>(); // trouble you chose to live with
  let lastEta = legs[legs.length - 1]?.end ?? now();
  const plannedEnd = lastEta;
  let checking = false;
  /** Are you still on the same part of the trip, and not past the stop to change at? */
  const still = (then: GoView, change?: ChangeAt | null): boolean => {
    const view = goView(legs, state, now(), near);
    return view.leg === then.leg && view.phase === then.phase && view.stopIndex <= (change?.keep ?? Infinity);
  };
  let noticeHolds = () => true;
  const checkTrip = async () => {
    const view = goView(legs, state, now(), near);
    if (checking || document.visibilityState !== "visible" || view.phase === "arrived") return;
    checking = true;
    try {
      const asked = ridesAhead(legs, state, view);
      const answer = asked.length
        ? await api.checkTrip(
            asked.map(({ route, direction, stops }) => ({ route, direction, stops })),
            life.signal,
          )
        : null;
      const trouble: Trouble | null =
        (answer && findTrouble(asked, answer.legs, knownAlerts)) ??
        (isLate(lastEta, plannedEnd) ? { kind: "late", leg: state.leg, stop: 0, alert: null } : null);
      unchecked.hidden = answer?.alerts_ok !== false;
      // You moved on while we were asking: this is about where you were.
      if (life.signal.aborted || !still(view)) return;
      if (!trouble) return void (notice.hidden = true);
      const key = `${trouble.kind}:${trouble.leg}:${trouble.alert?.id ?? ""}`;
      if (turnedDown.has(key)) return void (notice.hidden = true);
      const change = changeAt(legs, state, view, trouble, here, now());
      const fresh = change ? await api.plan(change.from, destination, life.signal, change.at).catch(() => null) : null;
      if (life.signal.aborted || !still(view, change)) return;
      const way =
        fresh && change ? betterWay(applyPrefs(fresh.options).options, legs, state, change, trouble, lastEta) : null;
      // Late with nothing better: the arrival time already says so.
      if (trouble.kind === "late" && !way) return void (notice.hidden = true);
      // The same news as a minute ago: leave it be, you may be about to tap it.
      const sign = `${key}|${way?.steps.map((s) => s.route).join()}|${way ? clockTime(way.arrive_at) : ""}`;
      if (!notice.hidden && notice.dataset.sign === sign) return;
      notice.dataset.sign = sign;
      const title = troubleTitle(trouble, legs);
      const dismiss = () => {
        turnedDown.add(key);
        notice.hidden = true;
        haptic();
      };
      notice.replaceChildren(
        h("h2", {}, title),
        trouble.alert ? h("p", { class: "go-notice-why" }, trouble.alert.header.split("\n")[0] ?? "") : "",
        way && fresh && change
          ? h(
              "div",
              { class: "go-notice-way" },
              h(
                "p",
                { class: "go-notice-lines" },
                ...way.steps.filter((s) => s.kind === "ride").map((s) => bullet(s.route ?? "", "sm")),
                h("strong", {}, `Arrive ${clockTime(way.arrive_at)}`),
              ),
              h("p", {}, newWayText(change, legs, state, view, way)),
              h(
                "div",
                { class: "go-notice-actions" },
                h(
                  "button",
                  {
                    type: "button",
                    class: "btn go-notice-yes",
                    onclick: () => {
                      haptic();
                      const next = joinTrip(fresh, way, legs, state, change);
                      startGo(next.plan, next.option, destination, onMap, { boardedAt: next.boardedAt });
                    },
                  },
                  "Go this way",
                ),
                h("button", { type: "button", class: "btn go-notice-no", onclick: dismiss }, "Keep my trip"),
              ),
            )
          : h(
              "div",
              { class: "go-notice-way" },
              h(
                "p",
                {},
                trouble.kind === "delays"
                  ? "Your trip is still the best way."
                  : "No other way found yet. Still looking.",
              ),
              h("button", { type: "button", class: "btn go-notice-no", onclick: dismiss }, "OK"),
            ),
      );
      notice.hidden = false;
      noticeHolds = () => still(view, change);
      notifyOnce(`trouble:${key}`, title, way ? `Another way gets you there at ${clockTime(way.arrive_at)}.` : "");
    } catch {
      /* no signal: the trip goes on as planned, and we ask again in a minute */
    } finally {
      checking = false;
    }
  };
  const checkTimer = setInterval(() => void checkTrip(), CHECK_MS);

  const notifyOnce = (key: string, title: string, body: string) => {
    if (alerted.has(key)) return;
    alerted.add(key);
    void alertRider(title, body);
  };

  // Keep the screen on and follow GPS while GO is open.
  let lock: { release(): Promise<void> } | null = null;
  const wake = () =>
    void (
      navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }
    ).wakeLock
      ?.request("screen")
      .then((l) => (lock = l))
      .catch(() => undefined);
  wake();
  const onVisible = () => document.visibilityState === "visible" && (wake(), draw(), void checkTrip());
  document.addEventListener("visibilitychange", onVisible);
  const stopWatch = watchLocation((p) => {
    const firstFix = !here;
    const before = motion().kind;
    here = p;
    track = addFix(track, { ...p, t: Date.now() });
    const move = motion();
    if (firstFix || move.kind !== before) draw(); // now the walk can say how far
    try {
      liveMap.me(p, move, goView(legs, state, now(), near).phase === "ride");
    } catch {
      /* keep guiding */
    }
    const leg = legs[state.leg];
    const phase = goView(legs, state, now(), near);
    // You got on without tapping: say so ourselves, from when you left the stop.
    if (leg?.kind === "ride" && phase.phase === "wait" && hasBoarded(leg.step.stops, p, move)) {
      const gone = distanceM(p.lat, p.lon, leg.step.stops[0]?.lat ?? p.lat, leg.step.stops[0]?.lon ?? p.lon);
      state.boardedAt = now() - Math.round(gone / move.mps);
      haptic();
      draw();
    }
    // And off again: on foot, away from your stop.
    if (leg?.kind === "ride" && phase.phase === "ride" && phase.stopsLeft === 0 && leg.target)
      if (hasLeft(leg.target, p, move)) return advance();
    const stop = leg ? nearStop(leg, p.lat, p.lon) : null;
    if (stop && stop.id !== near) {
      near = stop.id || undefined;
      draw();
    }
  }, 2000); // fresh fixes, so the dot keeps up with you
  const timer = setInterval(draw, TICK_MS);
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && !panel.hidden && setMinimized(true);
  document.addEventListener("keydown", onKey);

  function close() {
    clearInterval(timer);
    clearInterval(timesTimer);
    clearInterval(checkTimer);
    void cancelRideAlerts();
    stopWatch();
    life.abort();
    document.removeEventListener("visibilitychange", onVisible);
    document.removeEventListener("keydown", onKey);
    void lock?.release().catch(() => undefined);
    document.body.classList.remove("go-open");
    panel.remove();
    pill.remove();
  }
  end.addEventListener("click", close);
  panel.addEventListener("go-end", close);

  // Ask once for notifications so the "next stop" alert can show over the lock screen.
  if (isNativeApp()) {
    void import("@capacitor/local-notifications").then(({ LocalNotifications }) =>
      LocalNotifications.requestPermissions().then(() => {
        alertsFor = ""; // now that we may, schedule them
        planRideAlerts();
      }),
    );
  } else if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
  document.body.append(panel, pill);
  setMinimized(false);
  draw();
  void refreshTimes();
  void checkTrip();
}

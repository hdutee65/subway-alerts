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

import type {
  PlanOption,
  PlanResponse,
  PlanStep,
  PlanStop,
  TripEnd,
} from "../api";
import { bullet, isLirr, routeColor, routeLabel } from "../bullets";
import { h } from "../dom";
import { clockTime, minutesLabel } from "../format";
import { haptic } from "../native";
import { distanceM } from "../offline/planner";

const NEAR_M = 150; // this close to a station counts as being at it
const TICK_MS = 5000;
const LEAVE_TRAIN_S = 60; // after the last stop, move on to the next step this much later
const BOARD_GRACE_S = 120; // a train due "now" still has to be boarded: wait this long for a tap

export interface GoLeg {
  kind: "walk" | "ride";
  step: PlanStep;
  start: number; // planned unix seconds: the walk starts, or the train leaves
  end: number;
  target: PlanStop | null; // walks: where you're walking to (null: the end of the trip)
}

/** Each step with its planned times, from the plan's departure. */
export function goLegs(
  plan: PlanResponse,
  option: PlanOption,
  destination?: TripEnd,
): GoLeg[] {
  const legs: GoLeg[] = [];
  let t = plan.generated_at;
  option.steps.forEach((step, i) => {
    if (step.kind === "walk") {
      const next = option.steps.slice(i + 1).find((s) => s.kind === "ride");
      const end =
        destination && typeof destination !== "string" ? destination : null;
      const target =
        next?.stops[0] ??
        (end
          ? {
              id: "",
              name: plan.to_name,
              lat: end.lat,
              lon: end.lon,
              offset_s: 0,
            }
          : null);
      legs.push({
        kind: "walk",
        step,
        start: t,
        end: t + step.minutes * 60,
        target,
      });
      t += step.minutes * 60;
      return;
    }
    const depart = t + step.wait_minutes * 60;
    const end = depart + rideSeconds(step);
    legs.push({
      kind: "ride",
      step,
      start: depart,
      end,
      target: step.stops[step.stops.length - 1] ?? null,
    });
    t = end;
  });
  return legs;
}

/** Seconds after the train leaves the first stop that it reaches each stop. */
function offsets(step: PlanStep): number[] {
  const n = step.stops.length;
  if (step.stops.some((s) => s.offset_s > 0))
    return step.stops.map((s) => s.offset_s);
  return step.stops.map((_, i) =>
    Math.round((step.minutes * 60 * i) / Math.max(1, n - 1)),
  );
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
export function goView(
  legs: GoLeg[],
  state: GoState,
  now: number,
  near?: string,
): GoView {
  const leg = legs[Math.min(state.leg, legs.length - 1)] as GoLeg;
  if (state.leg >= legs.length)
    return {
      leg,
      phase: "arrived",
      stopIndex: 0,
      stopsLeft: 0,
      nextStop: null,
    };
  if (leg.kind === "walk")
    return {
      leg,
      phase: "walk",
      stopIndex: 0,
      stopsLeft: 0,
      nextStop: leg.target,
    };
  const stops = leg.step.stops;
  const boarded =
    state.boardedAt ??
    (now >= state.waitUntil + BOARD_GRACE_S ? state.waitUntil : null);
  if (boarded === null)
    return {
      leg,
      phase: "wait",
      stopIndex: 0,
      stopsLeft: stops.length - 1,
      nextStop: stops[1] ?? null,
    };
  const elapsed = now - boarded;
  let index = 0;
  offsets(leg.step).forEach((o, i) => {
    if (o <= elapsed) index = i;
  });
  const seen = near ? stops.findIndex((s) => s.id === near) : -1;
  if (seen > index) index = seen;
  const stopsLeft = stops.length - 1 - index;
  return {
    leg,
    phase: "ride",
    stopIndex: index,
    stopsLeft,
    nextStop: stops[index + 1] ?? null,
  };
}

/** The station GPS puts you at, among the ones this leg cares about. */
export function nearStop(
  leg: GoLeg,
  lat: number,
  lon: number,
): PlanStop | null {
  const candidates =
    leg.kind === "ride" ? leg.step.stops : leg.target ? [leg.target] : [];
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
    : `${routeLabel(step.route ?? "")} train`;

/** Open GO for one trip option. Returns when the rider ends it. */
export function startGo(
  plan: PlanResponse,
  option: PlanOption,
  destination: TripEnd,
): void {
  const legs = goLegs(plan, option, destination);
  if (!legs.length) return;
  const now = () => Math.floor(Date.now() / 1000);
  const state: GoState = {
    leg: 0,
    boardedAt: null,
    waitUntil: legs[0]?.start ?? now(),
  };
  let near: string | undefined;
  const alerted = new Set<string>();

  const instruction = h("h2", { class: "go-title", "aria-live": "polite" });
  const detail = h("p", { class: "go-detail" });
  const progress = h("ol", {
    class: "go-stops",
    "aria-label": "Stops on this train",
  });
  const action = h("button", {
    type: "button",
    class: "btn btn-primary go-action",
  });
  const upcoming = h("ol", { class: "go-next", "aria-label": "Next steps" });
  const banner = h("div", { class: "go-banner", role: "alert", hidden: true });
  const end = h(
    "button",
    { type: "button", class: "btn btn-ghost go-end" },
    "End trip",
  );
  const panel = h(
    "div",
    {
      class: "go",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Trip in progress",
    },
    h(
      "header",
      { class: "go-head" },
      h("span", { class: "go-badge" }, "GO"),
      h("span", {}, `To ${plan.to_name}`),
      end,
    ),
    banner,
    h("section", { class: "go-card" }, instruction, detail, progress, action),
    h("h3", { class: "go-subhead" }, "Then"),
    upcoming,
    h(
      "p",
      { class: "muted small go-note" },
      "Keep this screen open: it alerts you one stop before yours.",
    ),
  );

  const advance = () => {
    state.leg += 1;
    state.boardedAt = null;
    near = undefined;
    const next = legs[state.leg];
    if (next) state.waitUntil = Math.max(next.start, now());
    haptic();
    draw();
  };

  const draw = () => {
    const view = goView(legs, state, now(), near);
    const step = view.leg.step;
    const color = step.color ?? routeColor(step.route ?? "");
    panel.style.setProperty(
      "--line",
      view.leg.kind === "ride" ? color : "var(--accent)",
    );
    progress.replaceChildren();
    progress.hidden = true;
    banner.hidden = true;
    action.hidden = false;

    if (view.phase === "arrived") {
      instruction.textContent = "You've arrived";
      detail.textContent = `${plan.to_name} · ${clockTime(now())}`;
      action.textContent = "Done";
      action.onclick = close;
    } else if (view.phase === "walk") {
      const last = state.leg === legs.length - 1;
      const to = view.leg.target?.name ?? plan.to_name;
      instruction.textContent = last
        ? `Walk to ${to}`
        : `Walk to ${to} station`;
      detail.textContent = step.minutes
        ? `About ${minutesLabel(step.minutes)}`
        : "It's right here";
      action.textContent = last ? "I've arrived" : "I'm at the station";
      action.onclick = advance;
      if (near && view.leg.target && near === view.leg.target.id && !last)
        advance();
    } else {
      const stops = step.stops;
      const alight = stops[stops.length - 1];
      instruction.replaceChildren(bullet(step.route ?? "", "md"), " ");
      if (view.phase === "wait") {
        instruction.append(`Board the ${lineName(step)}`);
        detail.textContent = `${step.toward ? `Toward ${step.toward} · ` : ""}${stops.length - 1} stops to ${alight?.name ?? ""}`;
        action.textContent = "I'm on the train";
        action.onclick = () => {
          state.boardedAt = now();
          haptic();
          draw();
        };
      } else if (view.stopsLeft === 0) {
        instruction.append(`Get off at ${alight?.name ?? "this stop"}`);
        detail.textContent =
          state.leg < legs.length - 1 ? "Then follow the next step" : "";
        action.textContent = "Next";
        action.onclick = advance;
        notifyOnce(
          `${state.leg}:here`,
          `Get off now: ${alight?.name ?? ""}`,
          "This is your stop.",
        );
        // Move on by itself shortly after, in case the phone is in a pocket.
        const boarded = state.boardedAt ?? state.waitUntil;
        if (now() > boarded + rideSeconds(step) + LEAVE_TRAIN_S + 30) advance();
      } else {
        const one = view.stopsLeft === 1;
        instruction.append(
          one ? `Get off at the next stop` : `${view.stopsLeft} stops to go`,
        );
        detail.textContent = one
          ? (alight?.name ?? "")
          : `Next: ${view.nextStop?.name ?? ""} · get off at ${alight?.name ?? ""}`;
        action.textContent = "I got off";
        action.onclick = advance;
        if (one) {
          banner.hidden = false;
          banner.textContent = `Next stop is yours: ${alight?.name ?? ""}`;
          notifyOnce(
            `${state.leg}:next`,
            `Get off at the next stop`,
            alight?.name ?? "",
          );
        }
      }
      if (view.phase === "ride") {
        progress.hidden = false;
        stops.forEach((s, i) =>
          progress.append(
            h(
              "li",
              {
                class:
                  i < view.stopIndex
                    ? "past"
                    : i === view.stopIndex
                      ? "here"
                      : "",
              },
              h("span", { class: "go-dot", "aria-hidden": "true" }),
              h("span", {}, s.name),
            ),
          ),
        );
        progress.querySelector(".here")?.scrollIntoView?.({ block: "nearest" });
      }
    }

    upcoming.replaceChildren(
      ...legs
        .slice(state.leg + 1)
        .map((leg) =>
          h(
            "li",
            {},
            leg.kind === "ride"
              ? h(
                  "span",
                  {},
                  bullet(leg.step.route ?? "", "sm"),
                  ` to ${leg.target?.name ?? ""}`,
                )
              : h(
                  "span",
                  {},
                  `🚶 ${leg.step.minutes ? minutesLabel(leg.step.minutes) : ""} to ${leg.target?.name ?? plan.to_name}`,
                ),
          ),
        ),
    );
  };

  const notifyOnce = (key: string, title: string, body: string) => {
    if (alerted.has(key)) return;
    alerted.add(key);
    void alertRider(title, body);
  };

  // Keep the screen on and follow GPS while GO is open.
  let lock: { release(): Promise<void> } | null = null;
  const wake = () =>
    void (
      navigator as Navigator & {
        wakeLock?: {
          request(t: "screen"): Promise<{ release(): Promise<void> }>;
        };
      }
    ).wakeLock
      ?.request("screen")
      .then((l) => (lock = l))
      .catch(() => undefined);
  wake();
  const onVisible = () =>
    document.visibilityState === "visible" && (wake(), draw());
  document.addEventListener("visibilitychange", onVisible);
  const watch = navigator.geolocation?.watchPosition(
    (pos) => {
      const leg = legs[state.leg];
      const stop = leg
        ? nearStop(leg, pos.coords.latitude, pos.coords.longitude)
        : null;
      if (stop && stop.id !== near) {
        near = stop.id || undefined;
        draw();
      }
    },
    () => undefined,
    { enableHighAccuracy: true, maximumAge: 10_000 },
  );
  const timer = setInterval(draw, TICK_MS);
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  document.addEventListener("keydown", onKey);

  function close() {
    clearInterval(timer);
    if (watch !== undefined) navigator.geolocation.clearWatch(watch);
    document.removeEventListener("visibilitychange", onVisible);
    document.removeEventListener("keydown", onKey);
    void lock?.release().catch(() => undefined);
    panel.remove();
  }
  end.addEventListener("click", close);

  // Ask once for notifications so the "next stop" alert can show over the lock screen.
  if ("Notification" in window && Notification.permission === "default")
    void Notification.requestPermission();
  document.body.append(panel);
  draw();
  action.focus();
}

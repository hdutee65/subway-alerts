// "Walk there": walking directions to a stop, in our own trip guide (go.ts). It never hands
// you to another app.

import type { PlanResponse } from "../api";
import { h } from "../dom";
import { icon } from "../icons";
import { locate } from "../locate";
import { haptic } from "../native";
import { distanceM, walkSeconds } from "../offline/planner";
import { startGo } from "./go";

interface Spot {
  lat: number;
  lon: number;
}

/** A trip that's only a walk, from where you are. */
export function walkPlan(name: string, from: Spot, to: Spot, now: number): PlanResponse {
  const minutes = Math.max(1, Math.round(walkSeconds(distanceM(from.lat, from.lon, to.lat, to.lon)) / 60));
  return {
    from_name: "Your location",
    to_name: name,
    generated_at: now,
    options: [
      {
        total_minutes: minutes,
        arrive_at: now + minutes * 60,
        transfers: 0,
        worst_severity: 0,
        steps: [
          {
            kind: "walk",
            minutes,
            route: null,
            direction: null,
            toward: null,
            stops: [],
            wait_minutes: 0,
            live: false,
            next_trains: [],
            alerts: [],
            from_name: "Your location",
            to_name: name,
            to_id: null,
          },
        ],
      },
    ],
  };
}

/** Starts the guide from where you are. `onStart` closes whatever sheet the button sits in. */
export function walkThere(
  name: string,
  lat: number,
  lon: number,
  minutes: number | null,
  onStart: () => void = () => undefined,
): HTMLElement {
  const idle = minutes ? `${minutes} min` : "Walk";
  const text = h("span", {}, idle);
  let sure = false;
  const btn = h(
    "button",
    { type: "button", class: "walk-there", "aria-label": `Walk to ${name}` },
    icon("walk", 14),
    text,
  ) as HTMLButtonElement;
  btn.addEventListener("click", () => {
    haptic();
    // One trip at a time: say so before this walk replaces the one you're on.
    if (document.querySelector(".go") && !sure) {
      sure = true;
      text.textContent = "End your trip?";
      btn.setAttribute("aria-label", `End your trip and walk to ${name}`);
      return;
    }
    // iOS only lets a tap ask for the compass, and finding you takes a moment.
    const compass = (window as { DeviceOrientationEvent?: { requestPermission?: () => Promise<string> } })
      .DeviceOrientationEvent;
    void compass?.requestPermission?.().catch(() => undefined);
    btn.disabled = true;
    text.textContent = "Finding you…";
    void locate()
      .then((here) => {
        const plan = walkPlan(name, here, { lat, lon }, Math.floor(Date.now() / 1000));
        const way = plan.options[0];
        if (!btn.isConnected || !way) return; // you closed the sheet meanwhile
        onStart();
        startGo(plan, way, { lat, lon, name }, undefined, { from: here });
      })
      .catch((err: unknown) => {
        text.textContent = err instanceof Error ? err.message : idle;
        btn.disabled = false;
      });
  });
  return btn;
}

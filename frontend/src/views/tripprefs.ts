// How you like to travel: step-free trips first, and which kinds of transit to use.
// Kept on this phone only (localStorage); the planner still finds every trip and the
// choices here just sort and filter what it found.
import type { PlanOption } from "../api";
import { h } from "../dom";
import { haptic } from "../native";

export type Mode = "subway" | "lirr" | "bus";
export interface TripPrefs {
  stepFree: boolean;
  modes: Record<Mode, boolean>;
}

const KEY = "trip-prefs";
const DEFAULTS: TripPrefs = { stepFree: false, modes: { subway: true, lirr: true, bus: true } };

export function loadPrefs(): TripPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<TripPrefs> | null;
    return { stepFree: !!raw?.stepFree, modes: { ...DEFAULTS.modes, ...(raw?.modes ?? {}) } };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

function savePrefs(p: TripPrefs): void {
  localStorage.setItem(KEY, JSON.stringify(p));
}

/** Every ride's boarding and leaving station is step-free (only when the data says so). */
export function stepFree(o: PlanOption): boolean {
  const rides = o.steps.filter((s) => s.kind === "ride");
  return rides.length > 0 && rides.every((s) => s.accessible?.length === 2 && s.accessible.every(Boolean));
}

/** The options you'd take, step-free first if you asked; and how many were left out. */
export function applyPrefs(options: PlanOption[], prefs = loadPrefs()): { options: PlanOption[]; hidden: number } {
  const allowed = options.filter((o) =>
    o.steps.every((s) => s.kind !== "ride" || prefs.modes[(s.mode ?? "subway") as Mode] !== false),
  );
  // Leaving out everything would be no help: then show them all.
  const kept = allowed.length ? allowed : options;
  const sorted = prefs.stepFree ? [...kept].sort((a, b) => Number(stepFree(b)) - Number(stepFree(a))) : kept;
  return { options: sorted, hidden: options.length - kept.length };
}

export function customized(prefs = loadPrefs()): boolean {
  return prefs.stepFree || Object.values(prefs.modes).some((on) => !on);
}

/** The Customize sheet. `onChange` runs after each switch flips. */
export function openPrefsSheet(onChange: () => void): void {
  const prefs = loadPrefs();
  const toggle = (label: string, note: string, on: boolean, set: (v: boolean) => void) => {
    const input = h("input", { type: "checkbox", class: "switch", role: "switch" }) as HTMLInputElement;
    input.checked = on;
    input.addEventListener("change", () => {
      haptic();
      set(input.checked);
      savePrefs(prefs);
      onChange();
    });
    return h(
      "label",
      { class: "pref-row" },
      h("span", { class: "pref-text" }, h("strong", {}, label), note ? h("small", {}, note) : null),
      input,
    );
  };
  const sheet = h(
    "div",
    { class: "sheet prefs-sheet", role: "dialog", "aria-modal": "true", "aria-label": "Customize trips" },
    h("span", { class: "sheet-grip", "aria-hidden": "true" }),
    h("strong", { class: "sheet-title" }, "Customize"),
    h("h3", { class: "pref-head" }, "Step-free"),
    toggle(
      "Step-free trips first",
      "Elevators or ramps where you get on and off, when the MTA lists them",
      prefs.stepFree,
      (v) => (prefs.stepFree = v),
    ),
    h("h3", { class: "pref-head" }, "Use"),
    toggle("Subway", "", prefs.modes.subway, (v) => (prefs.modes.subway = v)),
    toggle("Long Island Rail Road", "Separate fare", prefs.modes.lirr, (v) => (prefs.modes.lirr = v)),
    toggle("Buses", "MTA, NICE and other cities' buses", prefs.modes.bus, (v) => (prefs.modes.bus = v)),
    h("button", { type: "button", class: "btn btn-primary", onclick: () => close() }, "Done"),
  );
  const backdrop = h("div", { class: "sheet-backdrop", onclick: () => close() }, sheet);
  sheet.addEventListener("click", (e) => e.stopPropagation());
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
  function close() {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  }
  document.addEventListener("keydown", onKey);
  document.body.append(backdrop);
}

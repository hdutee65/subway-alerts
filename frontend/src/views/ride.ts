// "You're riding": the app notices you're on a train, guesses the line from the stations
// you've gone past (or asks when it can't tell), then shows the next stop and buzzes you
// before the stop you pick. It follows your location only while this screen is open, and
// nothing about where you are leaves the phone.

import { bullet, routeName } from "../bullets";
import { h } from "../dom";
import { locate, locationAllowed, watchLocation } from "../locate";
import { haptic } from "../native";
import { localPlanner } from "../offline/data";
import {
  type Fix,
  type NetStations,
  RIDE_SPEED_MPS,
  type RideGuess,
  advance,
  guessRides,
  nearestStation,
  speedMps,
  stationsNear,
  stationsPassed,
} from "../riding";

const KEEP_MS = 5 * 60_000;
const QUIET_MS = 10 * 60_000; // after "none of these", don't ask again for a while

let net: NetStations | null = null;
let track: Fix[] = [];
let ride: RideGuess | null = null;
let getOff: string | null = null;
let warned: "near" | "here" | null = null;
let guesses: RideGuess[] = [];
let quietUntil = 0;
let note = "";
let pickedRoute: string | null = null; // asked by hand at a hub: line first, then direction
let stopWatch: (() => void) | null = null;
const users = new Set<AbortSignal>();
const card = h("section", { class: "ride-card", "aria-live": "polite" });

const name = (id: string | undefined) => (id && net?.stations[id]?.name) || "";
const toward = (g: RideGuess) => name(g.stops.at(-1));

/** The ride card, kept up to date while any screen that shows it is open. */
export function rideCard(signal: AbortSignal): HTMLElement {
  users.add(signal);
  signal.addEventListener("abort", () => {
    users.delete(signal);
    // Leaving every screen that shows it: stop following, unless a ride is going.
    if (!users.size && !ride) stop();
  });
  void start();
  draw();
  return card;
}

async function start(): Promise<void> {
  if (stopWatch) return;
  net ??= await localPlanner()
    .then((p) => p.data)
    .catch(() => null);
  if (!net || stopWatch || !users.size || !(await locationAllowed())) return;
  stopWatch = watchLocation(onFix, 3000);
}

function stop(): void {
  stopWatch?.();
  stopWatch = null;
}

function onFix(p: { lat: number; lon: number }): void {
  if (!net) return;
  const now = Date.now();
  track = [...track.filter((f) => now - f.t < KEEP_MS), { ...p, t: now }];
  const passed = stationsPassed(net, track);
  if (ride) {
    ride = advance(ride, passed);
    checkStop();
  } else if (now > quietUntil && speedMps(track) > RIDE_SPEED_MPS && passed.length) {
    guesses = guessRides(net, passed);
  }
  draw();
}

/** Buzz once when your stop is next, and again when you're there. */
function checkStop(): void {
  if (!ride || !getOff) return;
  const target = ride.stops.indexOf(getOff);
  if (target < 0) return;
  if (ride.at >= target && warned !== "here") {
    warned = "here";
    buzz([300, 120, 300]);
  } else if (ride.at === target - 1 && !warned) {
    warned = "near";
    buzz([200]);
  }
}

function buzz(pattern: number[]): void {
  haptic("success");
  navigator.vibrate?.(pattern);
}

function confirm(g: RideGuess): void {
  ride = g;
  guesses = [];
  pickedRoute = null;
  getOff = null;
  warned = null;
  haptic();
  void start();
  draw();
}

function end(): void {
  ride = null;
  getOff = null;
  warned = null;
  guesses = [];
  quietUntil = Date.now() + QUIET_MS;
  if (!users.size) stop();
  draw();
}

/** "Which train?" by hand: the lines at the station you're at (or nearest), both ways. */
async function ask(): Promise<void> {
  note = "Finding your station…";
  draw();
  try {
    net ??= (await localPlanner()).data;
    const here = await locate(12000, true);
    const near = stationsNear(net, here);
    const nearest = nearestStation(net, here, 700);
    const ids = near.length ? near : nearest ? [nearest] : [];
    const n = net;
    guesses = ids.flatMap((id) => guessRides(n, [id]));
    pickedRoute = null;
    note = ids.length ? "" : "No station near you. This works on the subway and the LIRR.";
  } catch (err) {
    note = err instanceof Error ? err.message : "Couldn't find where you are.";
  }
  draw();
}

function draw(): void {
  card.className = "ride-card";
  if (ride) {
    card.replaceChildren(riding(ride));
    return;
  }
  if (guesses.length) {
    card.replaceChildren(choose(guesses));
    return;
  }
  card.classList.add("ride-idle");
  card.replaceChildren(
    h(
      "button",
      { type: "button", class: "ride-ask", onclick: () => void ask() },
      h("span", { class: "ride-ask-icon", "aria-hidden": "true" }, trainIcon()),
      h(
        "span",
        { class: "ride-ask-text" },
        h("strong", {}, "On a train?"),
        h("span", {}, "Tell me which, and I'll buzz you before your stop"),
      ),
      h("span", { class: "ride-ask-chev", "aria-hidden": "true" }, "›"),
    ),
  );
  if (note) card.append(h("p", { class: "muted small ride-note" }, note));
}

function choose(all: RideGuess[]): HTMLElement {
  const routes = [...new Set(all.map((g) => g.route))];
  // Many lines here: pick the line first, then which way.
  if (routes.length > 2 && !pickedRoute) {
    return h(
      "div",
      { class: "ride-choose" },
      h("p", { class: "ride-title" }, "Which train are you on?"),
      h(
        "div",
        { class: "ride-lines" },
        routes.map((r) =>
          h(
            "button",
            {
              type: "button",
              class: "ride-line",
              "aria-label": `${routeName(r)} train`,
              onclick: () => {
                pickedRoute = r;
                draw();
              },
            },
            bullet(r, "lg"),
          ),
        ),
      ),
      dismiss("None of these"),
    );
  }
  const list = pickedRoute ? all.filter((g) => g.route === pickedRoute) : all;
  const one = list.length === 1 ? list[0] : undefined;
  const pick = (g: RideGuess) =>
    h(
      "button",
      { type: "button", class: "ride-option", onclick: () => confirm(g) },
      bullet(g.route, "md"),
      h(
        "span",
        { class: "ride-option-text" },
        h("strong", {}, `toward ${toward(g)}`),
        h("span", {}, `next: ${name(g.stops[g.at + 1])}`),
      ),
    );
  return h(
    "div",
    { class: "ride-choose" },
    h(
      "p",
      { class: "ride-title" },
      one ? `Riding the ${routeName(one.route)} toward ${toward(one)}?` : "Which train are you on?",
    ),
    h("div", { class: "ride-options" }, list.slice(0, 8).map(pick)),
    pickedRoute
      ? h(
          "button",
          {
            type: "button",
            class: "ride-link",
            onclick: () => {
              pickedRoute = null;
              draw();
            },
          },
          "‹ Other lines",
        )
      : dismiss(one ? "No, not this one" : "None of these"),
  );
}

function dismiss(label: string): HTMLElement {
  return h(
    "button",
    {
      type: "button",
      class: "ride-link",
      onclick: () => {
        guesses = [];
        pickedRoute = null;
        quietUntil = Date.now() + QUIET_MS;
        note = "";
        draw();
      },
    },
    label,
  );
}

function riding(r: RideGuess): HTMLElement {
  const next = r.stops[r.at + 1];
  const target = getOff ? r.stops.indexOf(getOff) : -1;
  const left = target > r.at ? target - r.at : 0;
  card.classList.add("ride-on");
  if (warned) card.classList.add(`ride-${warned}`);
  const select = h(
    "select",
    {
      class: "ride-select",
      "aria-label": "Buzz me before this stop",
      onchange: (e: Event) => {
        getOff = (e.target as HTMLSelectElement).value || null;
        warned = null;
        checkStop();
        draw();
      },
    },
    h("option", { value: "" }, "Pick your stop…"),
    r.stops.slice(r.at + 1).map((s) => h("option", { value: s, selected: s === getOff ? "" : undefined }, name(s))),
  ) as HTMLSelectElement;
  return h(
    "div",
    { class: "ride-live" },
    h(
      "div",
      { class: "ride-head" },
      bullet(r.route, "lg"),
      h(
        "div",
        { class: "ride-head-text" },
        h("span", { class: "ride-kicker" }, h("span", { class: "ride-dot", "aria-hidden": "true" }), "Riding now"),
        h("strong", {}, `toward ${toward(r)}`),
      ),
      h("button", { type: "button", class: "ride-end", onclick: end }, "End"),
    ),
    warned === "here"
      ? h("p", { class: "ride-alert", role: "alert" }, `This is your stop: ${name(getOff ?? "")}. Get off here.`)
      : warned === "near"
        ? h("p", { class: "ride-alert", role: "alert" }, `Your stop is next: ${name(getOff ?? "")}. Get ready.`)
        : null,
    h(
      "div",
      { class: "ride-stops" },
      h("span", { class: "ride-stop ride-stop-was" }, name(r.stops[r.at])),
      next
        ? h("span", { class: "ride-stop ride-stop-next" }, "Next: ", h("strong", {}, name(next)))
        : h("span", {}, "Last stop"),
    ),
    h(
      "label",
      { class: "ride-getoff" },
      h("span", {}, left ? `${left} stop${left > 1 ? "s" : ""} to go · I'll buzz you` : "Buzz me before my stop"),
      select,
    ),
    h(
      "p",
      { class: "muted small ride-note" },
      "Underground the phone loses GPS between stations; it catches up at the next one.",
    ),
  );
}

function trainIcon(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.innerHTML =
    '<rect x="5" y="3" width="14" height="14" rx="3"/><path d="M5 11h14M9 21l-2 -3M15 21l2 -3"/><circle cx="9" cy="14" r=".8" fill="currentColor"/><circle cx="15" cy="14" r=".8" fill="currentColor"/>';
  return svg;
}

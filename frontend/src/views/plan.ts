import {
  ApiError,
  type PlanOption,
  type PlanResponse,
  type PlanStep,
  type PlanStop,
  type StationsResponse,
  api,
} from "../api";
import { bullet, routeColor, routeLabel } from "../bullets";
import { clear, h, toast } from "../dom";
import { clockTime, minutesLabel, stationLabels } from "../format";
import { haptic } from "../native";
import { localPlanner, localStations } from "../offline/data";
import { PlanError, bearing, distanceM } from "../offline/planner";
import { loading, problem } from "./common";
import { compassPoint, distanceLabel, walkGuide } from "./compass";
import { walkMap } from "./walkmap";
import { openEditor, stations } from "./editor";
import { alertCard } from "./status";

const LAST_TRIP = "subway-alerts:last-trip";
const MY_LOCATION = "📍 My location";
const API_TIMEOUT_MS = 8000;

interface Point {
  lat: number;
  lon: number;
}

/** Ask the phone where it is. GPS works without a data connection. */
function locate(): Promise<Point> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("This browser can't share your location."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) =>
        reject(
          new Error(
            err.code === err.PERMISSION_DENIED
              ? "Location is off for this site. Turn it on in your browser settings."
              : "Couldn't find your location. Try again, or pick a station.",
          ),
        ),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
    );
  });
}

/**
 * Live plan from the API when there's signal; otherwise the same search on the phone,
 * from the schedule. Only network failures fall back: a real answer like "unknown
 * station" from the server is shown as is.
 */
async function findRoute(origin: string | Point, to: string): Promise<PlanResponse> {
  if (navigator.onLine !== false) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), API_TIMEOUT_MS);
    try {
      return await api.plan(origin, to, timeout.signal);
    } catch (err) {
      if (err instanceof ApiError) throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  const planner = await localPlanner();
  try {
    const start = typeof origin === "string" ? origin : planner.nearby(origin.lat, origin.lon);
    return { ...planner.response(start, to), offline: true };
  } catch (err) {
    if (err instanceof PlanError) throw new ApiError(422, err.message);
    throw err;
  }
}
const SEVERITY = ["good", "planned", "delays", "suspended"] as const;

function remembered(): { from: string; to: string } | null {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_TRIP) ?? "null") as {
      from?: string;
      to?: string;
    } | null;
    return saved?.from && saved.to ? { from: saved.from, to: saved.to } : null;
  } catch {
    return null;
  }
}

function remember(from: string, to: string): void {
  try {
    localStorage.setItem(LAST_TRIP, JSON.stringify({ from, to }));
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

export async function renderPlan(root: HTMLElement, signal: AbortSignal): Promise<void> {
  root.append(
    h(
      "header",
      { class: "view-head" },
      h("h1", {}, "Plan a trip"),
      h(
        "p",
        { class: "muted" },
        "The fastest subway route right now, using live trains and service alerts. Works offline from the schedule.",
      ),
    ),
  );
  const formBox = h("div", {}, loading("Loading stations…"));
  const results = h("section", {
    class: "plan-results",
    "aria-live": "polite",
  });
  root.append(formBox, results);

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
  if (signal.aborted) return;

  const labels = stationLabels(data.stations, routeLabel);
  const labelOf = new Map([...labels].map(([label, id]) => [id, label]));
  const listId = "station-options";
  const datalist = h(
    "datalist",
    { id: listId },
    [...labels.keys()].map((label) => h("option", { value: label })),
  );
  const field = (label: string, placeholder: string) =>
    h("input", {
      type: "text",
      list: listId,
      placeholder,
      autocomplete: "off",
      enterkeyhint: "go",
      "aria-label": label,
    });
  const from = field("From", "Starting station");
  const to = field("To", "Destination");
  let here: Point | null = null; // set by the location button; never stored or put in the URL
  const near = h("p", { class: "near muted small", role: "status" });
  from.addEventListener("input", () => {
    if (from.value !== MY_LOCATION) here = null;
  });
  const locateBtn = h(
    "button",
    {
      class: "locate",
      type: "button",
      "aria-label": "Start from my location",
      title: "Start from my location",
      onclick: async () => {
        locateBtn.disabled = true;
        near.textContent = "Finding you…";
        try {
          here = await locate();
          from.value = MY_LOCATION;
          const planner = await localPlanner().catch(() => null);
          const closest = planner ? [...planner.nearby(here.lat, here.lon)].sort((a, b) => a[1] - b[1])[0] : null;
          near.textContent = closest
            ? `You're near ${planner?.name(closest[0])} · about ${Math.max(1, Math.round(closest[1] / 60))} min walk`
            : "Got your location.";
          if (labels.has(to.value.trim())) form.requestSubmit();
          else to.focus();
        } catch (err) {
          near.textContent = err instanceof Error ? err.message : "Couldn't find your location.";
        } finally {
          locateBtn.disabled = false;
        }
      },
    },
    h("span", { "aria-hidden": "true" }, "◎"),
  );
  const error = h("p", { class: "form-error", role: "alert" });
  const go = h("button", { class: "btn btn-primary btn-block", type: "submit" }, "Find the fastest route");
  const swap = h(
    "button",
    {
      class: "swap",
      type: "button",
      "aria-label": "Swap start and destination",
      onclick: () => {
        if (from.value === MY_LOCATION) return; // "my location" can't be a destination
        [from.value, to.value] = [to.value, from.value];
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
      h("div", { class: "plan-inputs" }, h("div", { class: "from-row" }, from, locateBtn), to),
      swap,
    ),
    near,
    error,
    go,
    datalist,
  );
  clear(formBox);
  formBox.append(form);

  const search = async (origin: string | Point, toId: string) => {
    error.textContent = "";
    clear(results);
    results.append(loading("Finding the fastest route…"));
    go.disabled = true;
    try {
      const plan = await findRoute(origin, toId);
      if (signal.aborted) return;
      if (typeof origin === "string") {
        remember(origin, toId);
        history.replaceState(null, "", `#plan?${new URLSearchParams({ from: origin, to: toId }).toString()}`);
      } else {
        history.replaceState(null, "", "#plan"); // a location is private: keep it out of the URL
      }
      clear(results);
      results.append(planView(plan, typeof origin === "string" ? null : origin));
      haptic("success");
    } catch (err) {
      if (signal.aborted) return;
      clear(results);
      results.append(problem(err, () => void search(origin, toId)));
    } finally {
      go.disabled = false;
    }
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const fromId = here && from.value === MY_LOCATION ? here : labels.get(from.value.trim());
    const toId = labels.get(to.value.trim());
    if (!fromId || !toId) {
      error.textContent = "Pick both stations from the list.";
      (fromId ? to : from).focus();
      return;
    }
    if (fromId === toId) {
      error.textContent = "Pick two different stations.";
      return;
    }
    from.blur();
    to.blur();
    void search(fromId, toId);
  });

  const start = initialTrip();
  if (start && labelOf.has(start.from) && labelOf.has(start.to)) {
    from.value = labelOf.get(start.from) ?? "";
    to.value = labelOf.get(start.to) ?? "";
    void search(start.from, start.to);
  }
}

function planView(plan: PlanResponse, start: Point | null): HTMLElement {
  const box = h("div", { class: "plan" });
  const chooser = h("div", {
    class: "options",
    role: "group",
    "aria-label": "Route options",
  });
  const detail = h("div", {});

  const show = (index: number) => {
    for (const [i, btn] of [...chooser.children].entries()) btn.setAttribute("aria-pressed", String(i === index));
    clear(detail);
    const option = plan.options[index];
    if (option) detail.append(tripCard(plan, option, start));
  };

  plan.options.forEach((option, i) => {
    const rides = option.steps.filter((s) => s.kind === "ride");
    chooser.append(
      h(
        "button",
        {
          class: "option",
          type: "button",
          "aria-pressed": "false",
          "aria-label": `Option ${i + 1}: ${option.total_minutes} minutes, ${rides.map((r) => `${routeLabel(r.route ?? "")} train`).join(" then ")}`,
          onclick: () => show(i),
        },
        h(
          "span",
          { class: "option-routes" },
          rides.flatMap((r, j) => [
            j ? h("span", { class: "chev", "aria-hidden": "true" }, "›") : null,
            bullet(r.route ?? "", "sm"),
          ]),
        ),
        h("strong", { class: "option-time" }, `${option.total_minutes} min`),
        i === 0 ? h("span", { class: "option-tag" }, "Fastest") : null,
      ),
    );
  });
  if (plan.offline) {
    box.append(
      h(
        "div",
        { class: "banner offline-note", role: "note" },
        "No signal, so this route was planned on your phone from the schedule. Live train times and alerts will show once you're back online.",
      ),
    );
  }
  if (plan.options.length > 1) box.append(chooser);
  box.append(detail);
  show(0);
  return box;
}

function tripCard(plan: PlanResponse, option: PlanOption, start: Point | null): HTMLElement {
  const rides = option.steps.filter((s) => s.kind === "ride");
  const firstColor = routeColor(rides[0]?.route ?? "");
  const lastColor = routeColor(rides[rides.length - 1]?.route ?? "");
  const hero = h(
    "div",
    { class: "trip-hero" },
    h(
      "div",
      { class: "trip-hero-top" },
      h("span", { class: "trip-minutes" }, String(option.total_minutes), h("small", {}, " min")),
      h(
        "span",
        { class: "trip-routes", "aria-hidden": "true" },
        rides.flatMap((r, j) => [j ? h("span", { class: "chev" }, "›") : null, bullet(r.route ?? "", "md")]),
      ),
    ),
    h(
      "p",
      { class: "trip-sub" },
      `Arrive ${clockTime(option.arrive_at)} · `,
      option.transfers ? `${option.transfers} transfer${option.transfers > 1 ? "s" : ""}` : "No transfers",
    ),
    timeline(plan, option),
  );
  hero.style.setProperty("--from", firstColor);
  hero.style.setProperty("--to", lastColor);

  const warnings =
    option.worst_severity >= 2
      ? h(
          "div",
          {
            class: `banner sev-${SEVERITY[option.worst_severity] ?? "delays"}`,
            role: "note",
          },
          option.worst_severity >= 3
            ? "Part of this route has suspended service. Check the alerts below."
            : "There are delays on this route. Check the alerts below.",
        )
      : null;

  const card = h(
    "article",
    {
      class: "trip",
      "aria-label": `Route taking ${option.total_minutes} minutes`,
    },
    hero,
    warnings,
    tripMap(plan, option, start),
  );

  const legs = rides
    .filter((r) => r.route && r.stops.length >= 2)
    .map((r) => ({
      route: r.route ?? "",
      origin: r.stops[0]?.id ?? "",
      destination: r.stops[r.stops.length - 1]?.id ?? "",
    }));
  if (!legs.length) return card; // a walk-only trip has nothing to watch or share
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
      start
        ? null // a trip from your location isn't a shareable link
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
  return card;
}

/** A bar across the hero, one piece per part of the trip, sized by how long it takes. */
function timeline(plan: PlanResponse, option: PlanOption): HTMLElement {
  const bar = h("div", { class: "trip-bar", "aria-hidden": "true" });
  for (const step of option.steps) {
    if (step.kind === "walk") {
      if (step.minutes) bar.append(piece("walk", step.minutes));
      continue;
    }
    if (step.wait_minutes) bar.append(piece("wait", step.wait_minutes));
    const ride = piece("ride", step.minutes, bullet(step.route ?? "", "sm"));
    ride.style.setProperty("--line", routeColor(step.route ?? ""));
    bar.append(ride);
  }
  return h(
    "div",
    { class: "trip-timeline" },
    bar,
    h(
      "div",
      { class: "trip-times" },
      h("span", {}, `Leave ${clockTime(plan.generated_at)}`),
      h("span", {}, `Arrive ${clockTime(option.arrive_at)}`),
    ),
  );
}

function piece(kind: string, minutes: number, ...children: HTMLElement[]): HTMLElement {
  const el = h("span", { class: `bar-${kind}` }, ...children);
  el.style.flexGrow = String(Math.max(1, minutes));
  return el;
}

const MAX_VISIBLE_STOPS = 6;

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
  return mins <= 0 ? "now" : `in ${minutesLabel(mins)}`;
}

/** The route as a strip map: clock times on the left, one colored line per train, and the
 * stations as dots on it. Boarding and arrival stations get black NYC-style signs. Every
 * stop counts down ("in 4 min") while the trip is on screen. */
function tripMap(plan: PlanResponse, option: PlanOption, start: Point | null): HTMLElement {
  const map = h("ol", { class: "trip-map" });
  const rides = option.steps.filter((s) => s.kind === "ride");
  let t = plan.generated_at; // running clock, unix seconds
  let lastStop: PlanStop | null = null;

  option.steps.forEach((step, index) => {
    if (step.kind === "walk") {
      t += step.minutes * 60;
      const next = option.steps.slice(index + 1).find((s) => s.kind === "ride") ?? null;
      const fromHere = step.from_name === "Your location";
      const guided = fromHere && start !== null;
      map.append(
        row(
          guided ? "tm-walk tm-walk-here" : "tm-walk",
          null,
          walkBox(step, lastStop, next, guided ? start : null, plan),
        ),
      );
      return;
    }

    const route = step.route ?? "";
    const stops = step.stops;
    const isFirst = rides[0] === step;
    const isLast = rides[rides.length - 1] === step;
    const departs = t + step.wait_minutes * 60;
    const times = stopTimes(step, departs);
    if (isLast) times[times.length - 1] = option.arrive_at;
    const arrives = times[times.length - 1] ?? departs;
    t = arrives;
    lastStop = stops[stops.length - 1] ?? null;

    const rows: HTMLElement[] = [];
    rows.push(
      row(
        `tm-stop tm-board${isFirst ? " tm-origin" : ""}`,
        departs,
        sign(stops[0]?.name ?? "", isFirst),
        h(
          "span",
          { class: "tm-instruction" },
          "Take the ",
          bullet(route, "sm"),
          step.toward ? ` toward ${step.toward}` : "",
        ),
        step.live && step.next_trains.length
          ? h(
              "span",
              { class: "tm-live" },
              h("span", { class: "live-dot", "aria-hidden": "true" }),
              `Live · next trains ${step.next_trains.map(minutesLabel).join(", ")}`,
            )
          : h(
              "span",
              { class: "muted small" },
              step.wait_minutes ? `About ${step.wait_minutes} min wait (schedule)` : "Trains come often",
            ),
      ),
    );

    const hops = stops.length - 1;
    rows.push(
      row(
        "tm-ride",
        null,
        h(
          "span",
          { class: "tm-chip tm-ride-chip" },
          `${hops} stop${hops > 1 ? "s" : ""} · ${minutesLabel(step.minutes)}`,
        ),
        step.alerts.length ? h("div", { class: "alert-list" }, step.alerts.map(alertCard)) : null,
      ),
    );
    rows[rows.length - 1]?.querySelector(".tm-rail")?.append(h("span", { class: "tm-train" }));

    const middle = stops.slice(1, -1);
    const midRows = middle.map((s, i) =>
      row("tm-mid", times[i + 1] ?? null, h("span", { class: "tm-mid-name" }, s.name)),
    );
    if (midRows.length > MAX_VISIBLE_STOPS) {
      const hidden = midRows.slice(2, -1);
      for (const r of hidden) r.hidden = true;
      const more = row(
        "tm-mid tm-more",
        null,
        h(
          "button",
          {
            type: "button",
            class: "tm-more-btn",
            onclick: () => {
              for (const r of hidden) r.hidden = false;
              more.remove();
            },
          },
          `Show ${hidden.length} more stops`,
        ),
      );
      midRows.splice(midRows.length - 1, 0, more);
    }
    rows.push(...midRows);

    rows.push(
      row(
        `tm-stop tm-alight${isLast ? " tm-destination" : ""}`,
        arrives,
        sign(stops[stops.length - 1]?.name ?? "", isLast),
        h(
          "span",
          { class: "tm-instruction" },
          isLast ? "You've arrived 🎉" : "Get off here",
          hops > 1 ? h("span", { class: "muted small" }, ` · stop ${hops} after boarding`) : null,
        ),
      ),
    );

    for (const r of rows) {
      r.style.setProperty("--line", routeColor(route));
      map.append(r);
    }
  });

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
      if (eta) eta.textContent = untilLabel(at, now);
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
 * compass guide; between trains it says how far, which way, and which signs to follow.
 */
function walkBox(
  step: PlanStep,
  from: PlanStop | null,
  next: PlanStep | null,
  start: Point | null,
  plan: PlanResponse,
): HTMLElement {
  const samePlace = step.from_name === step.to_name;
  const label = samePlace
    ? `Change platforms · ${minutesLabel(step.minutes)}`
    : `Walk to ${step.to_name ?? "the next station"} · ${minutesLabel(step.minutes)}`;
  const target = next?.stops[0] ?? null;
  const box = h(
    "details",
    { class: "tm-walkbox", open: Boolean(start) },
    h(
      "summary",
      { class: "tm-chip tm-walk-chip" },
      h("span", { "aria-hidden": "true" }, "🚶"),
      label,
      h("span", { class: "tm-caret", "aria-hidden": "true" }),
    ),
  );

  if (start && target?.lat) {
    // The first train leaves after the walk plus the wait; the guide says if you're on pace.
    const catchAt = plan.generated_at + (step.minutes + (next?.wait_minutes ?? 0)) * 60;
    box.append(walkGuide(target, start, { catchAt, route: next?.route ?? "", toward: next?.toward ?? null }));
    return box;
  }

  const steps = h("ol", { class: "walk-steps" });
  const route = next?.route ?? "";
  if (samePlace) {
    steps.append(h("li", {}, `Stay inside ${step.to_name ?? "the station"}: it's one station complex.`));
  } else if (from?.lat && target?.lat) {
    const meters = distanceM(from.lat, from.lon, target.lat, target.lon);
    const dir = compassPoint(bearing(from.lat, from.lon, target.lat, target.lon));
    steps.append(
      h(
        "li",
        {},
        `Free transfer inside the station: ${step.to_name ?? "the next platform"} is about ${distanceLabel(meters)} ${dir} ` +
          `of ${step.from_name ?? "here"} through the passageway.`,
      ),
    );
  }
  if (!samePlace && from?.lat && target?.lat) {
    // A little map of the two platforms' stations, so you can see which way to go.
    box.append(walkMap({ ...target, name: step.to_name ?? target.name }, from, [], false).svg);
  }
  if (route) steps.append(h("li", {}, "Follow the signs for the ", bullet(route, "sm"), " train."));
  if (next?.toward) steps.append(h("li", {}, `Go to the platform for trains toward ${next.toward}.`));
  steps.append(
    h(
      "li",
      { class: "muted" },
      `Allow about ${minutesLabel(step.minutes)} (the MTA's minimum time for this transfer).`,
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
function sign(name: string, big: boolean): HTMLElement {
  return h("strong", { class: big ? "tm-sign" : "tm-name" }, name);
}

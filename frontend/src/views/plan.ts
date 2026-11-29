import { type PlanOption, type PlanResponse, type StationsResponse, api } from "../api";
import { bullet, routeColor, routeLabel } from "../bullets";
import { clear, h, toast } from "../dom";
import { clockTime, minutesLabel, stationLabels } from "../format";
import { loading, problem } from "./common";
import { openEditor, stations } from "./editor";
import { alertCard } from "./status";

const LAST_TRIP = "subway-alerts:last-trip";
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
      h("p", { class: "muted" }, "The fastest subway route right now, using live trains and service alerts."),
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
    data = await stations();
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
  const error = h("p", { class: "form-error", role: "alert" });
  const go = h("button", { class: "btn btn-primary btn-block", type: "submit" }, "Find the fastest route");
  const swap = h(
    "button",
    {
      class: "swap",
      type: "button",
      "aria-label": "Swap start and destination",
      onclick: () => {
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
      h("div", { class: "plan-inputs" }, from, to),
      swap,
    ),
    error,
    go,
    datalist,
  );
  clear(formBox);
  formBox.append(form);

  const search = async (fromId: string, toId: string) => {
    error.textContent = "";
    clear(results);
    results.append(loading("Finding the fastest route…"));
    go.disabled = true;
    try {
      const plan = await api.plan(fromId, toId);
      if (signal.aborted) return;
      remember(fromId, toId);
      history.replaceState(null, "", `#plan?${new URLSearchParams({ from: fromId, to: toId }).toString()}`);
      clear(results);
      results.append(planView(plan));
    } catch (err) {
      if (signal.aborted) return;
      clear(results);
      results.append(problem(err, () => void search(fromId, toId)));
    } finally {
      go.disabled = false;
    }
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const fromId = labels.get(from.value.trim());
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

function planView(plan: PlanResponse): HTMLElement {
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
    if (option) detail.append(tripCard(plan, option));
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
  if (plan.options.length > 1) box.append(chooser);
  box.append(detail);
  show(0);
  return box;
}

function tripCard(plan: PlanResponse, option: PlanOption): HTMLElement {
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
          { class: `banner sev-${SEVERITY[option.worst_severity] ?? "delays"}`, role: "note" },
          option.worst_severity >= 3
            ? "Part of this route has suspended service. Check the alerts below."
            : "There are delays on this route. Check the alerts below.",
        )
      : null;

  const card = h(
    "article",
    { class: "trip", "aria-label": `Route taking ${option.total_minutes} minutes` },
    hero,
    warnings,
    tripMap(plan, option),
  );

  const legs = rides
    .filter((r) => r.route && r.stops.length >= 2)
    .map((r) => ({ route: r.route ?? "", origin: r.stops[0]?.id ?? "", destination: r.stops[r.stops.length - 1]?.id ?? "" }));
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
      h(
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

/** The route as a strip map: clock times on the left, one colored line per train, and the
 * stations as dots on it. Boarding and arrival stations get black NYC-style signs. */
function tripMap(plan: PlanResponse, option: PlanOption): HTMLElement {
  const map = h("ol", { class: "trip-map" });
  const rides = option.steps.filter((s) => s.kind === "ride");
  let t = plan.generated_at; // running clock, unix seconds

  for (const step of option.steps) {
    if (step.kind === "walk") {
      t += step.minutes * 60;
      const label =
        step.from_name === step.to_name
          ? `Change platforms · ${minutesLabel(step.minutes)}`
          : `Walk to ${step.to_name ?? "the next station"} · ${minutesLabel(step.minutes)}`;
      map.append(row("tm-walk", null, h("span", { class: "tm-chip" }, h("span", { "aria-hidden": "true" }, "🚶"), label)));
      continue;
    }

    const route = step.route ?? "";
    const stops = step.stops;
    const isFirst = rides[0] === step;
    const isLast = rides[rides.length - 1] === step;
    const departs = t + step.wait_minutes * 60;
    const arrives = isLast ? option.arrive_at : departs + step.minutes * 60;
    t = arrives;

    const rows: HTMLElement[] = [];
    rows.push(
      row(
        `tm-stop tm-board${isFirst ? " tm-origin" : ""}`,
        departs,
        sign(stops[0]?.name ?? "", isFirst),
        h("span", { class: "tm-instruction" }, "Take the ", bullet(route, "sm"), step.toward ? ` toward ${step.toward}` : ""),
        step.live && step.next_trains.length
          ? h(
              "span",
              { class: "tm-live" },
              h("span", { class: "live-dot", "aria-hidden": "true" }),
              `Live · next trains in ${step.next_trains.map(minutesLabel).join(", ")}`,
            )
          : h("span", { class: "muted small" }, step.wait_minutes ? `About ${step.wait_minutes} min wait (schedule)` : "Trains come often"),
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
    const midRows = middle.map((s) => row("tm-mid", null, h("span", { class: "tm-mid-name" }, s.name)));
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
        h("span", { class: "tm-instruction" }, isLast ? "You've arrived 🎉" : "Get off here"),
      ),
    );

    for (const r of rows) {
      r.style.setProperty("--line", routeColor(route));
      map.append(r);
    }
  }
  return map;
}

function row(kind: string, time: number | null, ...body: (HTMLElement | null)[]): HTMLElement {
  return h(
    "li",
    { class: kind },
    h("span", { class: "tm-time" }, time === null ? "" : clockTime(time).replace(/ [AP]M$/, "")),
    h("span", { class: "tm-rail", "aria-hidden": "true" }, h("span", { class: "tm-dot" })),
    h("div", { class: "tm-body" }, ...body),
  );
}

/** Station names at the ends of the trip look like the black signs in NYC stations. */
function sign(name: string, big: boolean): HTMLElement {
  return h("strong", { class: big ? "tm-sign" : "tm-name" }, name);
}

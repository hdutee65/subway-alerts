import { type AlertOut, type DeparturesResponse, type LineStatus, api } from "../api";
import { bullet, isBus, richText, routeName } from "../bullets";
import { clear, h } from "../dom";
import { agoLabel, severityClass } from "../format";
import { locate, locationBlocked } from "../locate";
import { haptic } from "../native";
import { loading, problem } from "./common";

// Lines that share a trunk are shown together, like on station signs.
const GROUPS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7"],
  ["A", "C", "E"],
  ["B", "D", "F", "M"],
  ["G"],
  ["J", "Z"],
  ["L"],
  ["N", "Q", "R", "W"],
  ["GS", "FS", "H"],
  ["SI"],
];

export function alertCard(alert: AlertOut): HTMLElement {
  const details = h(
    "details",
    { class: `alert-card sev-${severityClass(alert.severity)}` },
    h(
      "summary",
      {},
      h("span", { class: "alert-type" }, alert.type, alert.active_now ? "" : " (upcoming)"),
      h("span", { class: "alert-header" }, ...richText(alert.header)),
    ),
  );
  if (alert.description) {
    details.append(h("p", { class: "alert-desc" }, ...richText(alert.description)));
  }
  return details;
}

const SEV_LABEL = ["Good service", "Planned work", "Delays", "Suspended"];

type Open = (lines: LineStatus[], from: HTMLElement) => void;

/** Lines hit by the same alert share one row, so a Queens-wide outage reads once, not four times. */
export function groupTrouble(lines: LineStatus[]): LineStatus[][] {
  const groups = new Map<string, LineStatus[]>();
  for (const line of lines) {
    const first = line.alerts.find((a) => a.active_now) ?? line.alerts[0];
    const key = `${line.severity}|${line.status}|${first?.id ?? line.route}`;
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  return [...groups.values()];
}

/** Every alert on these lines, once each. */
function alertsOf(lines: LineStatus[]): AlertOut[] {
  const seen = new Map<string, AlertOut>();
  for (const l of lines) for (const a of l.alerts) if (!seen.has(a.id)) seen.set(a.id, a);
  return [...seen.values()];
}

/** Lines with trouble: a wide row with the first alert's headline so you can skim. */
function lineRow(lines: LineStatus[], onOpen: Open): HTMLElement {
  const [lead] = lines as [LineStatus, ...LineStatus[]];
  const alerts = alertsOf(lines);
  const first = alerts.find((a) => a.active_now) ?? alerts[0];
  const more = alerts.length - 1;
  const btn: HTMLElement = h(
    "button",
    {
      class: `line line-row sev-${severityClass(lead.severity)}`,
      "data-route": lead.route,
      "data-routes": lines.map((l) => l.route).join(" "),
      type: "button",
      "aria-expanded": "false",
      onclick: () => onOpen(lines, btn),
    },
    h(
      "span",
      { class: "line-row-bullets" },
      lines.map((l) => bullet(l.route, lines.length > 2 ? "md" : "lg")),
    ),
    h(
      "span",
      { class: "line-row-text" },
      h("span", { class: "line-status" }, lead.status),
      first ? h("span", { class: "line-row-head" }, ...richText(first.header)) : null,
      more > 0 ? h("span", { class: "line-row-more" }, `+${more} more alert${more > 1 ? "s" : ""}`) : null,
    ),
    h("span", { class: "line-row-chev", "aria-hidden": "true" }, "›"),
  );
  return btn;
}

/** A line running fine: just its bullet with a small check. */
function lineChip(line: LineStatus, onOpen: Open): HTMLElement {
  const btn: HTMLElement = h(
    "button",
    {
      class: `line line-chip sev-${severityClass(line.severity)}`,
      "data-route": line.route,
      type: "button",
      "aria-expanded": "false",
      onclick: () => onOpen([line], btn),
    },
    bullet(line.route, "lg"),
    h("span", { class: "line-status sr-only" }, line.status),
    h("span", { class: "line-chip-ok", "aria-hidden": "true" }, "✓"),
  );
  return btn;
}

/** The whole system at a glance: one bar split by how many lines are in each state. */
function overview(lines: LineStatus[]): HTMLElement {
  const counts = [0, 1, 2, 3].map((sev) => lines.filter((l) => Math.max(0, Math.min(3, l.severity)) === sev).length);
  const [, plannedN = 0, delaysN = 0, suspendedN = 0] = counts;
  const bad = delaysN + suspendedN;
  const mood = suspendedN ? "suspended" : delaysN ? "delays" : plannedN ? "planned" : "good";
  const title = !bad
    ? plannedN
      ? "Trains are running · some planned work"
      : "Good service on every line"
    : `${bad} line${bad > 1 ? "s" : ""} need${bad > 1 ? "" : "s"} attention`;
  return h(
    "section",
    { class: `status-hero sev-${mood}` },
    h("p", { class: "status-hero-title" }, title),
    h(
      "div",
      { class: "status-bar", role: "img", "aria-label": SEV_LABEL.map((l, i) => `${counts[i]} ${l}`).join(", ") },
      counts.map((n, i) => (n ? h("span", { class: `sev-${severityClass(i)}`, style: `flex-grow:${n}` }) : null)),
    ),
    h(
      "div",
      { class: "status-counts" },
      counts.map((n, i) =>
        h("span", { class: `status-count sev-${severityClass(i)}` }, h("strong", {}, String(n)), SEV_LABEL[i]),
      ),
    ),
  );
}

/** The lines that stop near you: subway at the stations around, MTA buses at the stops. */
export interface Nearby {
  at: number;
  place: string | null;
  subway: Set<string>;
  buses: string[];
}

const NEARBY_MS = 5 * 60_000; // you don't walk far while the tab is open
let nearbyCache: Nearby | null = null;
let showAll = false; // "All lines" stays picked while the app is open

export function nearbyLines(dep: DeparturesResponse, now = Date.now()): Nearby {
  const subway = new Set(dep.stations.flatMap((s) => s.boards.filter((b) => b.mode === "subway").map((b) => b.route)));
  // NICE buses aren't in the MTA alert feed, so we can't vouch for them here.
  const buses = [
    ...new Set((dep.bus_stops ?? []).flatMap((s) => s.boards.filter((b) => b.agency !== "NICE").map((b) => b.route))),
  ];
  return {
    at: now,
    place: (dep.stations.find((s) => s.boards.some((b) => b.mode === "subway")) ?? dep.stations[0])?.name ?? null,
    subway,
    buses,
  };
}

/** Where you are, as lines. Null when location is off, unavailable or there's nothing near. */
let nearProblem: string | null = null; // why "Near me" couldn't work, shown under the switch

/**
 * Where you are, as lines. A failed look keeps the last answer (so the page doesn't flip to
 * every line on a weak GPS fix); with no answer at all, null and `nearProblem` says why.
 */
async function findNearby(signal: AbortSignal): Promise<Nearby | null> {
  if (nearbyCache && Date.now() - nearbyCache.at < NEARBY_MS) return nearbyCache;
  if (await locationBlocked()) {
    nearProblem = "Location is off for this app. Turn it on in Settings to see the lines near you.";
    return nearbyCache;
  }
  try {
    const found = nearbyLines(await api.departures(await locate(20000, false), signal));
    if (!found.subway.size && !found.buses.length) {
      nearProblem = "No subway or bus stops within a short walk of you.";
      return nearbyCache;
    }
    nearProblem = null;
    nearbyCache = found;
    return found;
  } catch (err) {
    if (!signal.aborted) nearProblem = err instanceof Error ? err.message : "Couldn't find your location.";
    return nearbyCache;
  }
}

export async function renderStatus(root: HTMLElement, signal: AbortSignal): Promise<void> {
  root.append(loading(showAll ? "Checking the MTA feed…" : "Finding lines near you…"));
  let refreshTimer: number | undefined;
  signal.addEventListener("abort", () => clearTimeout(refreshTimer));

  const detail = h("section", { class: "line-detail", "aria-live": "polite" });
  let selected: string | null = null;

  // Alerts open right under the line you tapped; tap it again to close.
  const showDetail = (lines: LineStatus[] | undefined, from?: HTMLElement) => {
    root.querySelector('.line[aria-expanded="true"]')?.setAttribute("aria-expanded", "false");
    clear(detail);
    const lead = lines?.[0];
    if (!lines || !lead || !from) {
      selected = null;
      detail.remove();
      return;
    }
    selected = lead.route;
    from.setAttribute("aria-expanded", "true");
    const alerts = alertsOf(lines);
    detail.append(
      h(
        "div",
        { class: "line-detail-head" },
        h(
          "span",
          { class: "line-row-bullets" },
          lines.map((l) => bullet(l.route, "lg")),
        ),
        h(
          "div",
          {},
          h("h2", {}, lines.length === 1 ? routeName(lead.route) : `${lines.length} lines`),
          h("p", { class: "muted" }, lead.status),
        ),
        h(
          "button",
          { class: "line-detail-close", type: "button", "aria-label": "Close", onclick: () => showDetail(undefined) },
          "✕",
        ),
      ),
      alerts.length
        ? h("div", { class: "alert-list" }, alerts.map(alertCard))
        : h("p", { class: "muted" }, "No active alerts. Trains are running normally."),
    );
    // Chips sit in a wrapping group, so the details go after the whole group.
    const anchor = from.classList.contains("line-chip") ? (from.parentElement ?? from) : from;
    anchor.after(detail);
    detail.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  const toggle: Open = (lines, from) =>
    selected === lines[0]?.route ? showDetail(undefined) : showDetail(lines, from);

  const load = async () => {
    try {
      // Location first (cached for a few minutes), then status for those lines' buses too.
      const near = showAll ? nearbyCache : await findNearby(signal);
      const data = await api.status(near?.buses ?? []);
      if (signal.aborted) return;
      clear(root);
      const mine = near && !showAll;
      const shown = mine
        ? data.lines.filter((l) => near.subway.has(l.route) || near.buses.includes(l.route))
        : data.lines.filter((l) => !isBus(l.route));
      const order = GROUPS.flat();
      const rank = (r: string) => (order.includes(r) ? order.indexOf(r) : order.length);
      const lines = [...shown].sort((a, b) => b.severity - a.severity || rank(a.route) - rank(b.route));
      const trouble = lines.filter((l) => l.severity >= 2);
      const planned = lines.filter((l) => l.severity === 1);
      const good = new Map(lines.filter((l) => l.severity < 1).map((l) => [l.route, l]));
      const goodBuses = [...good.values()].filter((l) => isBus(l.route));
      const section = (title: string, ...body: (HTMLElement | null)[]) =>
        h("section", { class: "status-section" }, h("h2", { class: "status-h" }, title), ...body);
      const chips = (ls: LineStatus[]) =>
        h(
          "div",
          { class: "line-group" },
          ls.map((l) => lineChip(l, toggle)),
        );
      const scope = h(
        "div",
        { class: "status-scope", role: "group", "aria-label": "Which lines" },
        h(
          "button",
          {
            type: "button",
            class: `chip${mine ? " is-on" : ""}`,
            "aria-pressed": String(!!mine),
            onclick: () => {
              showAll = false;
              haptic();
              clear(root);
              root.append(loading("Finding lines near you…"));
              void reload();
            },
          },
          "📍 Near me",
        ),
        h(
          "button",
          {
            type: "button",
            class: `chip${mine ? "" : " is-on"}`,
            "aria-pressed": String(!mine),
            onclick: () => {
              showAll = true;
              void reload();
            },
          },
          "All subway lines",
        ),
      );
      const where = mine
        ? `Trains and buses that stop near ${near.place ?? "you"}`
        : near
          ? "Every subway line"
          : "Every subway line";
      const parts: (HTMLElement | null)[] = [
        h(
          "header",
          { class: "view-head" },
          h("h1", {}, "Line status"),
          h("p", { class: "muted small" }, `${where} · updated ${agoLabel(data.feed_timestamp)}`),
        ),
        scope,
        !mine && !showAll && nearProblem ? h("p", { class: "status-note", role: "status" }, "📍 ", nearProblem) : null,
        overview(lines),
        trouble.length
          ? section(
              "Needs attention",
              h(
                "div",
                { class: "line-rows" },
                groupTrouble(trouble).map((g) => lineRow(g, toggle)),
              ),
            )
          : null,
        planned.length
          ? section(
              "Planned work",
              h(
                "div",
                { class: "line-rows" },
                groupTrouble(planned).map((g) => lineRow(g, toggle)),
              ),
            )
          : null,
        good.size
          ? section(
              "Good service",
              h(
                "div",
                { class: "line-grid" },
                GROUPS.map((group) => {
                  const ok = group.map((r) => good.get(r)).filter((l): l is LineStatus => !!l);
                  return ok.length ? chips(ok) : null;
                }),
                goodBuses.length ? chips(goodBuses) : null,
              ),
            )
          : null,
      ];
      root.append(...parts.filter((p): p is HTMLElement => p !== null));
      if (selected) {
        // Reopen what was open, as the line's row now groups it (or undefined: it closes).
        const btn = root.querySelector<HTMLElement>(`.line[data-route="${CSS.escape(selected)}"]`) ?? undefined;
        const routes = (btn?.dataset.routes ?? selected).split(" ");
        const again = data.lines.filter((l) => routes.includes(l.route));
        showDetail(btn ? again : undefined, btn);
      }
    } catch (err) {
      if (signal.aborted) return;
      clear(root);
      root.append(problem(err, load));
    }
    refreshTimer = window.setTimeout(load, 60_000);
  };
  const reload = () => {
    clearTimeout(refreshTimer);
    return load();
  };
  await load();
}

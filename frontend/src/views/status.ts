import { type AlertOut, type LineStatus, api } from "../api";
import { bullet, richText, routeLabel, routeName } from "../bullets";
import { clear, h } from "../dom";
import { agoLabel, severityClass } from "../format";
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

function lineButton(line: LineStatus, onOpen: (line: LineStatus) => void): HTMLElement {
  const sev = severityClass(line.severity);
  return h(
    "button",
    {
      class: `line sev-${sev}`,
      type: "button",
      "aria-label": `${routeLabel(line.route)} train: ${line.status}`,
      onclick: () => onOpen(line),
    },
    bullet(line.route, "lg"),
    h("span", { class: "line-status" }, line.status),
  );
}

export async function renderStatus(root: HTMLElement, signal: AbortSignal): Promise<void> {
  root.append(loading("Checking the MTA feed…"));
  let refreshTimer: number | undefined;
  signal.addEventListener("abort", () => clearTimeout(refreshTimer));

  const detail = h("section", { class: "line-detail", "aria-live": "polite" });
  let selected: string | null = null;

  const showDetail = (line: LineStatus | undefined) => {
    clear(detail);
    if (!line) return;
    selected = line.route;
    detail.append(
      h(
        "div",
        { class: "line-detail-head" },
        bullet(line.route, "lg"),
        h("div", {}, h("h2", {}, routeName(line.route)), h("p", { class: "muted" }, line.status)),
      ),
      line.alerts.length
        ? h("div", { class: "alert-list" }, line.alerts.map(alertCard))
        : h("p", { class: "muted" }, "No active alerts. Trains are running normally."),
    );
    detail.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  const load = async () => {
    try {
      const data = await api.status();
      if (signal.aborted) return;
      clear(root);
      const byRoute = new Map(data.lines.map((l) => [l.route, l]));
      const affected = data.lines.filter((l) => l.severity >= 2).length;
      root.append(
        h(
          "header",
          { class: "view-head" },
          h("h1", {}, "Line status"),
          h(
            "p",
            { class: "muted" },
            affected ? `${affected} line${affected > 1 ? "s" : ""} with delays or suspensions · ` : "",
            `MTA feed updated ${agoLabel(data.feed_timestamp)}`,
          ),
        ),
        h(
          "div",
          { class: "line-grid" },
          GROUPS.map((group) => {
            const lines = group.map((r) => byRoute.get(r)).filter((l): l is LineStatus => !!l);
            return lines.length
              ? h("div", { class: "line-group" }, lines.map((l) => lineButton(l, showDetail)))
              : null;
          }),
        ),
        h(
          "p",
          { class: "legend muted" },
          h("span", { class: "dot sev-good" }), "Good service ",
          h("span", { class: "dot sev-planned" }), "Planned work ",
          h("span", { class: "dot sev-delays" }), "Delays ",
          h("span", { class: "dot sev-suspended" }), "Suspended",
        ),
        detail,
      );
      if (selected) showDetail(byRoute.get(selected));
    } catch (err) {
      if (signal.aborted) return;
      clear(root);
      root.append(problem(err, load));
    }
    refreshTimer = window.setTimeout(load, 60_000);
  };
  await load();
}

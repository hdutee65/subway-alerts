// One MTA alert: its headline, opening to the full text.

import type { AlertOut } from "../api";
import { richText } from "../bullets";
import { h } from "../dom";
import { severityClass } from "../format";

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

import { type Commute, type CommuteIn, api, hasDevice } from "../api";
import { bullet } from "../bullets";
import { clear, h, toast } from "../dom";
import { describeDays, directionLabel, formatWindow, minutesLabel } from "../format";
import { pushState } from "../push";
import { loading, problem } from "./common";
import { openEditor } from "./editor";
import { alertCard } from "./status";

function toInput(c: Commute): CommuteIn {
  return {
    name: c.name,
    legs: c.legs.map(({ route, origin, destination }) => ({ route, origin, destination })),
    days: c.days,
    start: c.start,
    end: c.end,
    lead_minutes: c.lead_minutes,
    gap_alerts: c.gap_alerts,
    enabled: c.enabled,
  };
}

async function loadLive(c: Commute, box: HTMLElement): Promise<void> {
  clear(box);
  box.append(h("p", { class: "muted small" }, "Loading next trains…"));
  try {
    const live = await api.live(c.id);
    clear(box);
    for (const leg of live.legs) {
      box.append(
        h(
          "div",
          { class: "live-leg" },
          h(
            "p",
            { class: "live-head" },
            bullet(leg.route, "sm"),
            ` ${leg.origin_name} · `,
            h("span", { class: "muted" }, directionLabel(leg.direction)),
          ),
          !leg.feed_ok
            ? h("p", { class: "muted small" }, "Live arrivals are unavailable right now.")
            : leg.arrivals.length
              ? h(
                  "ol",
                  { class: "arrivals", "aria-label": "Next trains" },
                  leg.arrivals.map((a) => h("li", {}, minutesLabel(a.minutes))),
                )
              : h("p", { class: "muted small" }, "No trains predicted in the next hour."),
          leg.alerts.length ? h("div", { class: "alert-list" }, leg.alerts.map(alertCard)) : null,
        ),
      );
    }
  } catch (err) {
    clear(box);
    box.append(problem(err, () => void loadLive(c, box)));
  }
}

function commuteCard(c: Commute, refresh: () => void): HTMLElement {
  const live = h("div", { class: "live", hidden: true });
  const toggleLive = h(
    "button",
    {
      class: "btn btn-ghost",
      type: "button",
      "aria-expanded": "false",
      onclick: () => {
        const open = live.hasAttribute("hidden");
        live.toggleAttribute("hidden", !open);
        toggleLive.setAttribute("aria-expanded", String(open));
        toggleLive.textContent = open ? "Hide trains" : "Next trains";
        if (open) void loadLive(c, live);
      },
    },
    "Next trains",
  );
  const enabled = h("input", {
    type: "checkbox",
    role: "switch",
    checked: c.enabled,
    "aria-label": `Alerts for ${c.name}`,
    onchange: async () => {
      try {
        await api.updateCommute(c.id, { ...toInput(c), enabled: enabled.checked });
        toast(enabled.checked ? "Alerts on" : "Alerts paused");
        refresh();
      } catch (err) {
        enabled.checked = !enabled.checked;
        toast(err instanceof Error ? err.message : "Could not update", "error");
      }
    },
  });
  return h(
    "article",
    { class: `card commute${c.enabled ? "" : " paused"}` },
    h(
      "div",
      { class: "commute-head" },
      h("h2", {}, c.name),
      h("label", { class: "switch" }, enabled, h("span", { class: "switch-ui", "aria-hidden": "true" })),
    ),
    h(
      "ul",
      { class: "legs" },
      c.legs.map((leg) =>
        h(
          "li",
          {},
          bullet(leg.route, "sm"),
          h("span", {}, ` ${leg.origin_name} → ${leg.destination_name} `),
          h("span", { class: "muted small nowrap" }, `· ${leg.stops} stops`),
        ),
      ),
    ),
    h(
      "p",
      { class: "muted" },
      `${describeDays(c.days)} · ${formatWindow(c.start, c.end)}`,
      c.lead_minutes ? ` · alerts from ${c.lead_minutes} min before` : "",
    ),
    h(
      "div",
      { class: "card-actions" },
      toggleLive,
      h("button", { class: "btn btn-ghost", type: "button", onclick: () => openEditor(c, refresh) }, "Edit"),
    ),
    live,
  );
}

export async function renderCommutes(root: HTMLElement, signal: AbortSignal): Promise<void> {
  const refresh = () => {
    clear(root);
    void renderCommutes(root, signal);
  };
  const head = h(
    "header",
    { class: "view-head" },
    h("h1", {}, "My commutes"),
    h("p", { class: "muted" }, "We watch your lines during these times and alert you if something goes wrong."),
  );
  const add = h(
    "button",
    { class: "btn btn-primary btn-block", type: "button", onclick: () => openEditor(null, refresh) },
    "+ Add a commute",
  );

  if (!hasDevice()) {
    root.append(head, emptyState(), add);
    return;
  }
  root.append(loading("Loading your commutes…"));
  try {
    const [commutes, push] = await Promise.all([api.commutes(), pushState()]);
    if (signal.aborted) return;
    clear(root);
    root.append(head);
    if (commutes.length && push !== "subscribed") {
      root.append(
        h(
          "a",
          { class: "banner", href: "#settings" },
          push === "unsupported"
            ? "This browser can't show notifications. On iPhone, add the app to your Home Screen first."
            : "Turn on notifications so we can alert you →",
        ),
      );
    }
    root.append(...(commutes.length ? commutes.map((c) => commuteCard(c, refresh)) : [emptyState()]), add);
  } catch (err) {
    if (signal.aborted) return;
    clear(root);
    root.append(head, problem(err, refresh));
  }
}

function emptyState(): HTMLElement {
  return h(
    "div",
    { class: "empty card" },
    h("p", {}, "No commutes yet."),
    h(
      "p",
      { class: "muted" },
      "Add the train you take, where you get on and off, and when. For example: the F from Jay St to W 4 St, weekdays 8:00–9:00 AM.",
    ),
  );
}

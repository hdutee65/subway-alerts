import { type Commute, type CommuteIn, type NotificationOut, api, hasDevice } from "../api";
import { bullet } from "../bullets";
import { clear, h, toast } from "../dom";
import { agoLabel, describeDays, directionLabel, formatWindow, minutesLabel, severityClass } from "../format";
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

const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Weekday (0 = Monday) and minutes after midnight in New York, where the trains are. */
function nyNow(now: Date): { day: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    day: Math.max(0, DAY_NAMES.indexOf(get("weekday"))),
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
  };
}

const toMinutes = (hhmm: string) => {
  const [hh = "0", mm = "0"] = hhmm.split(":");
  return Number(hh) * 60 + Number(mm);
};

/**
 * When we next start watching this commute: its window opens `lead_minutes` before the
 * start time on one of its days. "now" while it's open, null if it has no days.
 */
export function nextWatch(
  c: Pick<Commute, "days" | "start" | "end" | "lead_minutes">,
  now = new Date(),
): string | null {
  if (!c.days.length) return null;
  const { day, minutes } = nyNow(now);
  const open = toMinutes(c.start) - c.lead_minutes;
  const close = toMinutes(c.end);
  if (c.days.includes(day) && minutes >= open && minutes < close) return "now";
  for (let ahead = 0; ahead <= 7; ahead++) {
    const d = (day + ahead) % 7;
    if (!c.days.includes(d) || (ahead === 0 && minutes >= open)) continue;
    const at = Math.max(0, open);
    const time = new Date(2000, 0, 1, Math.floor(at / 60), at % 60).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
    });
    return ahead === 0 ? `today ${time}` : ahead === 1 ? `tomorrow ${time}` : `${DAY_NAMES[d]} ${time}`;
  }
  return null;
}

/** The next trains for each leg, right on the card, refreshed while it's on screen. */
async function loadLive(c: Commute, box: HTMLElement, badge: HTMLElement): Promise<void> {
  try {
    const live = await api.live(c.id);
    if (live.watching_now) {
      badge.className = "watch-badge is-live";
      badge.textContent = "Watching now";
    }
    box.replaceChildren(
      ...live.legs.map((leg) => {
        const worst = Math.max(0, ...leg.alerts.filter((a) => a.active_now).map((a) => a.severity));
        return h(
          "div",
          { class: "live-leg" },
          h(
            "p",
            { class: "live-head" },
            bullet(leg.route, "sm"),
            h("span", {}, ` ${leg.origin_name} `),
            h("span", { class: "muted small" }, directionLabel(leg.direction)),
            worst >= 1
              ? h("span", { class: `leg-sev sev-${severityClass(worst)}` }, STATUS[worst] ?? "Alert")
              : h("span", { class: "leg-sev sev-good" }, "Good service"),
          ),
          !leg.feed_ok
            ? h("p", { class: "muted small" }, "Live arrivals are unavailable right now.")
            : leg.arrivals.length
              ? h(
                  "ol",
                  { class: "arrivals", "aria-label": "Next trains" },
                  leg.arrivals.map((a, i) => h("li", { class: i === 0 ? "is-next" : "" }, minutesLabel(a.minutes))),
                )
              : h("p", { class: "muted small" }, "No trains predicted in the next hour."),
          leg.alerts.some((a) => a.severity >= 1)
            ? h(
                "details",
                { class: "leg-alerts" },
                h("summary", {}, `${leg.alerts.length} alert${leg.alerts.length > 1 ? "s" : ""} on this line`),
                h("div", { class: "alert-list" }, leg.alerts.map(alertCard)),
              )
            : null,
        );
      }),
    );
  } catch (err) {
    if (!box.firstChild || box.querySelector(".loading-line")) {
      box.replaceChildren(problem(err, () => void loadLive(c, box, badge)));
    }
  }
}

const STATUS = ["Good service", "Planned work", "Delays", "Suspended"];

function commuteCard(c: Commute, refresh: () => void, last: NotificationOut | undefined): HTMLElement {
  const watch = c.enabled ? nextWatch(c) : null;
  const badge = h(
    "span",
    { class: `watch-badge${watch === "now" ? " is-live" : ""}` },
    !c.enabled ? "Alerts paused" : watch === "now" ? "Watching now" : watch ? `Next watch: ${watch}` : "No days set",
  );
  const live = h("div", { class: "live" }, h("p", { class: "muted small loading-line" }, "Loading next trains…"));
  void loadLive(c, live, badge);
  // Keep the times fresh while the card is on screen (and the app is in front).
  const timer = setInterval(() => {
    if (!live.isConnected) return clearInterval(timer);
    if (document.visibilityState === "visible") void loadLive(c, live, badge);
  }, 60_000);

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
  const first = c.legs[0];
  const final = c.legs[c.legs.length - 1];
  const planHref = first && final ? `#plan?from=${first.origin}&to=${final.destination}` : "#plan";
  return h(
    "article",
    { class: `card commute${c.enabled ? "" : " paused"}` },
    h(
      "div",
      { class: "commute-head" },
      h("div", {}, h("h2", {}, c.name), badge),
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
      { class: "muted small" },
      `${describeDays(c.days)} · ${formatWindow(c.start, c.end)}`,
      c.lead_minutes ? ` · alerts from ${c.lead_minutes} min before` : "",
    ),
    live,
    last
      ? h(
          "p",
          { class: "last-alert small" },
          h("strong", {}, "Last alert "),
          h("span", { class: "muted" }, agoLabel(Date.parse(last.created_at) / 1000)),
          ": ",
          last.title,
        )
      : null,
    h(
      "div",
      { class: "card-actions" },
      h("a", { class: "btn btn-primary", href: planHref }, "Plan this trip →"),
      h("button", { class: "btn btn-ghost", type: "button", onclick: () => openEditor(c, refresh) }, "Edit"),
    ),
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
    h("p", { class: "muted" }, "Your regular trips, watched for you. Each card shows your next trains."),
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
    const [commutes, push, sent, email] = await Promise.all([
      api.commutes(),
      pushState(),
      api.notifications().catch(() => [] as NotificationOut[]),
      api.email().catch(() => null), // alerts by email count as a way to reach you
    ]);
    if (signal.aborted) return;
    clear(root);
    root.append(head);
    if (commutes.length && push !== "subscribed" && !email?.confirmed) {
      root.append(
        h(
          "a",
          { class: "banner", href: "#settings" },
          push === "unsupported"
            ? "This browser can't show notifications. Settings has other ways to get alerts →"
            : "Turn on notifications so we can alert you →",
        ),
      );
    }
    // Newest first from the server: the first one per commute is its last alert.
    const lastFor = (id: number) => sent.find((n) => n.commute_id === id);
    root.append(
      ...(commutes.length ? commutes.map((c) => commuteCard(c, refresh, lastFor(c.id))) : [emptyState()]),
      add,
    );
  } catch (err) {
    if (signal.aborted) return;
    clear(root);
    root.append(head, problem(err, refresh));
  }
}

function emptyState(): HTMLElement {
  const step = (n: string, title: string, text: string) =>
    h(
      "li",
      {},
      h("span", { class: "empty-step-n", "aria-hidden": "true" }, n),
      h("div", {}, h("strong", {}, title), h("span", { class: "muted" }, text)),
    );
  return h(
    "div",
    { class: "empty card commute-empty" },
    h(
      "div",
      { class: "commute-empty-art", "aria-hidden": "true" },
      bullet("F", "lg"),
      h("span", { class: "commute-empty-track" }),
      "🔔",
    ),
    h("p", { class: "commute-empty-title" }, "No commutes yet."),
    h(
      "ol",
      { class: "empty-steps" },
      step("1", "Add your train", "Like the F from Jay St to W 4 St."),
      step("2", "Pick when you ride", "Weekdays 8:00–9:00 AM, for example."),
      step("3", "Hear before you leave", "Delays, suspensions or a long wait get a notification."),
    ),
  );
}

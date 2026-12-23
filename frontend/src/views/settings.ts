import { clearPlaces } from "../saved-places";
import { icon } from "../icons";
import { api, hasDevice } from "../api";
import { clear, h, toast } from "../dom";
import { type Theme, getTheme, setTheme } from "../theme";
import { emailCard, handleEmailLink } from "./email";
import { type PushStatus, disablePush, enablePush, isIosBrowserTab, isNativeApp, pushHelp, pushState } from "../push";

const PUSH_TEXT: Record<PushStatus, string> = {
  subscribed: "Notifications are on for this device.",
  off: "Notifications are off.",
  denied: "Notifications are blocked.",
  unsupported: "Notifications can't work in this browser window.",
  "server-off": "The server hasn't been set up to send notifications yet.",
};

export async function renderSettings(root: HTMLElement, signal: AbortSignal): Promise<void> {
  const pushBox = h("section", { class: "card settings-card" });
  const historyBox = h("section", { class: "card settings-card" });
  const statsLine = h("p", { class: "muted small" });

  const drawPush = async (status?: PushStatus) => {
    let state = status ?? (await pushState());
    // Say up front when the server can't send, rather than after the button is pressed.
    if (state === "off") {
      const meta = await api.meta().catch(() => undefined);
      if (meta && !meta.push_enabled) state = "server-off";
    }
    if (signal.aborted) return;
    clear(pushBox);
    pushBox.append(
      h("h2", {}, icon("bell", 18), "Notifications"),
      h("p", { "data-testid": "push-status" }, PUSH_TEXT[state]),
    );
    const help = pushHelp(state);
    const steps = help.steps.length
      ? h(
          "ol",
          { class: "push-steps" },
          help.steps.map((t) => h("li", {}, t)),
        )
      : null;
    if (state === "subscribed") {
      pushBox.append(
        h("details", { class: "push-help" }, h("summary", {}, "Test didn't show up?"), h("p", {}, help.why), steps),
      );
    } else if (
      state !== "off" &&
      state !== "server-off" &&
      !isNativeApp() &&
      !(state === "unsupported" && isIosBrowserTab())
    ) {
      pushBox.append(h("div", { class: "push-help", "data-testid": "push-help" }, h("p", {}, help.why), steps));
    }
    if (isNativeApp() || isIosBrowserTab()) pushBox.append(homeScreenGuide(isNativeApp()));
    if (state === "off") {
      pushBox.append(
        h(
          "button",
          {
            class: "btn btn-primary",
            type: "button",
            onclick: async () => {
              try {
                await drawPush(await enablePush());
              } catch (err) {
                toast(err instanceof Error ? err.message : "Couldn't turn on notifications", "error");
              }
            },
          },
          "Turn on notifications",
        ),
      );
    }
    if (state === "subscribed") {
      pushBox.append(
        h(
          "div",
          { class: "card-actions" },
          h(
            "button",
            {
              class: "btn",
              type: "button",
              onclick: async () => {
                try {
                  const { delivered } = await api.testPush();
                  toast(
                    delivered ? "Test sent. It should appear in a few seconds." : "The push service didn't accept it.",
                  );
                } catch (err) {
                  toast(err instanceof Error ? err.message : "Test failed", "error");
                }
              },
            },
            "Send a test",
          ),
          h(
            "button",
            {
              class: "btn btn-ghost",
              type: "button",
              onclick: async () => {
                await disablePush();
                await drawPush();
              },
            },
            "Turn off",
          ),
        ),
      );
    }
  };

  const drawHistory = async () => {
    clear(historyBox);
    historyBox.append(h("h2", {}, icon("clock", 18), "Recent alerts"));
    if (!hasDevice()) {
      historyBox.append(h("p", { class: "muted" }, "Nothing yet."));
      return;
    }
    try {
      const items = await api.notifications();
      historyBox.append(
        items.length
          ? h(
              "ul",
              { class: "history" },
              items.map((n) =>
                h(
                  "li",
                  {},
                  h("strong", {}, n.title),
                  h("span", {}, n.body),
                  h("time", { datetime: n.created_at, class: "muted small" }, new Date(n.created_at).toLocaleString()),
                ),
              ),
            )
          : h("p", { class: "muted" }, "No alerts sent yet. That's a good thing."),
      );
    } catch {
      historyBox.append(h("p", { class: "muted" }, "Couldn't load alert history."));
    }
  };

  root.append(
    h("header", { class: "view-head" }, h("h1", {}, "Settings")),
    appearance(),
    pushBox,
    emailCard(signal),
    historyBox,
    h(
      "section",
      { class: "card settings-card" },
      h("h2", {}, icon("lock", 18), "Privacy"),
      h(
        "p",
        {},
        "No account and no tracking. Your commutes are tied to a random key stored in this browser. ",
        "An email address is kept only if you ask for alerts by email, used for nothing else, and removed with one tap. ",
        "The visit counter stores one number per day and nothing about who visited.",
      ),
      h(
        "p",
        { class: "muted small" },
        "Your location and the places you search are used for that one trip and never stored. ",
        "Address search looks up the text you type with NYC GeoSearch and OpenStreetMap (Photon), through our server, ",
        "so they never see who searched. Trips and stops outside New York City and Long Island, and live MTA bus times, ",
        "are looked up with Transitous the same way: it gets the points, rounded to about 10 meters, never who asked, ",
        "and keeps its logs for up to 2 days. Home, Work, recent places and recent trips stay on this phone.",
      ),
      h(
        "button",
        {
          class: "btn btn-ghost btn-small",
          type: "button",
          onclick: () => {
            clearPlaces();
            toast("Saved places and recent trips cleared");
          },
        },
        "Clear saved places and trips",
      ),
      statsLine,
      hasDevice()
        ? h(
            "button",
            {
              class: "btn btn-danger",
              type: "button",
              onclick: async () => {
                if (!confirm("Delete your commutes and notification settings from the server? This can't be undone."))
                  return;
                await disablePush().catch(() => undefined);
                await api.deleteDevice();
                toast("Your data was deleted");
                clear(root);
                void renderSettings(root, signal);
              },
            },
            "Delete my data",
          )
        : null,
    ),
    h(
      "section",
      { class: "card settings-card" },
      h("h2", {}, icon("train", 18), "About"),
      h(
        "p",
        {},
        "Built on the MTA's free real-time feeds. Not affiliated with or endorsed by the MTA. ",
        "Alerts can be late or wrong, so check official sources before you travel.",
      ),
      h(
        "p",
        {},
        h("a", { href: "https://github.com/hdutee65/subway-alerts", rel: "noopener" }, "Source code on GitHub"),
      ),
    ),
  );
  void handleEmailLink(); // opened from a link in one of our emails
  await Promise.all([drawPush(), drawHistory()]);
  api
    .stats()
    .then((s) => {
      const plural = (n: number) => `${n} visit${n === 1 ? "" : "s"}`;
      statsLine.textContent = `${plural(s.visits_today)} today · ${plural(s.visits_total)} since launch`;
    })
    .catch(() => undefined);
}

const THEMES: [Theme, string, string][] = [
  ["system", "◐", "Automatic"],
  ["light", "☀", "Light"],
  ["dark", "☾", "Dark"],
];

/** Light, dark, or follow the phone: three buttons, the chosen one lit. */
function appearance(): HTMLElement {
  const row = h("div", { class: "theme-pick", role: "group", "aria-label": "Appearance" });
  const draw = () =>
    row.replaceChildren(
      ...THEMES.map(([theme, icon, label]) =>
        h(
          "button",
          {
            type: "button",
            class: `theme-opt theme-${theme}${getTheme() === theme ? " is-on" : ""}`,
            "aria-pressed": String(getTheme() === theme),
            onclick: () => {
              setTheme(theme);
              draw();
            },
          },
          h("span", { class: "theme-swatch", "aria-hidden": "true" }, icon),
          label,
        ),
      ),
    );
  draw();
  return h(
    "section",
    { class: "card settings-card" },
    h("h2", {}, icon("palette", 18), "Appearance"),
    h("p", { class: "muted" }, "Automatic follows your phone's light or dark setting."),
    row,
  );
}

const SITE = "https://hdutee65.github.io/subway-alerts/";

/**
 * iPhone alerts come through the Home Screen web app: iOS lets a web app added to the
 * Home Screen send notifications (iOS 16.4+), while push in the App Store-style app would
 * need a paid Apple developer account. Spell out the steps, starting from wherever you are.
 */
function homeScreenGuide(native: boolean): HTMLElement {
  const step = (title: string, ...rest: (string | HTMLElement)[]) => h("li", {}, h("strong", {}, title), ...rest);
  const shareIcon = h("span", { class: "share-glyph", "aria-label": "Share" }, "⬆︎");
  return h(
    "div",
    { class: "hs-guide" },
    h("p", { class: "hs-guide-title" }, "Get alerts on your iPhone"),
    h(
      "ol",
      { class: "empty-steps hs-steps" },
      ...(native
        ? [
            step(
              "Open the site in Safari",
              // A link to another site leaves the app and opens in Safari.
              h(
                "a",
                { class: "btn btn-primary btn-small hs-open", href: SITE, target: "_blank", rel: "noopener" },
                "Open in Safari",
              ),
            ),
          ]
        : []),
      step(
        "Add it to your Home Screen",
        h("span", { class: "muted" }, "Tap ", shareIcon, " Share, then “Add to Home Screen”."),
      ),
      step(
        "Open it from the Home Screen",
        h("span", { class: "muted" }, "Go to Settings and tap Turn on notifications."),
      ),
      step(
        "Add your commutes there",
        h(
          "span",
          { class: "muted" },
          "The Home Screen app keeps its own list, and alerts come for the commutes in it.",
        ),
      ),
    ),
  );
}

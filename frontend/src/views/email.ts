// Alerts by email: for a browser that can't get notifications (a school laptop, an old
// Safari), or as well as them. The server confirms the address by a link before sending
// anything else; every alert has a link to stop them.
import { type EmailState, api, hasDevice } from "../api";
import { icon } from "../icons";
import { clear, h, toast } from "../dom";

/**
 * The links in our emails open Settings with a token: "#settings?confirm=…" or "?stop=…".
 * Post it, say what happened, and take the token out of the address bar and history.
 */
export async function handleEmailLink(): Promise<void> {
  const params = new URLSearchParams(location.hash.split("?")[1] ?? "");
  const confirm = params.get("confirm");
  const stop = params.get("stop");
  if (!confirm && !stop) return;
  history.replaceState(null, "", "#settings");
  try {
    if (confirm) {
      const { address } = await api.confirmEmail(confirm);
      toast(`Confirmed: alerts will also go to ${address}`);
    } else if (stop) {
      await api.stopEmail(stop);
      toast("Done: no more alert emails");
    }
  } catch (err) {
    toast(err instanceof Error ? err.message : "That link didn't work", "error");
  }
}

/** The Settings card. Hidden when the server has no email set up. */
export function emailCard(signal: AbortSignal): HTMLElement {
  const box = h("section", { class: "card settings-card email-card", hidden: true, "aria-label": "Email alerts" });
  let state: EmailState | null = null;

  const draw = () => {
    if (signal.aborted) return;
    clear(box);
    box.append(h("h2", {}, icon("mail", 18), "Email alerts"));
    if (state?.confirmed) {
      box.append(
        h("p", { "data-testid": "email-status" }, "Alerts also go to ", h("strong", {}, state.address), "."),
        h("button", { type: "button", class: "btn btn-ghost", onclick: remove }, "Stop emails"),
      );
      return;
    }
    if (state) {
      box.append(
        h(
          "p",
          { "data-testid": "email-status" },
          "Check ",
          h("strong", {}, state.address),
          " for a link to confirm it. Nothing else is sent until you do.",
        ),
      );
    } else {
      box.append(
        h(
          "p",
          { class: "muted" },
          "Get your commute alerts by email too. Works on any computer, even where browser notifications are blocked.",
        ),
      );
    }
    const input = h("input", {
      type: "email",
      class: "email-input",
      placeholder: "you@example.com",
      autocomplete: "email",
      "aria-label": "Email address",
      required: true,
      value: state?.address ?? "",
    });
    const send = h("button", { type: "submit", class: "btn btn-primary" }, state ? "Send again" : "Send link");
    const form = h("form", { class: "email-form" }, input, send);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      send.disabled = true;
      api
        .setEmail(input.value.trim())
        .then((s) => {
          state = s;
          toast(s.confirmed ? "That address is already confirmed" : "Sent. Open the link in the email to confirm.");
          draw();
        })
        .catch((err: unknown) => {
          toast(err instanceof Error ? err.message : "Couldn't send it", "error");
          send.disabled = false;
        });
    });
    box.append(form);
    if (state) box.append(h("button", { type: "button", class: "btn btn-ghost btn-small", onclick: remove }, "Remove"));
  };

  const remove = () => {
    api
      .deleteEmail()
      .then(() => {
        state = null;
        toast("No more alert emails");
        draw();
      })
      .catch(() => toast("Couldn't remove it", "error"));
  };

  void api
    .meta()
    .then(async (meta) => {
      if (!meta.email_enabled || signal.aborted) return;
      state = hasDevice() ? await api.email().catch(() => null) : null; // no device yet: no address
      box.hidden = false;
      draw();
    })
    .catch(() => undefined);
  return box;
}

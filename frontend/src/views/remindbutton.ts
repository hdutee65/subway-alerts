// The bell that reminds you to leave, for a trip or for one train or bus.

import { h, toast } from "../dom";
import { clockTime } from "../format";
import { icon } from "../icons";
import { haptic } from "../native";
import { isNativeApp } from "../push";
import { EARLY_S, cancelReminder, currentReminder, remindToLeave } from "../remind";

/**
 * A bell on the trip card: a notification a few minutes before you have to leave. Only
 * when there's time for one (not for "go now"); tap again to cancel.
 */
export function remindButton(leave: number, to: string): HTMLElement | null {
  if (leave - Date.now() / 1000 < EARLY_S + 120) return null;
  const btn = h("button", { type: "button", class: "hero-bell" }) as HTMLButtonElement;
  const draw = () => {
    const set = currentReminder();
    const on = !!set && Math.abs(set.at - (leave - EARLY_S)) < 120;
    btn.classList.toggle("is-on", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.setAttribute("aria-label", on ? `Reminder set for ${clockTime(set.at)}. Tap to cancel` : "Remind me to leave");
    btn.replaceChildren(icon("bell", 20));
  };
  btn.addEventListener("click", () => {
    haptic();
    if (btn.classList.contains("is-on")) {
      void cancelReminder().then(() => {
        toast("Reminder off");
        draw();
      });
      return;
    }
    void remindToLeave(leave, to).then((ok) => {
      const at = currentReminder()?.at;
      toast(
        ok && at
          ? `I'll remind you at ${clockTime(at)}${isNativeApp() ? "" : " (keep this page open)"}`
          : "Turn on notifications for this app to get reminders",
      );
      draw();
    });
  });
  draw();
  return btn;
}

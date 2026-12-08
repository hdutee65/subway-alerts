// "Remind me to leave": a notification a few minutes before you need to go.
// In the iPhone app it's a real scheduled notification (it comes even if the app is
// closed). On the website it can only fire while the page stays open, and says so.
import { isNativeApp } from "./push";

const ID = 4242; // one reminder at a time: a new one replaces the old
const KEY = "leave-reminder"; // { at, to } so the button can show it's set; no location
export const EARLY_S = 3 * 60; // remind this long before you have to leave

export interface Reminder {
  at: number; // unix seconds the notification shows
  to: string;
}

let webTimer = 0;

export function currentReminder(): Reminder | null {
  try {
    const r = JSON.parse(localStorage.getItem(KEY) ?? "null") as Reminder | null;
    return r && r.at * 1000 > Date.now() ? r : null;
  } catch {
    return null;
  }
}

/** Schedule it. Resolves to true if it's set, false if notifications are off. */
export async function remindToLeave(leaveAt: number, to: string): Promise<boolean> {
  const at = Math.max(Math.floor(Date.now() / 1000) + 30, leaveAt - EARLY_S);
  const mins = Math.max(1, Math.round((leaveAt - at) / 60));
  const title = "Time to leave";
  const body = `Leave in ${mins} min for ${to}.`;
  await cancelReminder();
  if (isNativeApp()) {
    const { LocalNotifications } = await import("@capacitor/local-notifications");
    const perm = await LocalNotifications.requestPermissions();
    if (perm.display !== "granted") return false;
    await LocalNotifications.schedule({
      notifications: [{ id: ID, title, body, schedule: { at: new Date(at * 1000), allowWhileIdle: true } }],
    });
  } else {
    if (!("Notification" in window)) return false;
    const ok = Notification.permission === "granted" || (await Notification.requestPermission()) === "granted";
    if (!ok) return false;
    webTimer = window.setTimeout(() => {
      new Notification(title, { body });
      localStorage.removeItem(KEY);
    }, Math.max(0, at * 1000 - Date.now()));
  }
  localStorage.setItem(KEY, JSON.stringify({ at, to } satisfies Reminder));
  return true;
}

export async function cancelReminder(): Promise<void> {
  localStorage.removeItem(KEY);
  clearTimeout(webTimer);
  if (isNativeApp()) {
    const { LocalNotifications } = await import("@capacitor/local-notifications");
    await LocalNotifications.cancel({ notifications: [{ id: ID }] }).catch(() => undefined);
  }
}

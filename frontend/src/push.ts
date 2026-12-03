// Web Push: ask permission, subscribe through the browser's push service, and hand the
// subscription to our server. The server then sends pushes signed with its VAPID key.
import { Capacitor } from "@capacitor/core";

import { api } from "./api";
import { base64UrlToBytes } from "./format";

export type PushStatus = "unsupported" | "denied" | "off" | "subscribed" | "server-off";

export function pushSupported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** True inside the native iPhone app (Capacitor), false on the website. */
export function isNativeApp(): boolean {
  return Capacitor.isNativePlatform();
}

/** iOS only allows web push for apps added to the Home Screen. */
export function isIosBrowserTab(): boolean {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const standalone = window.matchMedia("(display-mode: standalone)").matches;
  return ios && !standalone;
}

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
  if (!("serviceWorker" in navigator)) return undefined;
  return navigator.serviceWorker.getRegistration();
}

export async function pushState(): Promise<PushStatus> {
  if (!pushSupported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  return sub ? "subscribed" : "off";
}

export async function enablePush(): Promise<PushStatus> {
  if (!pushSupported()) return "unsupported";
  const meta = await api.meta();
  if (!meta.push_enabled || !meta.vapid_public_key) return "server-off";
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  const reg = (await registration()) ?? (await navigator.serviceWorker.ready);
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true, // browsers require every push to show a notification
      applicationServerKey: base64UrlToBytes(meta.vapid_public_key),
    }));
  await api.subscribe(sub.toJSON());
  return "subscribed";
}

export async function disablePush(): Promise<void> {
  const reg = await registration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  await api.unsubscribe(sub.toJSON()).catch(() => undefined);
  await sub.unsubscribe();
}

/** What the page can see about this browser, for explaining why push does or doesn't work. */
export interface PushEnv {
  ua: string;
  secure: boolean;
  serviceWorker: boolean;
  pushManager: boolean;
  notification: boolean;
}

export function currentEnv(): PushEnv {
  return {
    ua: navigator.userAgent,
    secure: window.isSecureContext,
    serviceWorker: "serviceWorker" in navigator,
    pushManager: "PushManager" in window,
    notification: "Notification" in window,
  };
}

type Browser = "chrome" | "edge" | "firefox" | "safari" | "other";

export function browserOf(ua: string): { name: Browser; label: string; mac: boolean; safariMajor?: number } {
  const mac = /Macintosh|Mac OS X/.test(ua) && !/iPhone|iPad|iPod/.test(ua);
  if (/Edg\//.test(ua)) return { name: "edge", label: "Edge", mac };
  if (/Firefox\//.test(ua)) return { name: "firefox", label: "Firefox", mac };
  if (/Chrome\/|Chromium\//.test(ua)) return { name: "chrome", label: "Chrome", mac };
  const safari = /Version\/(\d+)[\d.]* .*Safari\//.exec(ua);
  if (safari) return { name: "safari", label: "Safari", mac, safariMajor: Number(safari[1]) };
  return { name: "other", label: "your browser", mac };
}

const ALLOW_SITE: Record<Browser, string> = {
  chrome:
    "Click the icon at the left of the address bar, then Site settings, and set Notifications to Allow. " +
    "If it's greyed out with a building icon, whoever manages this computer (like a school) has blocked notifications.",
  edge: "Click the lock at the left of the address bar, then Permissions for this site, and set Notifications to Allow.",
  firefox: "Click the lock at the left of the address bar and clear “Send notifications: Blocked”.",
  safari: "Open Safari › Settings › Websites › Notifications and set this site to Allow.",
  other: "Allow notifications for this site in your browser's site settings.",
};

/**
 * Why notifications do or don't work here, and what to do about it, in plain steps.
 * The network (Wi-Fi or ethernet) never matters: pushes reach the browser through Apple's,
 * Google's or Mozilla's push service over whatever internet connection there is.
 */
export function pushHelp(state: PushStatus, env: PushEnv = currentEnv()): { why: string; steps: string[] } {
  const b = browserOf(env.ua);
  const macSettings = b.mac
    ? `On the Mac itself: System Settings › Notifications › ${b.name === "other" ? "your browser" : b.label}, turn on Allow notifications, and check Focus isn't on.`
    : "";
  switch (state) {
    case "unsupported":
      if (!env.secure)
        return {
          why: "This page isn't on a secure (https) address, and browsers only allow notifications on those.",
          steps: ["Open the https:// address of this site instead."],
        };
      if (b.name === "safari" && b.mac && (b.safariMajor ?? 0) < 16)
        return {
          why: "This version of Safari is too old for web notifications; they need Safari 16 or later.",
          steps: ["Update macOS (Safari updates with it), or open this site in Chrome, Edge or Firefox."],
        };
      if (!env.serviceWorker)
        return {
          why: `${b.label === "your browser" ? "This browser" : b.label} has turned off the background part that notifications need. That happens in private or incognito windows, and on computers whose owner (like a school) switched it off.`,
          steps: [
            "Open this site in a normal (not private) window.",
            "If it still says this, try another browser, or ask whoever manages this computer whether site notifications are blocked.",
          ],
        };
      return {
        why: "This browser doesn't support web notifications.",
        steps: ["Open this site in a recent Chrome, Edge, Firefox or Safari 16 or later."],
      };
    case "denied":
      return {
        why: "Notifications are blocked for this site, either by you earlier or by whoever manages this computer.",
        steps: [ALLOW_SITE[b.name], macSettings, "Then reload this page."].filter(Boolean),
      };
    case "server-off":
      return { why: "Nothing's wrong with your browser: the server isn't set up to send alerts yet.", steps: [] };
    case "off":
      return { why: "Your browser can get alerts. Turn them on and allow them when it asks.", steps: [] };
    case "subscribed":
      return {
        why: "If a test doesn't show up, something on this computer is hiding it:",
        steps: [
          macSettings,
          b.name === "chrome" || b.name === "edge" || b.name === "firefox"
            ? `${b.label} must be running to show alerts (closing its windows is fine; quitting it isn't).`
            : "",
          "Wi-Fi or ethernet doesn't matter. Alerts come through your browser's push service over any connection, but a school or work network can block that service; try once on another network to check.",
        ].filter(Boolean),
      };
  }
}

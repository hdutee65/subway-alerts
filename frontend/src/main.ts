import { setClock } from "./format";
import "./style.css";
import { countVisit } from "./api";
import { setRoutes } from "./bullets";
import { clear } from "./dom";
import { useNativeLocation } from "./locate";
import { applyTheme } from "./theme";
import { haptic, nativeReady } from "./native";
import { localPlanner } from "./offline/data";
import { renderCommutes } from "./views/commutes";
import { renderPlan } from "./views/plan";
import { warmMapLibrary } from "./views/routemap";
import { stations } from "./views/editor";
import { renderSettings } from "./views/settings";

applyTheme(); // light, dark or follow the phone, before anything draws
useNativeLocation(); // in the iPhone app, location goes through iOS, never the web view
import { renderStatus } from "./views/status";

setClock(Intl.DateTimeFormat().resolvedOptions().timeZone); // until an answer says which place it's about

type View = (root: HTMLElement, signal: AbortSignal) => Promise<void>;
const VIEWS: Record<string, View> = {
  status: renderStatus,
  plan: renderPlan,
  commutes: renderCommutes,
  settings: renderSettings,
};

const main = document.getElementById("view") as HTMLElement;
let current: AbortController | null = null;

function route(): void {
  // "#plan?from=A41&to=A32" is the plan view with a trip filled in.
  const name = location.hash.replace("#", "").split("?")[0] || "status";
  const view = VIEWS[name] ?? renderStatus;
  current?.abort(); // stop timers and ignore late responses from the previous view
  current = new AbortController();
  clear(main);
  for (const link of document.querySelectorAll<HTMLAnchorElement>("nav a")) {
    link.toggleAttribute("aria-current", link.hash === `#${name}`);
    if (link.hash === `#${name}`) link.setAttribute("aria-current", "page");
  }
  void view(main, current.signal);
  main.focus({ preventScroll: true });
}

window.addEventListener("hashchange", () => {
  haptic();
  route();
});
route();
void nativeReady(route);
// Maps are on most screens: fetch their code right away, while the first screen draws.
setTimeout(warmMapLibrary, 300);
countVisit();
// Real line colours come with the station list; load it in the background.
stations()
  .then((data) => setRoutes(data.routes))
  .catch(() => undefined);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => undefined);
  // Once the app is idle, fetch the schedule data and ask the service worker to keep a
  // copy of every file this page loaded, so the app and the planner work offline.
  const keepCopy = () => {
    setTimeout(() => {
      void localPlanner()
        .catch(() => undefined)
        .then(() => navigator.serviceWorker.ready)
        .then((reg) => {
          const urls = performance
            .getEntriesByType("resource")
            .map((e) => e.name)
            .filter((u) => u.startsWith(location.origin));
          reg.active?.postMessage({ type: "cache", urls: [location.href.split("#")[0], ...urls] });
        });
    }, 2000);
  };
  // The page may already have finished loading by the time this runs.
  if (document.readyState === "complete") keepCopy();
  else window.addEventListener("load", keepCopy);
}

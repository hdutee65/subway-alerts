import "./style.css";
import { countVisit } from "./api";
import { setRoutes } from "./bullets";
import { clear } from "./dom";
import { renderCommutes } from "./views/commutes";
import { stations } from "./views/editor";
import { renderSettings } from "./views/settings";
import { renderStatus } from "./views/status";

type View = (root: HTMLElement, signal: AbortSignal) => Promise<void>;
const VIEWS: Record<string, View> = { status: renderStatus, commutes: renderCommutes, settings: renderSettings };

const main = document.getElementById("view") as HTMLElement;
let current: AbortController | null = null;

function route(): void {
  const name = location.hash.replace("#", "") || "status";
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

window.addEventListener("hashchange", route);
route();
countVisit();
// Real line colours come with the station list; load it in the background.
stations()
  .then((data) => setRoutes(data.routes))
  .catch(() => undefined);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => undefined);
}

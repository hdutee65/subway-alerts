// Suggestions under a From/To box: matching stations first (from the app's own list, so
// they work offline), then addresses and landmarks from /api/places once there are a few
// letters to search for. Picking a place remembers its coordinates for the trip search.

import { type Place, api } from "../api";
import { bullet } from "../bullets";
import { h } from "../dom";
import { stationParts } from "../format";
import { icon } from "../icons";

const MAX_STATIONS = 5;
const MIN_PLACE_QUERY = 3;
const DEBOUNCE_MS = 300;
/** Labels say what riders call a line; its bullet needs the route behind the name. */
const ROUTE_OF: Record<string, string> = { SIR: "SI", LIRR: "LI0" };

export interface Suggestions {
  box: HTMLElement;
  /** The place picked for this box, if its text still matches it. */
  place(): Place | null;
  setPlace(place: Place | null): void;
}

/** Stations whose label contains the text, the ones that start with it first. */
export function matchStations(labels: string[], text: string, limit = MAX_STATIONS): string[] {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  const hits = labels.filter((l) => l.toLowerCase().includes(q));
  const starts = hits.filter((l) => l.toLowerCase().startsWith(q));
  return [...new Set([...starts, ...hits])].slice(0, limit);
}

export function suggestions(input: HTMLInputElement, labels: string[], onPick: () => void): Suggestions {
  const id = `suggest-${Math.random().toString(36).slice(2, 8)}`;
  const list = h("ul", { class: "suggest", id, role: "listbox", hidden: true });
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-controls", id);
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-autocomplete", "list");

  let picked: Place | null = null;
  let places: Place[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: AbortController | null = null;

  const close = () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
  };
  const choose = (text: string, place: Place | null) => {
    input.value = text;
    picked = place;
    close();
    onPick();
  };
  const option = (glyph: "train" | "pin", title: string, detail: string, routes: string[], pick: () => void) =>
    h(
      "li",
      { role: "option" },
      h(
        "button",
        {
          type: "button",
          class: "suggest-item",
          // Keep focus in the box so the blur handler doesn't close the list first.
          onpointerdown: (e: Event) => e.preventDefault(),
          onmousedown: (e: Event) => e.preventDefault(), // an iPhone moves focus on this one
          onclick: pick,
        },
        h("span", { class: "suggest-icon", "aria-hidden": "true" }, icon(glyph, 18)),
        h("span", { class: "suggest-text" }, h("strong", {}, title), detail ? h("small", {}, detail) : null),
        routes.length
          ? h(
              "span",
              { class: "suggest-lines" },
              routes.map((r) => bullet(ROUTE_OF[r] ?? r, "sm")),
            )
          : null,
      ),
    );

  const render = () => {
    const text = input.value.trim();
    const stations = matchStations(labels, text);
    list.replaceChildren(
      ...stations.map((label) => {
        const { name, routes } = stationParts(label);
        return option("train", name, "", routes, () => choose(label, null));
      }),
      ...places.map((p) => option("pin", p.name, p.detail, [], () => choose(p.name, p))),
    );
    const open = list.children.length > 0 && document.activeElement === input;
    list.hidden = !open;
    input.setAttribute("aria-expanded", String(open));
  };

  input.addEventListener("input", () => {
    if (picked && input.value !== picked.name) picked = null;
    places = [];
    render();
    clearTimeout(timer);
    inflight?.abort();
    const text = input.value.trim();
    if (text.length < MIN_PLACE_QUERY || navigator.onLine === false) return;
    timer = setTimeout(() => {
      const ctrl = new AbortController();
      inflight = ctrl;
      api
        .places(text, ctrl.signal)
        .then((found) => {
          if (ctrl.signal.aborted || input.value.trim() !== text) return; // a newer search is on its way
          places = found.slice(0, MAX_STATIONS);
          render();
        })
        .catch(() => undefined); // no places: the station list still works
    }, DEBOUNCE_MS);
  });
  input.addEventListener("focus", render);
  input.addEventListener("blur", () => setTimeout(close, 250));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
    if (e.key === "ArrowDown" && !list.hidden) {
      e.preventDefault();
      list.querySelector<HTMLButtonElement>("button")?.focus();
    }
  });
  list.addEventListener("keydown", (e) => {
    const items = [...list.querySelectorAll<HTMLButtonElement>("button")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") items[Math.min(items.length - 1, at + 1)]?.focus();
    else if (e.key === "ArrowUp") (at <= 0 ? input : items[at - 1])?.focus();
    else if (e.key === "Escape") input.focus();
    else return;
    e.preventDefault();
  });
  list.addEventListener("focusout", (e) => {
    if (!list.contains(e.relatedTarget as Node) && e.relatedTarget !== input) close();
  });

  return {
    box: list,
    place: () => (picked && input.value === picked.name ? picked : null),
    setPlace: (place) => {
      picked = place;
    },
  };
}

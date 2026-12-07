// Departure boards: the next trains of every line at a station, like the countdown clocks
// on the platform. Used for "Trains near me" on the plan screen and in the sheet that
// opens when you tap a stop. Boards refresh every 30 s while they're on screen, and the
// minutes count down in between from the time of the last answer.

import { type Board, type BusBoard, type BusStop, type DepartureStation, type DeparturesResponse, api } from "../api";
import { bullet, routeColor } from "../bullets";
import { h } from "../dom";

const REFRESH_MS = 30_000;

/**
 * "Walk there": walking directions to a stop in Apple Maps (Google Maps off Apple
 * devices). Only the stop's own spot goes in the link; the maps app finds you itself.
 */
export function walkThere(name: string, lat: number, lon: number, minutes: number | null): HTMLElement {
  const apple = /iPhone|iPad|Macintosh/.test(navigator.userAgent);
  const href = apple
    ? `https://maps.apple.com/?daddr=${lat},${lon}&dirflg=w&q=${encodeURIComponent(name)}`
    : `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}&travelmode=walking`;
  const a = h(
    "a",
    { class: "walk-there", href, target: "_blank", rel: "noopener", "aria-label": `Walk to ${name}` },
    h("span", { class: "walk-there-icon", "aria-hidden": "true" }),
    minutes ? `${minutes} min` : "Walk",
  );
  (a.firstElementChild as HTMLElement).innerHTML = WALKER;
  return a;
}

const WALKER =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><circle cx="13" cy="4" r="2"/><path d="M10.2 7.6 7 9.3V13h2v-2.5l1.4-.7-1.6 8.2L5 17.4l-.6 1.9 5.9 1.5 1.1-5.3 2.1 2V22h2v-6l-2.2-2.1.6-3.2A6 6 0 0 0 18 13v-2a4 4 0 0 1-3.4-2l-1-1.6a2 2 0 0 0-2.5-.8z"/></svg>';
const TICK_MS = 15_000;

/** Minutes until a train, counted down from when the board was fetched. */
export function minutesNow(minutes: number, fetchedAt: number, now: number): number {
  return Math.max(0, minutes - Math.floor((now - fetchedAt) / 60_000));
}

export function dueLabel(min: number): string {
  return min <= 0 ? "Now" : `${min}`;
}

/** Little radio waves by a time that comes from the train or bus itself, not the timetable. */
export function liveIcon(): HTMLElement {
  return h("span", { class: "live-sig", "aria-hidden": "true", title: "Live" }, h("span", {}), h("span", {}));
}

/** The big minutes on the right of a board row: first train large, the next ones small. */
function bigTimes(times: number[], live: boolean, label: string): HTMLElement {
  const [first, ...rest] = times;
  return h(
    "span",
    { class: "board-times", "aria-label": label },
    h(
      "span",
      { class: "board-first" },
      h("strong", { class: first !== undefined && first <= 1 ? "due" : "" }, dueLabel(first ?? 0)),
      live ? liveIcon() : null,
    ),
    h(
      "small",
      { class: "board-more" },
      first !== undefined && first > 0 ? "min" : "",
      rest.length ? ` · ${rest.slice(0, 2).join(", ")}` : "",
    ),
  );
}

function boardRow(board: Board, fetchedAt: number): HTMLElement {
  const times = board.minutes.map((m) => minutesNow(m, fetchedAt, Date.now()));
  const row = h(
    "li",
    { class: "board" },
    bullet(board.route, "lg"),
    h(
      "span",
      { class: "board-to" },
      h("strong", {}, "→ ", board.toward ?? (board.direction === "N" ? "Uptown" : "Downtown")),
      h("small", { class: "muted" }, board.live ? "Live" : "Timetable"),
    ),
    bigTimes(times, board.live, `Next trains in ${times.join(", ")} minutes`),
  );
  row.style.setProperty("--c", routeColor(board.route));
  return row;
}

export function stationBoards(
  station: DepartureStation,
  fetchedAt: number,
  onPick?: (s: DepartureStation) => void,
): HTMLElement {
  const title = onPick
    ? h("button", { type: "button", class: "board-station", onclick: () => onPick(station) }, station.name)
    : h("strong", { class: "board-station" }, station.name);
  return h(
    "section",
    { class: "boards" },
    h(
      "header",
      { class: "boards-head" },
      title,
      walkThere(station.name, station.lat, station.lon, station.walk_minutes),
    ),
    station.boards.length
      ? h(
          "ul",
          { class: "board-list" },
          station.boards.map((b) => boardRow(b, fetchedAt)),
        )
      : h("p", { class: "muted small" }, "No trains due right now."),
  );
}

/**
 * A live board that keeps itself fresh. `load` fetches; `draw` renders an answer into the
 * returned element. Stops refreshing once the element leaves the page.
 */
export function liveBoards(
  load: (signal: AbortSignal) => Promise<DeparturesResponse>,
  draw: (data: DeparturesResponse, fetchedAt: number) => HTMLElement[],
): HTMLElement {
  const box = h(
    "div",
    { class: "live-boards", "aria-live": "polite" },
    h("p", { class: "muted small" }, "Loading trains…"),
  );
  let data: DeparturesResponse | null = null;
  let fetchedAt = 0;
  let ctrl: AbortController | null = null;
  const render = () => data && box.replaceChildren(...draw(data, fetchedAt));
  const refresh = async () => {
    ctrl?.abort();
    ctrl = new AbortController();
    try {
      data = await load(ctrl.signal);
      fetchedAt = Date.now();
      render();
    } catch (err) {
      if (!data && !(err instanceof DOMException && err.name === "AbortError")) {
        box.replaceChildren(h("p", { class: "muted small" }, "Couldn't load train times. They need a connection."));
      }
    }
  };
  let ticks = 0;
  const timer = setInterval(() => {
    if (!box.isConnected) {
      clearInterval(timer);
      ctrl?.abort();
      return;
    }
    if (document.visibilityState !== "visible") return;
    ticks += 1;
    if ((ticks * TICK_MS) % REFRESH_MS === 0) void refresh();
    else render();
  }, TICK_MS);
  void refresh();
  return box;
}

/** The board for one station, for the stop sheet. */
export function stationBoard(stationId: string): HTMLElement {
  return liveBoards(
    (signal) => api.departures(stationId, signal),
    (data, fetchedAt) => {
      // A complex is several station ids with the same name: show their lines as one board.
      const boards = data.stations.flatMap((s) => s.boards).sort((a, b) => (a.minutes[0] ?? 99) - (b.minutes[0] ?? 99));
      const first = data.stations[0];
      const buses = busBoards(data.bus_stops ?? [], fetchedAt);
      if (!first) return [buses ?? h("p", { class: "muted small" }, "Nothing due right now.")];
      return [
        boards.length
          ? h(
              "ul",
              { class: "board-list" },
              boards.map((b) => boardRow(b, fetchedAt)),
            )
          : h("p", { class: "muted small" }, "No trains due right now."),
      ];
    },
  );
}

const HEADINGS: Record<string, string> = {
  N: "north",
  NE: "northeast",
  E: "east",
  SE: "southeast",
  S: "south",
  SW: "southwest",
  W: "west",
  NW: "northwest",
};

function busPill(board: BusBoard): HTMLElement {
  const pill = h("span", { class: "bus-pill", "aria-label": `${board.route} bus` }, board.route);
  pill.style.background = board.color ?? "#0039A6";
  pill.style.color = board.text_color ?? "#FFFFFF";
  return pill;
}

function busRow(board: BusBoard, fetchedAt: number): HTMLElement {
  const times = board.minutes.map((m) => minutesNow(m, fetchedAt, Date.now()));
  const row = h(
    "li",
    { class: "board" },
    busPill(board),
    h(
      "span",
      { class: "board-to" },
      h("strong", {}, "→ ", board.destination),
      h(
        "small",
        { class: "muted" },
        [
          board.agency === "NICE" ? "NICE" : null,
          board.live ? "Live" : board.minutes.length ? "Timetable" : null,
          board.every_minutes ? `every ${board.every_minutes} min` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    ),
    times.length
      ? bigTimes(times, board.live, `Next buses in ${times.join(", ")} minutes`)
      : h(
          "span",
          { class: "board-times" },
          h("small", { class: "muted" }, board.every_minutes ? `~${board.every_minutes} min` : "—"),
        ),
  );
  row.style.setProperty("--c", board.color ?? "#0039A6");
  return row;
}

/** Bus stops near you with their next buses, under the train boards. */
export function busBoards(stops: BusStop[], fetchedAt: number): HTMLElement | null {
  if (!stops.length) return null;
  return h(
    "section",
    { class: "boards bus-boards" },
    h("h3", { class: "boards-sub" }, "Buses"),
    ...stops.map((stop) =>
      h(
        "div",
        { class: "bus-stop" },
        h(
          "header",
          { class: "boards-head" },
          h(
            "span",
            { class: "bus-stop-name" },
            h("strong", {}, stop.name),
            stop.direction
              ? h("span", { class: "muted small" }, `buses heading ${HEADINGS[stop.direction] ?? stop.direction}`)
              : null,
          ),
          walkThere(stop.name, stop.lat, stop.lon, stop.walk_minutes),
        ),
        h(
          "ul",
          { class: "board-list" },
          stop.boards.map((b) => busRow(b, fetchedAt)),
        ),
      ),
    ),
  );
}

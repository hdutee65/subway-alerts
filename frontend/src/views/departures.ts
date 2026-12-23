// Departure boards: the next trains of every line at a station, like the countdown clocks
// on the platform. Used for "Trains near me" on the plan screen and in the sheet that
// opens when you tap a stop. Boards refresh every 30 s while they're on screen, and the
// minutes count down in between from the time of the last answer.

import { type Board, type BusBoard, type BusStop, type DeparturesResponse, api } from "../api";
import { bullet, routeColor, routeLabel } from "../bullets";
import { h } from "../dom";
import { openLineSheet } from "./linesheet";
import { nearLines } from "./nearby";
import { walkThere } from "./walkthere";

const REFRESH_MS = 30_000;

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
/** It's the button for its row: the click goes on up to the row, which opens the line. */
function bigTimes(times: number[], live: boolean, label: string): HTMLElement {
  const [first, ...rest] = times;
  return h(
    "button",
    { type: "button", class: "board-times", "aria-label": label },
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

function boardRow(board: Board, fetchedAt: number, open: () => void): HTMLElement {
  const times = board.minutes.map((m) => minutesNow(m, fetchedAt, Date.now()));
  const row = h(
    "li",
    { class: "board board-tap", onclick: open },
    bullet(board.route, "lg"),
    h(
      "span",
      { class: "board-to" },
      h("strong", {}, "→ ", board.toward ?? (board.direction === "N" ? "Uptown" : "Downtown")),
      h("small", { class: "muted" }, board.live ? "Live" : "Timetable"),
    ),
    bigTimes(
      times,
      board.live,
      `${routeLabel(board.route)} to ${board.toward ?? board.direction}, in ${times.join(", ")} minutes. Open`,
    ),
  );
  row.style.setProperty("--c", routeColor(board.route));
  return row;
}

/**
 * A live board that keeps itself fresh. `load` fetches; `draw` renders an answer into the
 * returned element; `redraw` draws the same answer again (something was tapped). Stops
 * refreshing once the element leaves the page.
 */
export function liveBoards(
  load: (signal: AbortSignal) => Promise<DeparturesResponse>,
  draw: (data: DeparturesResponse, fetchedAt: number) => HTMLElement[],
): { el: HTMLElement; redraw: () => void } {
  const box = h(
    "div",
    { class: "live-boards", "aria-live": "polite" },
    h("p", { class: "muted small" }, "Loading trains…"),
  );
  let data: DeparturesResponse | null = null;
  let fetchedAt = 0;
  let ctrl: AbortController | null = null;
  const render = () => {
    if (data) box.replaceChildren(...draw(data, fetchedAt));
  };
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
  return { el: box, redraw: render };
}

/** The board for one station, for the stop sheet. */
export function stationBoard(stationId: string): HTMLElement {
  let latest: { data: DeparturesResponse; fetchedAt: number } | null = null;
  const open = (route: string, toward: string | null) => {
    const get = () => {
      const line = latest && nearLines(latest.data).find((l) => l.route === route);
      return latest && line ? { line, fetchedAt: latest.fetchedAt } : null;
    };
    openLineSheet({ get, toward: toward ?? undefined });
  };
  return liveBoards(
    (signal) => api.departures(stationId, signal),
    (data, fetchedAt) => {
      latest = { data, fetchedAt };
      // A complex is several station ids with the same name: show their lines as one board.
      const boards = data.stations.flatMap((s) => s.boards).sort((a, b) => (a.minutes[0] ?? 99) - (b.minutes[0] ?? 99));
      const first = data.stations[0];
      const buses = busBoards(data.bus_stops ?? [], fetchedAt, open);
      if (!first) return [buses ?? h("p", { class: "muted small" }, "Nothing due right now.")];
      return [
        boards.length
          ? h(
              "ul",
              { class: "board-list" },
              boards.map((b) => boardRow(b, fetchedAt, () => open(b.route, b.toward))),
            )
          : h("p", { class: "muted small" }, "No trains due right now."),
      ];
    },
  ).el;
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
  const pill = h(
    "span",
    { class: "bus-pill", "aria-label": `${routeLabel(board.route)} bus` },
    routeLabel(board.route),
  );
  pill.style.background = board.color ?? "#0039A6";
  pill.style.color = board.text_color ?? "#FFFFFF";
  return pill;
}

function busRow(board: BusBoard, fetchedAt: number, open: () => void): HTMLElement {
  const times = board.minutes.map((m) => minutesNow(m, fetchedAt, Date.now()));
  const row = h(
    "li",
    { class: "board board-tap", onclick: open },
    busPill(board),
    h(
      "span",
      { class: "board-to" },
      h("strong", {}, "→ ", board.destination),
      h(
        "small",
        { class: "muted" },
        [
          board.agency !== "MTA" ? board.agency : null,
          board.live ? "Live" : board.minutes.length ? "Timetable" : null,
          board.every_minutes ? `every ${board.every_minutes} min` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    ),
    times.length
      ? bigTimes(
          times,
          board.live,
          `${routeLabel(board.route)} to ${board.destination}, in ${times.join(", ")} minutes. Open`,
        )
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
export function busBoards(
  stops: BusStop[],
  fetchedAt: number,
  open: (route: string, toward: string) => void,
): HTMLElement | null {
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
          stop.boards.map((b) => busRow(b, fetchedAt, () => open(b.route, b.destination))),
        ),
      ),
    ),
  );
}

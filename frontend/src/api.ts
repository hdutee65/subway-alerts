// Typed client for the FastAPI backend. Types mirror backend/app/schemas.py.

import { setRoutes } from "./bullets";
import { setClock } from "./format";

export interface Leg {
  route: string;
  origin: string;
  destination: string;
}

export interface LegOut extends Leg {
  origin_name: string;
  destination_name: string;
  direction: "N" | "S" | "?";
  stops: number;
}

export interface CommuteIn {
  name: string;
  legs: Leg[];
  days: number[]; // 0 = Monday ... 6 = Sunday
  start: string; // "07:30"
  end: string;
  lead_minutes: number;
  gap_alerts: boolean;
  enabled: boolean;
}

export interface Commute extends Omit<CommuteIn, "legs"> {
  id: number;
  legs: LegOut[];
}

export interface AlertOut {
  id: string;
  type: string;
  severity: number; // 0 info, 1 planned, 2 delays, 3 suspended
  header: string;
  description: string;
  routes: string[];
  active_now: boolean;
  periods: [number, number | null][];
}

export interface NearbyBus {
  route: string;
  name: string;
  color: string;
  text_color: string;
  agency: string;
  distance_m: number;
  lines: [number, number][][];
  label?: string; // printed on the bullet when it isn't the route id (Suffolk's "SCT-1" is "1")
}

export interface LineStatus {
  route: string;
  status: string;
  severity: number;
  alerts: AlertOut[];
}

export interface StatusResponse {
  feed_timestamp: number;
  lines: LineStatus[];
}

export interface RouteInfo {
  name: string;
  color: string;
  text_color: string;
  sort: number;
  label?: string; // elsewhere: what riders call it
  vehicle?: string;
}

export interface StationsResponse {
  routes: Record<string, RouteInfo>;
  stations: Record<string, { name: string; routes: string[] }>;
  route_stations: Record<string, string[]>;
}

export interface LegLive {
  route: string;
  origin_name: string;
  direction: string;
  arrivals: { route: string; minutes: number; time: number }[];
  feed_ok: boolean;
  alerts: AlertOut[];
}

export interface CommuteLive {
  commute_id: number;
  watching_now: boolean;
  legs: LegLive[];
}

export interface NotificationOut {
  id: number;
  commute_id: number;
  kind: string;
  title: string;
  body: string;
  created_at: string;
  delivered: number;
}

export interface PlanStop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  offset_s: number; // ride steps: seconds after the train leaves the first stop
}

export interface PlanStep {
  kind: "ride" | "walk";
  minutes: number;
  route: string | null;
  direction: "N" | "S" | null;
  toward: string | null;
  mode?: "subway" | "lirr" | "bus" | "other"; // ride steps; other: a train, tram or ferry elsewhere
  agency?: string | null; // buses: "MTA" or "NICE"; elsewhere, whoever runs it
  agency_url?: string | null;
  label?: string | null; // elsewhere: what riders call the line (`route` is only an id)
  track?: [number, number][] | null; // elsewhere: the real track, evenly many points between stops
  vehicle?: string | null;
  route_name?: string | null; // "Hempstead Branch"
  color?: string | null;
  text_color?: string | null;
  stops: PlanStop[];
  wait_minutes: number;
  departs_at?: number | null; // ride steps: when it leaves, unix seconds (older servers leave it out)
  live: boolean;
  next_trains: number[];
  alerts: AlertOut[];
  elevators?: ElevatorOutage[]; // ride steps: out where you get on or off (live plans only)
  accessible?: boolean[]; // ride steps: [boarding, leaving] station is step-free
  entrance?: Entrance | null; // walks from or to a point: the station entrance to use
  from_name: string | null;
  to_name: string | null;
  to_id: string | null;
}

/** What's wrong with the train rides left in a trip, in the order asked. */
export interface TripCheck {
  legs: { closed_from: number | null; skips_yours: boolean; alerts: AlertOut[] }[];
  alerts_ok: boolean;
}

/** One line and direction on a departure board (see backend /api/departures). */
export interface Board {
  route: string;
  direction: "N" | "S";
  toward: string | null;
  mode: "subway" | "lirr" | "other";
  color: string | null;
  text_color: string | null;
  minutes: number[];
  live: boolean;
  label?: string | null;
  vehicle?: string | null;
  agency?: string | null;
}

export interface DepartureStation {
  id: string;
  name: string;
  lat: number;
  lon: number;
  walk_minutes: number | null;
  boards: Board[];
}

/** The next buses of one route and destination at a stop (MTA Bus Time). */
export interface BusBoard {
  route: string;
  destination: string;
  color: string | null;
  text_color: string | null;
  minutes: number[]; // live (MTA Bus Time) or timetable (NICE); may be empty
  live: boolean;
  every_minutes: number | null; // scheduled gap at this hour
  agency: string | null; // "MTA" or "NICE"; elsewhere, whoever runs it
  label?: string | null;
  vehicle?: string | null;
}

export interface BusStop {
  code: string; // planner stop id: "BS308209", "NI4427"
  name: string;
  lat: number;
  lon: number;
  direction: string | null;
  walk_minutes: number | null; // none when the stop was asked for by id
  boards: BusBoard[];
}

export interface DeparturesResponse {
  generated_at: number;
  stations: DepartureStation[];
  bus_stops?: BusStop[];
  buses_enabled?: boolean;
  timezone?: string | null; // when it isn't New York's
}

/** A train's estimated position now (see backend/app/live.py). */
export interface LiveTrain {
  trip_id: string;
  route: string;
  direction: "N" | "S";
  lat: number;
  lon: number;
  next_stop: string;
  eta_s: number;
  at_station: boolean;
}

/** A bus on its way to a stop, from its own GPS. */
export interface LiveBus {
  lat: number;
  lon: number;
  minutes: number | null;
  distance: string | null; // "2 stops away"
}

/** A station entrance (MTA open data), nearest to where the walk starts or ends. */
export interface Entrance {
  lat: number;
  lon: number;
  kind: string; // "stairs", "elevator", "escalator", ...
  side: string | null; // "northeast"
}

/** An elevator out of service, from the MTA's elevator feed. */
export interface ElevatorOutage {
  station_name: string;
  serving: string;
  reason: string;
  until: number | null;
  alternative: string;
}

export interface PlanOption {
  total_minutes: number;
  arrive_at: number;
  transfers: number;
  worst_severity: number;
  steps: PlanStep[];
}

export interface PlanResponse {
  from_name: string;
  to_name: string;
  generated_at: number;
  options: PlanOption[];
  alerts_ok?: boolean; // false: the MTA's alerts couldn't be read, so closures may be missing
  offline?: boolean; // planned on the phone from the schedule (no signal)
  arrive_by?: number; // set by planArriveBy: the deadline the rider picked
  timezone?: string | null; // when it isn't New York's
  late?: boolean; // no trip makes that deadline; these are the earliest arrivals
}

/** A searched address or landmark. */
export interface Place {
  name: string;
  detail: string; // neighborhood or town
  lat: number;
  lon: number;
}

/** One end of a trip: a station id, or a point (a place if it has a name, else your location). */
export type TripEnd = string | { lat: number; lon: number; name?: string };

export interface Meta {
  vapid_public_key: string;
  push_enabled: boolean;
  email_enabled?: boolean; // older servers don't say
}

export interface EmailState {
  address: string;
  confirmed: boolean;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const BASE = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") ?? "";
const TOKEN_KEY = "subway-alerts:token";

export function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode: the app still works for this visit */
  }
}

/** FastAPI returns `detail` as a string, or a list of validation errors. */
function errorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      return detail
        .map((d: { msg?: string }) => (d.msg ?? "").replace(/^Value error, /, ""))
        .filter(Boolean)
        .join(". ");
    }
  }
  return fallback;
}

async function request<T>(path: string, init: RequestInit = {}, auth = false): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("Content-Type", "application/json");
  if (auth) headers.set("Authorization", `Bearer ${await deviceToken()}`);
  const resp = await fetch(BASE + path, { ...init, headers });
  if (resp.status === 401 && auth) {
    // The server no longer knows this device (e.g. the database was reset). Start fresh.
    storageSet(TOKEN_KEY, null);
  }
  if (!resp.ok) {
    let body: unknown = null;
    try {
      body = await resp.json();
    } catch {
      /* not JSON */
    }
    throw new ApiError(resp.status, errorMessage(body, `Request failed (${resp.status})`));
  }
  return (resp.status === 204 ? undefined : await resp.json()) as T;
}

let pendingToken: Promise<string> | null = null;

/** Anonymous device token, created on first use and kept in localStorage. */
export function deviceToken(): Promise<string> {
  const saved = storageGet(TOKEN_KEY);
  if (saved) return Promise.resolve(saved);
  pendingToken ??= request<{ token: string }>("/api/devices", { method: "POST" })
    .then(({ token }) => {
      storageSet(TOKEN_KEY, token);
      return token;
    })
    .finally(() => {
      pendingToken = null;
    });
  return pendingToken;
}

export const hasDevice = (): boolean => storageGet(TOKEN_KEY) !== null;

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });

type Named = Pick<PlanStep, "route" | "label" | "vehicle" | "color" | "text_color" | "route_name">;

/** Lines from outside our own network aren't in the station list: their names, colors and
 * time zone come with the answer that mentions them. */
function learnLines(lines: Named[], timezone: string | null | undefined): void {
  const found: Record<string, RouteInfo> = {};
  for (const l of lines)
    if (l.route && l.label)
      found[l.route] = {
        name: l.route_name ?? l.label,
        color: l.color ?? "#3d4f6b",
        text_color: l.text_color ?? "#FFFFFF",
        sort: 1000,
        label: l.label,
        vehicle: l.vehicle ?? "train",
      };
  setRoutes(found);
  setClock(timezone);
}

const learnPlan = (plan: PlanResponse): PlanResponse => {
  learnLines(
    plan.options.flatMap((o) => o.steps),
    plan.timezone,
  );
  return plan;
};
const learnBoards = (data: DeparturesResponse): DeparturesResponse => {
  learnLines(
    [...data.stations, ...(data.bus_stops ?? [])].flatMap((s): Named[] => s.boards),
    data.timezone,
  );
  return data;
};

/** Where you last looked, for ranking places near it first. Only while the app is open. */
let around: { lat: number; lon: number } | null = null;

export const api = {
  meta: () => request<Meta>("/api/meta"),
  /** Alerts by email too: where to (null: none), set (sends a confirmation link), remove. */
  email: () => request<EmailState | null>("/api/email", {}, true),
  setEmail: (address: string) => request<EmailState>("/api/email", { method: "PUT", ...json({ address }) }, true),
  deleteEmail: () => request<void>("/api/email", { method: "DELETE" }, true),
  /** The tokens from the links in an email (they work from any phone or browser). */
  confirmEmail: (token: string) => request<EmailState>("/api/email/confirm", { method: "POST", ...json({ token }) }),
  stopEmail: (token: string) => request<void>("/api/email/stop", { method: "POST", ...json({ token }) }),
  /** Every subway line, plus these MTA bus routes and LIRR branches when given (the ones near you). */
  status: (buses: string[] = [], lirr: string[] = [], signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (buses.length) params.set("buses", buses.join(","));
    if (lirr.length) params.set("lirr", lirr.join(","));
    const query = params.toString();
    return request<StatusResponse>(query ? `/api/status?${query}` : "/api/status", { signal });
  },
  stations: () => request<StationsResponse>("/api/stations"),
  /** Addresses and landmarks matching free text (see backend/app/places.py). */
  /** The street path for one walk, as [lon, lat] points; empty when it can't be had. POST keeps
   *  the points out of URLs. Through our server, like place search (backend/app/walks.py). */
  walk: (start: { lat: number; lon: number }, end: { lat: number; lon: number }, signal?: AbortSignal) =>
    request<{ coordinates: [number, number][] }>("/api/walk", { method: "POST", signal, ...json({ start, end }) }),
  /** Bus routes with a stop within walking distance of a point, with lines to draw (POST: no location in URLs). */
  busesNearby: (lat: number, lon: number) =>
    request<NearbyBus[]>("/api/buses/nearby", { method: "POST", ...json({ lat, lon }) }),
  places: (q: string, signal?: AbortSignal) =>
    request<Place[]>("/api/places", {
      method: "POST",
      signal,
      ...json({ q, ...(around && { lat: Number(around.lat.toFixed(1)), lon: Number(around.lon.toFixed(1)) }) }),
    }),
  /** Each end is a station id, or a point: your location (no name) or a place (named). */
  /** `at`: leave at this time (unix seconds) instead of now. A POST: where you are stays out of URLs. */
  plan: (from: TripEnd, to: TripEnd, signal?: AbortSignal, at?: number) => {
    const spot = (n: number) => Number(n.toFixed(5));
    const start =
      typeof from === "string"
        ? { from_station: from }
        : { lat: spot(from.lat), lon: spot(from.lon), from_label: from.name?.slice(0, 100) };
    const end =
      typeof to === "string"
        ? { to_station: to }
        : { to_lat: spot(to.lat), to_lon: spot(to.lon), to_label: to.name?.slice(0, 100) };
    return request<PlanResponse>("/api/plan", { method: "POST", signal, ...json({ ...start, ...end, at }) }).then(
      learnPlan,
    );
  },
  /** Is the rest of a trip still running? Lines and stops only, never where you are. */
  checkTrip: (legs: { route: string; direction: "N" | "S"; stops: string[] }[], signal?: AbortSignal) =>
    request<TripCheck>("/api/trip/check", { method: "POST", signal, ...json({ legs }) }),
  /** Next trains at a station (and its complex), or around a point (a POST, so where you are
   * stays out of URLs). `to`: only trains that stop there too. */
  departures: (at: string | { lat: number; lon: number }, signal?: AbortSignal, to?: string) => {
    if (typeof at !== "string") around = at;
    return (
      typeof at === "string"
        ? request<DeparturesResponse>(
            `/api/departures?${new URLSearchParams({ station: at, ...(to ? { to } : {}) }).toString()}`,
            { signal },
          )
        : request<DeparturesResponse>("/api/departures/near", {
            method: "POST",
            ...json({ lat: Number(at.lat.toFixed(5)), lon: Number(at.lon.toFixed(5)) }),
            signal,
          })
    ).then(learnBoards);
  },
  /** The address at a spot on the map, or null when nobody knows one. */
  placeAt: (at: { lat: number; lon: number }, signal?: AbortSignal) =>
    request<Place | null>("/api/places/at", { method: "POST", ...json({ lat: at.lat, lon: at.lon }), signal }),
  /** Where a route's next buses are, on their way to a stop (MTA only). */
  busesLive: (stop: string, route: string, signal?: AbortSignal) =>
    request<LiveBus[]>(`/api/buses/live?${new URLSearchParams({ stop, route }).toString()}`, { signal }),
  /** Where each train on these subway lines is now. */
  trains: (routes: string[], signal?: AbortSignal) =>
    request<{ generated_at: number; trains: LiveTrain[] }>(
      `/api/trains?${new URLSearchParams({ routes: routes.join(",") }).toString()}`,
      { signal },
    ),
  commutes: () => request<Commute[]>("/api/commutes", {}, true),
  createCommute: (c: CommuteIn) => request<Commute>("/api/commutes", { method: "POST", ...json(c) }, true),
  updateCommute: (id: number, c: CommuteIn) =>
    request<Commute>(`/api/commutes/${id}`, { method: "PUT", ...json(c) }, true),
  deleteCommute: (id: number) => request<void>(`/api/commutes/${id}`, { method: "DELETE" }, true),
  live: (id: number) => request<CommuteLive>(`/api/commutes/${id}/live`, {}, true),
  notifications: () => request<NotificationOut[]>("/api/notifications", {}, true),
  subscribe: (sub: PushSubscriptionJSON) =>
    request<void>("/api/push/subscribe", { method: "POST", ...json(sub) }, true),
  unsubscribe: (sub: PushSubscriptionJSON) =>
    request<void>("/api/push/unsubscribe", { method: "POST", ...json(sub) }, true),
  testPush: () => request<{ delivered: number }>("/api/push/test", { method: "POST" }, true),
  deleteDevice: async () => {
    await request<void>("/api/devices/me", { method: "DELETE" }, true);
    storageSet(TOKEN_KEY, null);
  },
  visit: () => request<void>("/api/visit", { method: "POST" }),
  stats: () => request<{ visits_today: number; visits_total: number; days_counted: number }>("/api/stats"),
};

/** Count this browser once per day, without cookies or identifiers. */
export function countVisit(today = new Date().toISOString().slice(0, 10)): void {
  const key = "subway-alerts:visited";
  if (storageGet(key) === today) return;
  storageSet(key, today);
  api.visit().catch(() => storageSet(key, null));
}

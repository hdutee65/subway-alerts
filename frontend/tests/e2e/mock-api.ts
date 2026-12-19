import type { Page, Route } from "@playwright/test";
import commute from "./fixtures/commute.json" with { type: "json" };
import live from "./fixtures/live.json" with { type: "json" };
import plan from "./fixtures/plan.json" with { type: "json" };
import placesPlan from "./fixtures/plan-places.json" with { type: "json" };
import stations from "./fixtures/stations.json" with { type: "json" };
import status from "./fixtures/status.json" with { type: "json" };

export interface MockState {
  commutes: (typeof commute)[];
  created: unknown[];
  email: { address: string; confirmed: boolean } | null;
}

const PLACES = [
  { name: "Barclays Center", detail: "620 Atlantic Avenue, Brooklyn", lat: 40.6825, lon: -73.9753 },
  { name: "Empire State Building", detail: "350 5th Avenue, Manhattan", lat: 40.7484, lon: -73.9857 },
];

/** Serve recorded API responses and keep a tiny in-memory list of commutes. */
export async function mockApi(
  page: Page,
  opts: { withCommute?: boolean; noSignal?: boolean; closed?: boolean } = {},
): Promise<MockState> {
  const state: MockState = { commutes: opts.withCommute ? [{ ...commute, id: 1 }] : [], created: [], email: null };
  if (opts.withCommute) {
    await page.addInitScript(() => localStorage.setItem("subway-alerts:token", "test-token"));
  }
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^.*\/api\//, "/api/");
    const method = req.method();
    if (opts.noSignal) return route.abort("internetdisconnected"); // like being in a tunnel
    if (path === "/api/status") {
      // LIRR branches asked for (the ones near you) come back with good service.
      const lirr = (new URL(req.url()).searchParams.get("lirr") ?? "").split(",").filter(Boolean);
      const lines = [
        ...status.lines,
        ...lirr.map((route) => ({ route, status: "Good service", severity: 0, alerts: [] })),
      ];
      return json(route, { ...status, lines, feed_timestamp: Math.floor(Date.now() / 1000) - 30 });
    }
    if (path === "/api/stations") return json(route, stations);
    const query = new URL(req.url()).searchParams;
    if (path === "/api/places") {
      const q = (query.get("q") ?? "").toLowerCase();
      return json(
        route,
        PLACES.filter((p) => p.name.toLowerCase().includes(q)),
      );
    }
    if (path === "/api/plan") {
      // Barclays Center to the Empire State Building when the trip is between places.
      const asked = req.postDataJSON() as { to_lat?: number } | null;
      const recorded = asked?.to_lat || (opts.closed && asked) ? placesPlan : plan;
      // Recorded at a fixed time; move it to now so the stop countdowns read like a live trip.
      const shift = Math.floor(Date.now() / 1000) - recorded.generated_at;
      const options = recorded.options.map((o) => ({ ...o, arrive_at: o.arrive_at + shift }));
      return json(route, { ...recorded, generated_at: recorded.generated_at + shift, options });
    }
    if (path === "/api/trip/check") {
      // Set opts.closed while a trip runs: the line closes at the stop after the first.
      const { legs } = req.postDataJSON() as { legs: unknown[] };
      const fine = { closed_from: null, skips_yours: false, alerts: [] };
      const shut = { closed_from: 1, skips_yours: false, alerts: [] };
      return json(route, { alerts_ok: true, legs: legs.map((_, i) => (opts.closed && i === 0 ? shut : fine)) });
    }
    if (path === "/api/places/at")
      return json(route, { name: "76 Nottingham Road", detail: "New Hyde Park", lat: 40.757, lon: -73.6787 });
    if (path === "/api/buses/live") return json(route, []);
    if (path === "/api/walk") {
      // Two blocks: east, then north. It starts and ends where it was asked to.
      const { start, end } = route.request().postDataJSON() as Record<"start" | "end", { lat: number; lon: number }>;
      return json(route, {
        coordinates: [
          [start.lon, start.lat],
          [end.lon, start.lat],
          [end.lon, end.lat],
        ],
      });
    }
    if (path === "/api/departures" || path === "/api/departures/near") {
      const near = path.endsWith("/near");
      const board = (route: string, direction: string, toward: string, minutes: number[]) => ({
        route,
        direction,
        toward,
        mode: "subway",
        color: null,
        text_color: null,
        minutes,
        live: true,
      });
      return json(route, {
        generated_at: Math.floor(Date.now() / 1000),
        stations: [
          {
            id: "L08",
            name: "Bedford Av",
            lat: 40.717304,
            lon: -73.956872,
            walk_minutes: near ? 2 : null,
            boards: [board("L", "N", "8 Av", [0, 5, 9]), board("L", "S", "Canarsie-Rockaway Pkwy", [3, 8])],
          },
        ],
        buses_enabled: true,
        bus_stops: near
          ? [
              {
                code: "BS305423",
                name: "Bedford Av/N 7 St",
                lat: 40.7178,
                lon: -73.9573,
                direction: "S",
                walk_minutes: 1,
                boards: [
                  {
                    route: "B62",
                    destination: "Downtown Brooklyn",
                    color: "#006CB7",
                    text_color: "#FFFFFF",
                    minutes: [4, 16],
                    live: true,
                    every_minutes: 10,
                    agency: "MTA",
                  },
                ],
              },
            ]
          : [],
      });
    }
    if (path === "/api/trains") return json(route, { generated_at: Math.floor(Date.now() / 1000), trains: [] });
    if (path === "/api/meta") return json(route, { vapid_public_key: "", push_enabled: false, email_enabled: true });
    // Email alerts: the token "good-token" confirms or stops; anything else has expired.
    if (path === "/api/email" && method === "GET") return json(route, state.email);
    if (path === "/api/email" && method === "PUT") {
      state.email = { address: (req.postDataJSON() as { address: string }).address, confirmed: false };
      return json(route, state.email);
    }
    if (path === "/api/email" && method === "DELETE") {
      state.email = null;
      return route.fulfill({ status: 204 });
    }
    if (path === "/api/email/confirm" || path === "/api/email/stop") {
      if ((req.postDataJSON() as { token: string }).token !== "good-token")
        return json(route, { detail: "That link has expired or was already used" }, 404);
      if (path.endsWith("stop")) {
        state.email = null;
        return route.fulfill({ status: 204 });
      }
      state.email = { address: state.email?.address ?? "rider@example.com", confirmed: true };
      return json(route, state.email);
    }
    if (path === "/api/visit") return route.fulfill({ status: 204 });
    if (path === "/api/stats") return json(route, { visits_today: 1, visits_total: 1, days_counted: 1 });
    if (path === "/api/devices" && method === "POST") return json(route, { token: "test-token" }, 201);
    if (path === "/api/notifications") return json(route, []);
    if (path === "/api/commutes" && method === "GET") return json(route, state.commutes);
    if (path === "/api/commutes" && method === "POST") {
      const body = req.postDataJSON();
      state.created.push(body);
      const leg = body.legs[0];
      const saved = {
        ...commute,
        ...body,
        id: state.commutes.length + 1,
        legs: [
          {
            ...leg,
            origin_name: stations.stations[leg.origin as keyof typeof stations.stations]?.name ?? leg.origin,
            destination_name:
              stations.stations[leg.destination as keyof typeof stations.stations]?.name ?? leg.destination,
            direction: "N",
            stops: 7,
          },
        ],
      };
      state.commutes.push(saved);
      return json(route, saved, 201);
    }
    if (/^\/api\/commutes\/\d+\/live$/.test(path)) return json(route, live);
    return json(route, { detail: `not mocked: ${method} ${path}` }, 500);
  });
  return state;
}

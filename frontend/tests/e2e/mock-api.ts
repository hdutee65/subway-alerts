import type { Page, Route } from "@playwright/test";
import commute from "./fixtures/commute.json" with { type: "json" };
import live from "./fixtures/live.json" with { type: "json" };
import plan from "./fixtures/plan.json" with { type: "json" };
import stations from "./fixtures/stations.json" with { type: "json" };
import status from "./fixtures/status.json" with { type: "json" };

export interface MockState {
  commutes: (typeof commute)[];
  created: unknown[];
}

/** Serve recorded API responses and keep a tiny in-memory list of commutes. */
export async function mockApi(
  page: Page,
  opts: { withCommute?: boolean; noSignal?: boolean } = {},
): Promise<MockState> {
  const state: MockState = { commutes: opts.withCommute ? [{ ...commute, id: 1 }] : [], created: [] };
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
    if (path === "/api/status") return json(route, { ...status, feed_timestamp: Math.floor(Date.now() / 1000) - 30 });
    if (path === "/api/stations") return json(route, stations);
    if (path === "/api/plan") {
      // Recorded at a fixed time; move it to now so the stop countdowns read like a live trip.
      const shift = Math.floor(Date.now() / 1000) - plan.generated_at;
      const options = plan.options.map((o) => ({ ...o, arrive_at: o.arrive_at + shift }));
      return json(route, { ...plan, generated_at: plan.generated_at + shift, options });
    }
    if (path === "/api/meta") return json(route, { vapid_public_key: "", push_enabled: false });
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

import { type Page, expect, test } from "@playwright/test";
import { mockApi } from "./mock-api";

/** With several ways to go the options start folded; open the first to see its steps. */
async function openFirstRoute(page: Page): Promise<void> {
  const head = page.locator(".route-head").first();
  await expect(head).toBeVisible();
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
}

test("status board shows every line and opens alerts", async ({ page }) => {
  await mockApi(page);
  await page.goto("./");
  await expect(page.getByRole("heading", { name: "Line status" })).toBeVisible();
  // A long planned-work list folds after three lines, and opens with one tap.
  const more = page.getByRole("button", { name: /more with planned work/ });
  await expect(more).toBeVisible();
  await more.click();
  await expect(more).toHaveCount(0);
  await expect(page.getByRole("button", { name: / train / })).toHaveCount(26);

  const six = page.getByRole("button", { name: "6 train Delays" });
  await expect(six).toBeVisible();
  await six.click();
  await expect(page.getByRole("heading", { name: /Lexington Avenue Local/ })).toBeVisible();
  await expect(page.locator(".line-detail .alert-card").first()).toBeVisible();
});

test("status shows only the lines near you, and every line on request", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.718, longitude: -73.958 }); // by Bedford Av (L)
  await mockApi(page);
  await page.goto("./");
  await expect(page.getByText(/^Near Bedford Av/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Near me" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /^L train/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^6 train/ })).toHaveCount(0);

  await page.getByRole("button", { name: "All subway lines" }).click();
  await page.getByRole("button", { name: /more with planned work/ }).click();
  await expect(page.getByRole("button", { name: / train / })).toHaveCount(26);
});

test("status: tap a time near you, or a count, or pick another place", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.718, longitude: -73.958 });
  await mockApi(page);
  await page.goto("./");
  // The next trains and buses are on the page, and the arrival time opens the line.
  await page.getByRole("button", { name: /^B62 to Downtown Brooklyn .*Open$/ }).click();
  const line = page.getByRole("dialog", { name: "B62 bus" });
  await expect(line.getByRole("button", { name: /^4 min/ })).toBeVisible();
  await line.getByRole("button", { name: "Close" }).click();

  await page.getByRole("button", { name: /^Near Bedford Av/ }).click();
  await page.getByLabel("Where are you?").fill("hicks");
  await page.getByRole("option").first().getByRole("button").click();
  await expect(page.getByRole("button", { name: /^Near Hicksville/ })).toBeVisible();

  // "Go here" takes the stop to the trip planner.
  await page.getByRole("button", { name: /^L to 8 Av .*Open$/ }).click();
  await page.getByRole("dialog", { name: "L train" }).getByRole("button", { name: "Start here" }).click();
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("Bedford Av (L)");
});

test("out on Long Island, near me is the LIRR, not every subway line", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.7684, longitude: -73.5251 }); // Hicksville
  await mockApi(page);
  await page.goto("./");
  await expect(page.getByText(/^Near Hicksville/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Port Jefferson Branch/ })).toBeVisible();
  await expect(page.getByRole("button", { name: / train / })).toHaveCount(3); // three LIRR branches
  await expect(page.getByRole("button", { name: /^J train/ })).toHaveCount(0);
});

test("when location fails, you can type where you are", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.geolocation.getCurrentPosition = (_ok, fail) =>
      fail?.({ code: 2, message: "unavailable", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as never);
  });
  await mockApi(page);
  await page.goto("./");
  const where = page.getByRole("combobox", { name: "Where are you?" });
  await expect(where).toBeVisible();
  await where.fill("Hicksv");
  await page.getByRole("option", { name: /Hicksville/ }).click();
  await expect(page.getByText(/^Near Hicksville \(picked\)/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Ronkonkoma Branch/ })).toBeVisible();
});

test("add a commute and see next trains", async ({ page }) => {
  const state = await mockApi(page);
  await page.goto("./#commutes");
  await expect(page.getByText("No commutes yet")).toBeVisible();

  await page.getByRole("button", { name: "+ Add a commute" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Line").selectOption("F");
  await dialog.getByLabel("Get on at").selectOption({ label: "Jay St-MetroTech" });
  await dialog.getByLabel("Get off at").selectOption({ label: "W 4 St-Wash Sq" });
  await dialog.getByRole("button", { name: "Sat" }).click();
  await dialog.getByLabel("From", { exact: true }).fill("08:00");
  await dialog.getByLabel("To", { exact: true }).fill("09:00");
  await dialog.getByRole("button", { name: "Save" }).click();

  await expect(dialog).toBeHidden();
  expect(state.created).toEqual([
    expect.objectContaining({
      legs: [{ route: "F", origin: "A41", destination: "D20" }],
      days: [0, 1, 2, 3, 4, 5],
      start: "08:00",
      end: "09:00",
    }),
  ]);
  await expect(page.getByText("Jay St-MetroTech → W 4 St-Wash Sq")).toBeVisible();

  // The next trains show on the card by themselves, with the line's status and a way to plan it.
  await expect(page.getByRole("list", { name: "Next trains" }).getByRole("listitem")).toHaveCount(4);
  await expect(page.getByText("Watching now")).toBeVisible();
  await expect(page.getByRole("link", { name: "Plan this trip →" })).toHaveAttribute("href", "#plan?from=A41&to=D20");
});

test("editor requires stations before saving", async ({ page }) => {
  const state = await mockApi(page);
  await page.goto("./#commutes");
  await page.getByRole("button", { name: "+ Add a commute" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert")).toHaveText("Pick where you get on and off for each train.");
  expect(state.created).toEqual([]);
});

test("settings explain privacy and notification state", async ({ page }) => {
  await mockApi(page, { withCommute: true });
  await page.goto("./#settings");
  await expect(page.getByRole("heading", { name: "Privacy" })).toBeVisible();
  await expect(page.getByText("1 visit today · 1 visit since launch")).toBeVisible();
  await expect(page.getByTestId("push-status")).not.toBeEmpty();
});

test("no horizontal scrolling on any screen", async ({ page }) => {
  await mockApi(page, { withCommute: true });
  for (const view of ["status", "plan?from=L08&to=631", "commutes", "settings"]) {
    await page.goto(`./#${view}`);
    await expect(page.locator("main h1")).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, view).toBeLessThanOrEqual(0);
  }
});

test("plan a trip and save it as a commute", async ({ page }) => {
  const state = await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);

  const trip = page.getByRole("article");
  await expect(trip.getByText("Change platforms · 3 min")).toBeVisible();
  await trip.getByText("Change platforms · 3 min").click(); // opens the transfer directions
  await expect(trip.getByText(/Follow the signs for the/)).toBeVisible();
  await expect(trip.getByText("You've arrived")).toBeVisible();
  await expect(page).toHaveURL(/#plan\?from=L08&to=631$/);

  await trip.getByRole("button", { name: "Get alerts for this trip" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  expect(state.created).toEqual([
    expect.objectContaining({
      legs: [
        { route: "L", origin: "L08", destination: "L03" },
        { route: "4", origin: "635", destination: "631" },
      ],
    }),
  ]);
});

test("plans a trip on the phone when there is no signal", async ({ page }) => {
  await mockApi(page, { noSignal: true });
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);

  await expect(page.getByText(/No signal\. Planned on your phone/)).toBeVisible();
  const trip = page.getByRole("article").first();
  await expect(trip.locator(".tm-origin")).toContainText("Bedford Av");
  await expect(trip.getByText(/wait \(schedule\)/).first()).toBeVisible();
  await expect(trip.getByText("You've arrived")).toBeVisible();
});

test("starts from your location and points the way to the station", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.718, longitude: -73.958 }); // a block from Bedford Av
  await mockApi(page, { noSignal: true });
  await page.goto("./#plan");
  await page.getByLabel("To", { exact: true }).fill("59 St-Columbus Circle (A C B D)");
  await page.getByRole("button", { name: "Start from my location" }).click();
  await openFirstRoute(page);

  await expect(page.getByLabel("From", { exact: true })).toHaveValue("My location");
  await expect(page.getByText(/You're near Bedford Av/)).toBeVisible();
  const guide = page.locator(".compass-guide");
  await expect(guide).toContainText(/Head (north|south|east|west)/);
  await expect(guide).toContainText(/\d+ (ft|mi) · about \d+ min · there by/);
  await expect(guide).toContainText(/Train at .* (to spare|keep moving|next one)/);
  await expect(page.getByText(/Walk to Bedford Av · \d+ min/)).toBeVisible();
  // Every stop shows a countdown.
  await expect(page.locator(".tm-eta").first()).toHaveText(/in \d+ min|now/);
  await expect(page).toHaveURL(/#plan$/); // the location never goes in the URL
});

test("plans between any two places, not just stations", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  const from = page.getByLabel("From", { exact: true });
  await from.fill("Barclays");
  // Stations come first, then addresses and landmarks.
  const options = page.getByRole("option");
  await expect(options.first()).toContainText("Atlantic Av-Barclays Ctr");
  await page.getByRole("option", { name: /Barclays Center 620 Atlantic/ }).click();
  await expect(from).toHaveValue("Barclays Center");

  // Typed without picking a suggestion: the best match is used.
  await page.getByLabel("To", { exact: true }).fill("Empire State");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);

  const map = page.locator(".trip-map");
  await expect(map).toContainText("Start here");
  await expect(page.getByText(/Walk to Atlantic Av-Barclays Ctr · \d+ min/)).toBeVisible();
  await expect(map.locator(".tm-destination")).toContainText("Empire State Building");
  await expect(map.locator(".tm-destination")).toContainText("You've arrived");
  const lastWalk = page.locator(".tm-walkbox").last();
  await lastWalk.locator("summary").click();
  await expect(lastWalk).toContainText(/Leave 34 St-Herald Sq and head (north|south|east|west)/);
  await expect(page).toHaveURL(/#plan$/); // addresses stay out of the URL
});

test("saves Home and offers recent places for one-tap trips", async ({ page }) => {
  test.slow(); // two trips, each drawn on live maps: slow where maps render without a GPU
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);
  await page.getByRole("button", { name: "Home" }).click();
  await expect(page.getByRole("button", { name: "Home ✓" })).toBeVisible();

  await page.goto("./#status");
  await page.goto("./#plan");
  // The last trip comes back folded into one line; tap it to plan another.
  await page.getByRole("button", { name: "Edit trip" }).click();
  const quick = page.getByRole("group", { name: "Saved and recent places" });
  await expect(quick.getByRole("button", { name: "Home" })).toBeVisible();
  await expect(quick.getByRole("button", { name: /Bedford Av/ })).toBeVisible();

  // Tap a recent place for the start, then Home for the destination: the trip runs.
  await page.getByLabel("From", { exact: true }).fill("");
  await page.getByLabel("To", { exact: true }).fill("");
  await page.getByLabel("From", { exact: true }).focus();
  await quick.getByRole("button", { name: /Bedford Av/ }).click();
  await quick.getByRole("button", { name: "Home" }).click();
  await openFirstRoute(page);
  await expect(page.getByLabel("To", { exact: true })).toHaveValue("Grand Central-42 St (4 5 6)");
  await expect(page.locator(".trip-map")).toBeVisible();
});

test("opens the trip on a full-screen map and closes it", async ({ page }) => {
  await mockApi(page);
  // Map tiles come from the internet; the test only checks the map opens and closes.
  await page.route("https://tiles.openfreemap.org/**", (route) => route.abort());
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);
  await page.getByRole("button", { name: /Show on map/ }).click();
  const map = page.getByRole("dialog", { name: "Trip map" });
  await expect(map).toBeVisible();
  await map.getByRole("button", { name: "Close map" }).click();
  await expect(map).toBeHidden();
  await expect(page.getByRole("article").first()).toBeVisible();
});

test("the trip map draws, styles and flies through without errors", async ({ page }) => {
  // A stand-in for the OpenFreeMap style with the same layer names (no tiles needed), so
  // the parks, sky, light, landmark and fly-through code all run for real.
  const style = {
    version: 8,
    sources: { openmaptiles: { type: "vector", tiles: ["https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf"] } },
    glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
    layers: [
      { id: "background", type: "background", paint: { "background-color": "#f2f3f0" } },
      {
        id: "water",
        type: "fill",
        source: "openmaptiles",
        "source-layer": "water",
        paint: { "fill-color": "#c2d6e6" },
      },
      { id: "building", type: "fill", source: "openmaptiles", "source-layer": "building" },
      { id: "highway_minor", type: "line", source: "openmaptiles", "source-layer": "transportation" },
      {
        id: "highway-name-minor",
        type: "symbol",
        source: "openmaptiles",
        "source-layer": "transportation_name",
        layout: { "text-field": "{name}" },
      },
    ],
  };
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await mockApi(page, { noSignal: true }); // planned on the phone: stops come with coordinates
  await page.route("https://tiles.openfreemap.org/styles/**", (route) => route.fulfill({ json: style }));
  await page.route("https://tiles.openfreemap.org/{t,fonts}/**", (route) => route.fulfill({ status: 204 }));
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);
  await page.getByRole("button", { name: /Show on map/ }).click();
  const map = page.getByRole("dialog", { name: "Trip map" });
  // WebGL in headless Chrome is slow when the machine is busy: give the map room to load.
  await expect(map.locator("canvas")).toBeVisible({ timeout: 15_000 });
  await expect(map.getByRole("status")).toBeHidden({ timeout: 15_000 }); // loaded, no "needs a connection"
  await map.getByRole("button", { name: /Fly through/ }).click();
  await expect(map.getByRole("button", { name: /Pause/ })).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2500); // a couple of seconds of flying
  // MapLibre itself can throw on Playwright's synthetic mouse in headless Chrome; ignore that.
  expect(errors.filter((e) => !/reading '0'/.test(e))).toEqual([]);
});

test("GO mode walks you through the trip", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);
  await page.getByRole("button", { name: /Start trip/ }).click();
  const go = page.getByRole("dialog", { name: "Trip in progress" });
  await expect(go.getByRole("heading", { name: /Board the L train/ })).toBeVisible();
  await go.getByRole("button", { name: "I'm on the train" }).click();
  await expect(go.getByRole("heading", { name: /stops? to go|next stop/ })).toBeVisible();
  await expect(go.getByRole("list", { name: "Stops on this train" })).toContainText("Bedford Av");
  await go.getByRole("group", { name: "Was it on time?" }).getByRole("button", { name: "On time" }).click();
  await expect(go.getByText("Was it on time?")).toBeHidden();
  await expect(go.getByRole("list", { name: "Next steps" })).toContainText("Arrive about");
  await go.getByRole("button", { name: "I got off" }).click();
  await expect(go.getByRole("heading", { name: /Walk to/ })).toBeVisible();
  await go.getByRole("button", { name: "End trip" }).click();
  await expect(go).toBeHidden();
});

test("walking directions stay in the app, turn by turn", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.689, longitude: -73.99 });
  await mockApi(page);
  await page.goto("./#plan");
  await page.locator(".near-row, .near-line, .board-row").first().click();
  await page
    .getByRole("button", { name: /^Walk to/ })
    .first()
    .click();
  const go = page.getByRole("dialog", { name: "Trip in progress" });
  await expect(go.getByRole("heading", { name: /^Walk to/ })).toBeVisible();
  await expect(go.locator(".go-turn")).toContainText(/Turn (left|right)/);
  await expect(page.locator('a[href*="maps.apple"], a[href*="google.com/maps"]')).toHaveCount(0);
  expect(context.pages()).toHaveLength(1);
  await go.getByRole("button", { name: "I've arrived" }).click();
  await expect(go.getByRole("heading", { name: "You've arrived" })).toBeVisible();
});

test("GO finds another way when the line closes ahead of you", async ({ page }) => {
  const opts = { closed: false };
  await mockApi(page, opts);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);
  opts.closed = true;
  await page.getByRole("button", { name: /Start trip/ }).click();
  const go = page.getByRole("dialog", { name: "Trip in progress" });
  await expect(go.getByRole("heading", { name: /only goes as far as/ })).toBeVisible();
  await go.getByRole("button", { name: "Keep my trip" }).click();
  await expect(go.getByRole("button", { name: "Go this way" })).toBeHidden();
  await go.getByRole("button", { name: "End trip" }).click();

  await page.getByRole("button", { name: /Start trip/ }).click();
  await go.getByRole("button", { name: "Go this way" }).click();
  await expect(go).toHaveCount(1); // the new trip took the old one's place
  await expect(go.getByText("Empire State Building").first()).toBeVisible();
  await go.getByRole("button", { name: "End trip" }).click();
});

test("shows the next trains near you and at any stop you tap", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 40.718, longitude: -73.958 });
  await mockApi(page);
  await page.goto("./#plan");
  // Location is already allowed, so the boards open by themselves.
  const near = page.locator(".near-me");
  await expect(near.getByRole("heading", { name: "Trains & buses near you" })).toBeVisible();
  await expect(near.getByText("8 Av")).toBeVisible();
  await expect(near.getByText("Now")).toBeVisible();
  await expect(near.getByLabel("B62 bus")).toBeVisible();
  await expect(near.getByText("Downtown Brooklyn")).toBeVisible();
  // One row per line: tapping the direction shows the trains going the other way.
  await near.getByRole("button", { name: /^L to 8 Av\. Show the other direction/ }).click();
  await expect(near.getByText("Canarsie-Rockaway Pkwy")).toBeVisible();
  await expect(near.getByText("8 Av")).toBeHidden();
  // Tapping anywhere on a row opens that line here: every time is a button.
  await near.getByText("Bedford Av", { exact: true }).click();
  const line = page.getByRole("dialog", { name: "L train" });
  await expect(line.getByRole("button", { name: /^To Canarsie/ })).toHaveAttribute("aria-pressed", "true");
  await line.getByRole("button", { name: /^8 min/ }).click();
  await expect(line.getByRole("button", { name: /^8 min/ })).toHaveAttribute("aria-pressed", "true");
  await expect(line.getByText(/^Leave by/)).toBeVisible(); // 2 minutes' walk before it
  await line.getByRole("button", { name: /See everything here/ }).click();
  const sheet = page.getByRole("dialog", { name: "Bedford Av" });
  await expect(sheet.getByText("Canarsie-Rockaway Pkwy")).toBeVisible();
  await sheet.getByRole("button", { name: "Start here" }).click();
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("Bedford Av (L)");
});

test("plans a trip for later", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  const later = new Date(Date.now() + 3 * 3600_000);
  const request = page.waitForRequest((r) => r.url().endsWith("/api/plan") && r.method() === "POST");
  await pickTime(page, later, "Leave at"); // Find trips plans it right away
  const at = ((await request).postDataJSON() as { at: number }).at;
  expect(Math.abs(at - later.getTime() / 1000)).toBeLessThan(90);
  await page.getByRole("button", { name: "Edit trip" }).click(); // the form folds away once a trip shows
  await expect(page.getByRole("button", { name: "Leave now instead" })).toBeVisible();
});

test("plans a trip to arrive by a time, and labels the choices", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await pickTime(page, new Date(Date.now() + 3 * 3600_000), "Arrive by");
  await openFirstRoute(page);
  await expect(page.getByTestId("leave-by")).toContainText("Leave by");
  await expect(page.locator(".option-tag").first()).toHaveText("Fastest");
});

test("tap a stop on the map to plan from it, and refresh a trip", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);

  await page.locator(".tm-ride-chip").first().click(); // the stops in between open on tap
  const stop = page.locator(".trip-map .tm-mid:not([hidden]) .stop-btn").first();
  const name = (await stop.innerText()).trim();
  await stop.click();
  const sheet = page.getByRole("dialog", { name });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Start here" }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByLabel("From", { exact: true })).toHaveValue(new RegExp(`^${name}`));

  const plans = page.waitForRequest((r) => r.url().includes("/api/plan"));
  await page.getByRole("button", { name: "Refresh this trip" }).click();
  await plans;
});

test("tap a train's time in a trip to see when it comes", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);
  await page.locator("button.tm-next-card:enabled").last().click();
  const line = page.getByRole("dialog", { name: "L train" });
  await expect(line.locator('.ls-time[aria-pressed="true"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(line).toBeHidden();
});

test("suggests stations as you type", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("To", { exact: true }).fill("bedford");
  const first = page.getByRole("option").first();
  await expect(first).toContainText("Bedford Av");
  await expect(first.getByRole("img", { name: "L train" })).toBeVisible(); // its line, as a bullet
  await first.getByRole("button").click();
  await expect(page.getByLabel("To", { exact: true })).toHaveValue("Bedford Av (L)");
});

test.describe("with the service worker", () => {
  test.use({ serviceWorkers: "allow" });

  test("works offline after one visit", async ({ page, context, browserName }) => {
    test.skip(browserName !== "chromium", "service worker checks run in Chromium");
    await mockApi(page);
    await page.goto("./#plan");
    // Wait for the service worker to keep a copy of the app and the schedule data.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const keys = await caches.keys();
            const cache = keys[0] ? await caches.open(keys[0]) : null;
            const urls = cache ? (await cache.keys()).map((r) => r.url) : [];
            return (
              urls.some((u) => u.includes("subway-") && u.endsWith(".json")) && urls.some((u) => u.endsWith(".js"))
            );
          }),
        { timeout: 15_000 },
      )
      .toBe(true);

    await context.setOffline(true);
    await page.reload();
    await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
    await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
    await page.getByRole("button", { name: "Find the fastest route" }).click();
    await openFirstRoute(page);
    await expect(page.getByText(/No signal/)).toBeVisible();
    await expect(page.getByRole("article").getByText("You've arrived")).toBeVisible();
    await context.setOffline(false);
  });
});

test("keeps your trip when you switch tabs and come back", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From", { exact: true }).fill("Bedford Av (L)");
  await page.getByLabel("To", { exact: true }).fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await openFirstRoute(page);
  await expect(page.getByRole("article").first()).toBeVisible();

  let plans = 0;
  page.on("request", (r) => r.url().includes("/api/plan") && plans++);
  await page.evaluate(() => (location.hash = "#status"));
  await expect(page.getByRole("heading", { name: "Line status" })).toBeVisible();
  await page.evaluate(() => (location.hash = "#plan"));
  await expect(page.getByRole("button", { name: "Edit trip" })).toContainText("Grand Central");
  await expect(page.getByRole("article").first()).toBeVisible();
  expect(plans).toBe(0); // shown as you left it, not planned again
});

test("a recent trip plans again in one tap", async ({ page }) => {
  await mockApi(page);
  await page.goto("./#plan?from=L08&to=631");
  await expect(page.locator(".route").first()).toBeVisible();
  await page.getByRole("button", { name: "Edit trip" }).click();
  const recent = page.getByRole("button", { name: /^Bedford Av to Grand Central-42 St, about \d+ minutes$/ });
  await expect(recent).toBeVisible();
  await recent.click();
  await expect(recent).toBeHidden(); // the form folds away again
  await expect(page.locator(".route").first()).toBeVisible();
  await expect(page.locator(".summary-text")).toContainText("Grand Central-42 St");
});

/** Open the When? sheet, turn the wheels to a time and tap Find trips. */
async function pickTime(page: Page, t: Date, mode: "Leave at" | "Arrive by"): Promise<void> {
  await page
    .getByRole("button", { name: /Leave now/ })
    .first()
    .click();
  const sheet = page.getByRole("dialog", { name: "When" });
  await sheet.getByRole("radio", { name: mode }).click();
  const today = new Date();
  const days = Math.round(
    (new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime() -
      new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) /
      86_400_000,
  );
  const pick = (wheel: string, name: string) =>
    sheet.getByRole("listbox", { name: wheel }).getByRole("option", { name, exact: true }).click();
  await pick("Day", days === 0 ? "Today" : "Tomorrow");
  await pick("Hour", String(((t.getHours() + 11) % 12) + 1));
  await pick("Minute", String(t.getMinutes()).padStart(2, "0"));
  await pick("AM or PM", t.getHours() >= 12 ? "PM" : "AM");
  await sheet.getByRole("button", { name: "Find trips" }).click();
}

test("alerts by email: send a link, confirm it from the email, stop them", async ({ page }) => {
  const state = await mockApi(page, { withCommute: true });
  await page.goto("./#settings");
  const card = page.getByRole("region", { name: "Email alerts" });
  await card.getByLabel("Email address").fill("rider@example.com");
  await card.getByRole("button", { name: "Send link" }).click();
  await expect(card.getByTestId("email-status")).toContainText("Check rider@example.com for a link");

  // The link in the email opens Settings with the token, and the token leaves the address bar.
  await page.goto("./#settings?confirm=good-token");
  await expect(page.getByText("Confirmed: alerts will also go to rider@example.com")).toBeVisible();
  await expect(page).toHaveURL(/#settings$/);
  await expect(card.getByTestId("email-status")).toContainText("Alerts also go to rider@example.com");

  // With email confirmed, My commutes no longer asks to turn on notifications.
  await page.goto("./#commutes");
  await expect(page.locator(".commute").first()).toBeVisible();
  await expect(page.getByText("Turn on notifications so we can alert you")).toHaveCount(0);

  await page.goto("./#settings?stop=good-token");
  await expect(page.getByText("Done: no more alert emails")).toBeVisible();
  expect(state.email).toBeNull();
});

test("outside New York, a trip still starts from where you are", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 41.033, longitude: -73.775 }); // White Plains: no subway for miles
  await mockApi(page);
  await page.goto("/#plan");
  const to = page.getByRole("combobox").nth(1);
  await to.fill("Empire");
  await page.locator(".suggest-item", { hasText: "Empire State Building" }).click();
  await page.getByRole("button", { name: "Find the fastest route" }).click();
  await expect(page.locator(".route").first()).toBeVisible();
  await expect(page.locator(".form-error")).toBeEmpty();
});

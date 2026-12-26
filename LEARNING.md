# LEARNING.md: how this works and why

A walkthrough of the key design decisions, written so I can explain every part in an interview. Each section ends with questions an interviewer is likely to ask and how I'd answer.

---

## 1. Where the data comes from

The MTA publishes three kinds of free data (no API key needed for the subway as of Nov 2026):

| Feed | Format | What I use it for |
| --- | --- | --- |
| Static GTFS (`gtfs_subway.zip`) | CSV files: stops, trips, stop_times | Station names, the order of stops on each route, scheduled gaps between trains |
| Trip updates (8 feeds by line group, e.g. `nyct/gtfs-ace`) | GTFS-Realtime **protobuf** | Predicted arrival times at each station |
| Service alerts (`camsys/subway-alerts.json`) | GTFS-Realtime as JSON, plus the MTA's "Mercury" extension | Delays, suspensions, planned work, with affected routes, stations and directions |

**GTFS** (General Transit Feed Specification) is the standard Google created for transit schedules. **GTFS-Realtime** adds live updates on top. Protobuf is a compact binary format; you need the schema (`gtfs_realtime_pb2`) to decode it.

I read alerts as JSON rather than protobuf because the MTA's extension fields (like `alert_type`) would need extra generated protobuf classes. The JSON carries the same data, and I validate it with Pydantic models so a format change fails in one obvious place.

**Likely questions**
- *Why not call the MTA from the browser?* CORS, caching (100 users should cost one MTA request, not 100), and the matching logic needs the database anyway.
- *What happens if the MTA feed is down?* The status endpoint returns 503 with a clear message; the poller logs the error and tries again next minute. Trip-feed failures are tracked per route (see section 5).

## 2. Precomputing the static data (`backend/scripts/build_static.py`)

`stop_times.txt` alone is ~37 MB. Parsing it on every server start would be slow and use a lot of memory on a free 512 MB instance. The script runs once, offline, and produces a 90 KB `subway.json` with:

- **stations**: parent station id → name, coordinates, routes that stop there
- **patterns**: the distinct stop orders each route runs, normalized to northbound. Routes like the A have branches (Far Rockaway, Lefferts, Rockaway Park), so there are several patterns. Rare patterns (<3% of trips) and patterns that are a contiguous piece of a longer one are dropped.
- **headways**: for each route, direction and day type (Weekday/Saturday/Sunday), the **median** gap between departures at the route's busiest stop for each hour of the day

**Likely questions**
- *Why median, not mean?* One long overnight gap would drag the mean up. The median is robust to outliers.
- *What if the schedule changes?* Rerun the script with the new zip and commit the new JSON. It could become a scheduled GitHub Action.

## 3. Matching alerts to a commute (`backend/app/matching.py`)

A commute leg is `(route, origin, destination)`. `StaticData.segment()` finds the patterns containing both stations, takes the slice between them, and infers direction: if the origin comes first in the northbound order, the rider is going north.

An alert's `informed_entity` list says which route/station/direction it affects. An alert hits a leg if **any** entity:
1. is on the leg's route, **and**
2. has no direction, or the same direction (GTFS `direction_id` 0 = north/"uptown", 1 = south; I verified this against alert text like "uptown [N][Q] skip Prince St"), **and**
3. has no station, or a station inside the leg's segment.

Missing direction or station means "the whole line", so it matches.

Then two filters:
- **Severity**: info notices (boarding changes, extra service) are shown in the UI but never pushed. Alert types map to four levels in `classify()`.
- **Time**: the alert's active periods must overlap today's commute window (half-open intervals: `start < window_end and end > window_start`).

All of this is **pure functions**: data in, data out, no database, no clock. That's why the tests can use recorded feeds and a fixed `now`.

**Likely questions**
- *Why include stations in between, not just origin and destination?* A suspension between East Broadway and Delancey only lists those stations, but it still breaks a Jay St → W 4 St ride.
- *Complexity?* For each active commute, O(alerts × entities). There are ~200 alerts, so this is tiny. If it grew, I'd index alerts by route first.

## 4. Detecting long waits without a delay field

I checked the recorded feeds: only the L feed fills in `delay`. The A/C/E and 1–7 feeds leave it empty. So "is my train delayed?" has to be inferred.

Rule (in `long_wait()`): during the commute window, look at the next predicted train at the rider's origin, in their direction. Alert if the wait exceeds **all** of:
- 10 minutes,
- 2 × the scheduled headway for that hour,
- the scheduled headway + 6 minutes.

The three-way max avoids false alarms: on a line that runs every 4 minutes, a 9-minute wait is annoying but normal; at night when trains run every 20 minutes, a 25-minute wait isn't news. It also alerts if the feed reports a delay of 5+ minutes (the L), or if no trains are predicted at all while the schedule says trains should be running.

**Likely questions**
- *False positives?* Possible right after a train leaves during a scheduled gap. The thresholds are deliberately conservative, and each leg gets at most one gap alert per day.
- *How would you improve it?* Use headways at the rider's own station instead of the busiest stop, and compare against the schedule's planned trip for that time rather than a median.

## 5. Not lying when a feed is down

If the B/D/F/M feed fails to download, there are no F arrivals, and the gap rule would say "no F trains predicted". That's a false alarm caused by *our* problem. So `MtaClient.trips()` records which routes' feeds failed (`TripFeed.unavailable`), and gap checks skip those routes. One failed feed doesn't block the others (`asyncio.gather(..., return_exceptions=True)`).

## 6. The poller and idempotency (`backend/app/poller.py`)

On each run (every 60 s in-process on a Docker host, or about once a minute from the cron in production):
1. Find commutes whose window is open now (in `America/New_York` time, so daylight saving is handled by `zoneinfo`).
2. **If none, make zero MTA requests.** Most of the day, nobody is commuting.
3. Fetch alerts and only the needed trip feeds.
4. Match, then for each match: insert a `Notification` row, **then** push.

The `notifications` table has a unique constraint on `(commute_id, dedupe_key)`. The key is `date:alert:<alert id>:<severity>`, so you get one push per alert per commute per day, and a second one only if it gets worse (planned → delays → suspended).

Recording before sending means that running the poll twice, or from two server instances, can't double-send: the second insert fails on the unique constraint. The row's `delivered` number then says how it went: `-1` while a poll is sending it, `0` if it reached nobody, otherwise how many browsers and inboxes it reached.

An alert that reached nobody (the push service was down, say) is tried again by the next polls for 20 minutes, as long as it still applies. Two polls could both see that failed row, so a poll first *claims* it with `UPDATE ... SET delivered = -1 WHERE id = ? AND delivered = 0`: the database lets only one of them change it. If a poll dies halfway through sending, the row stays at `-1` and isn't tried again, because we can't know whether it arrived.

Devices with no push subscription are skipped, so a rider who turns notifications on later still gets an alert that is already active.

**Likely questions**
- *Why not a message queue / Celery?* One process, one job per minute. A queue adds infrastructure without solving a problem I have. If sends got slow I'd move them to a queue so the poll stays fast.
- *What about two instances running the loop?* Correct (thanks to the unique constraint) but wasteful: double MTA requests. I'd turn `RUN_POLLER` off and use one external scheduler, or take a Postgres advisory lock.
- *Why `asyncio.to_thread` for the DB part?* SQLAlchemy sessions here are synchronous and pywebpush uses blocking HTTP. Running them in a thread keeps the event loop free to serve API requests.

## 7. Free hosting sleeps

The live API runs as a Vercel serverless function: it only runs while handling a request, so an in-process loop can't work there (and free always-on hosts like Render now ask for a credit card). So polling is also exposed as `POST /internal/poll`, protected by a shared secret header compared with `hmac.compare_digest` (constant time, so the token can't be guessed character by character from response timings). In production a GitHub Actions cron (`.github/workflows/keepalive.yml`) starts every 5 minutes from 5 AM to midnight New York time and calls it once a minute for 5 minutes, which gives roughly per-minute polling (GitHub's scheduler only goes down to 5 minutes, and can start runs late). On a Docker host, `RUN_POLLER=true` runs the same poll in-process every 60 seconds instead. To make this work on serverless, `create_app` builds the MTA client and poller directly instead of in FastAPI's lifespan hook, which serverless runtimes may skip. Wrong or missing tokens get a 404, so the endpoint doesn't advertise itself.

## 8. Identity without accounts

No sign-up keeps the app easy to share and avoids storing personal data. On first use the browser calls `POST /api/devices` and gets a random 256-bit token (`secrets.token_urlsafe(32)`), kept in `localStorage`. The server stores only its **SHA-256 hash**, so a database leak doesn't leak usable tokens. Every request sends `Authorization: Bearer <token>`.

Endpoints check ownership and return **404** (not 403) for another device's commute, so ids can't be probed.

Trade-off: clear your browser storage and you lose access (and that data is unreachable). For a free alerts app that's acceptable; "Delete my data" removes everything via `ON DELETE CASCADE`.

**Likely questions**
- *Why SHA-256 and not bcrypt?* bcrypt is for low-entropy passwords that could be brute-forced. A random 256-bit token can't be guessed, so a fast hash is enough.
- *Why `localStorage` and not a cookie?* The frontend (GitHub Pages) and API (Vercel) are on different domains; a bearer header avoids third-party-cookie problems and CSRF.

## 9. Web Push

1. The server has a **VAPID** key pair (an ECDSA P-256 key). The public key goes to the browser.
2. The browser's `pushManager.subscribe()` contacts its push service (FCM for Chrome, Mozilla's, or Apple's) and returns an endpoint URL plus encryption keys (`p256dh`, `auth`).
3. The browser sends that subscription to our API.
4. To notify, the server encrypts the payload with the subscription's keys and POSTs it to the endpoint with a JWT signed by our VAPID private key. The push service delivers it; the **service worker** (`frontend/public/sw.js`) wakes up and shows the notification.

A 404/410 from the push service means the subscription is dead (user unsubscribed or reinstalled), so we delete it. iOS only supports web push for PWAs added to the Home Screen (iOS 16.4+), which the UI explains.

## 10. Rate limiting (`backend/app/ratelimit.py`)

Token bucket per client IP: capacity N tokens, refilled at N/60 per second. Each `/api/*` request costs one; when empty, respond **429** with `Retry-After`. It allows short bursts (opening the app fires a few requests at once) while capping sustained abuse.

- Behind Vercel's (or Render's) proxy every request comes from the proxy's IP, so with `TRUST_PROXY=true` the client IP is read from `X-Forwarded-For`. It's off by default because anyone can forge that header when there's no proxy.
- Memory is bounded: when there are more than 10,000 buckets, idle ones (which would be full anyway) are dropped.
- In-memory works for one instance. For several, I'd store buckets in Redis.

## 11. Frontend choices

- **No framework.** Vite + strict TypeScript, ~8 KB gzipped JS. Three screens didn't justify React, and it keeps the whole thing readable.
- **No `innerHTML`.** A tiny `h()` builder creates elements and inserts text as text nodes, so alert text can never inject markup (XSS). `[F]` markers become drawn bullets by splitting the string, not by building HTML.
- **Mobile-first**: bottom tab bar within thumb reach, 44 px touch targets, a bottom-sheet `<dialog>` editor, dark mode via `prefers-color-scheme`. Playwright checks there's no horizontal scrolling at phone width.
- **Service worker** caches the app shell network-first (new deploys show immediately) and never caches `/api/`, because stale train times are worse than none.
- **Cold starts**: if a request takes more than 4 seconds, the UI says the free server is waking up instead of looking broken.

## 12. Privacy-friendly visit counter

`POST /api/visit` increments one integer per day. The browser remembers in `localStorage` that it already counted today, so reloading doesn't inflate the number. No cookies, IPs or user agents are stored. That gives honest "visits per day" numbers without a third-party analytics script.

## 13. Testing strategy

| Layer | Tool | What it covers |
| --- | --- | --- |
| Parsing | pytest + **recorded real feeds** | Exact values from real MTA data (alert counts, directions, delays), plus malformed input |
| Rules | pytest, fixed clock | Windows, weekends, time zones, direction/station matching, gap thresholds |
| API | FastAPI `TestClient`, `httpx.MockTransport` for the MTA, a fake pusher | CRUD, auth isolation, validation errors, dedupe across polls, dead subscriptions, rate limit |
| UI logic | Vitest | Formatting helpers, bullet parsing, base64url decoding |
| End-to-end | Playwright (Pixel 7 + desktop), mocked API | Adding a commute, live trains, validation, no horizontal overflow |

Injecting dependencies (`create_app(settings, http=..., pusher=...)`) is what makes the API tests possible without network access.

## 14. The trip planner (`backend/app/planner.py`)

**Graph.** `build_static.py` also records, for each route, the median daytime seconds between each pair of consecutive stops (about 1,500 hops) and the 150 walking transfers inside station complexes from `transfers.txt`. Only daytime trips (6 AM–9 PM) and hops used by at least 15% of a route's trips count, so the A's late-night local stops don't become edges.

**States.** Dijkstra needs to know whether you are *on a train* or *on foot*, because changing trains costs time but staying on doesn't:

- `("ride", station, route, direction)`: on a train pulling into a station
- `("walk", station, ridden)`: on foot; `ridden` says whether boarding again is a transfer

**Costs (seconds).** Board = half the scheduled gap between trains at that hour (the expected wait if you show up at a random time) + 120 s transfer penalty if it isn't your first train + 300 s if the line has reported delays. Ride = the hop's scheduled time. Get off = 0. Walk = the MTA's minimum transfer time. If the schedule has no trains for that hour (the 42 St Shuttle at 2 AM), boarding isn't allowed. All costs are non-negative, so the first time the destination comes off the heap is optimal.

**Complexes.** The schedule gives Times Sq-42 St four ids (one per line group). Starting or ending at any same-named station connected by a walk counts as the same place, so "Times Sq → Grand Central" can use the shuttle without a fake "walk from Times Sq to Times Sq".

**Alerts.** Active suspensions block hops: if an alert names stations, only hops touching them (a part suspension); if it names just the route, the whole route in that direction. Delays add the penalty above.

**Alternatives.** Run the search again excluding each line the best trip used, keep distinct line sequences, and drop anything more than 1.5× + 5 min slower.

**Live layer.** The API replaces the first train's scheduled wait with the real next arrival you can still catch after walking to the platform, then re-sorts the options by the live total.

**Likely questions**
- *Complexity?* O((V + E) log V) with a binary heap. ~500 stations × a few routes each gives a few thousand states; one search takes a few milliseconds, so three searches per request is fine without caching.
- *Why not A\*?* It would need an admissible heuristic (straight-line distance ÷ the fastest train speed). The graph is small enough that plain Dijkstra is fast, and simpler to explain and test.
- *Why are only the first wait's times live?* Predictions for a train you'd catch 20 minutes from now are unreliable and would need matching trips across feeds; scheduled headways are an honest estimate there.

## 15. Offline, location, and walking directions

**Starting from where you are.** `Planner.nearby(lat, lon)` takes up to 6 stations within 1.2 km (or just the closest, up to 3 km) and estimates the walk as straight-line distance (haversine) × 1.3 for street detours ÷ 1.25 m/s. The search becomes *multi-source*: every nearby station goes into the heap with its walking time as its starting cost, so a station 6 minutes away on an express line can beat one 2 minutes away on a local. Nothing else in Dijkstra changes. The position is sent once for that search, never stored or logged, and never put in the URL.

**Offline.** Most of the subway has no signal, so the planner also runs in the browser. `frontend/src/offline/planner.ts` is a line-by-line port of `planner.py` over the same 90 KB `subway.json` (a build asset the service worker keeps). To keep the two from drifting, `backend/scripts/planner_parity.py` writes the Python planner's answers for 27 trips (3 times of day, stations and GPS starts) to a fixture, and a Vitest test checks the TypeScript planner gets the same totals. When the API can't be reached (network error or 8 s timeout, not a real 4xx answer) the app plans on the phone and says so. After one visit with signal, the service worker has every file the page loaded, so the app opens and plans in airplane mode. A Playwright test checks exactly that with `context.setOffline(true)`.

**Walking guide.** From your location the walk opens on a small SVG map drawn from station coordinates (no map tiles, so it works offline and depends on no map company): you, the station, nearby stations, distance rings, a scale bar and north. `watchPosition` moves you; with the compass on (`deviceorientation`, which iPhone gates behind a permission prompt) the map turns so up is the way you face, and the text says "Bear left" / "Turn right" from the angle between your heading and the bearing to the station. It also compares when you'll reach the platform with when the planned train leaves ("4 min to spare" / "Tight: keep moving"). Honest limits: it points at the middle of the station and draws no streets.

**Stops and countdowns.** The planner already knew each hop's time, so ride steps now carry `offset_s` per stop. The strip map shows a clock time at every stop and a countdown ("in 6 min") that updates every 15 s and dims stops you've passed.

**Likely questions**
- *Why port instead of compiling Python to WebAssembly (Pyodide)?* Pyodide is several MB; the port is 10 KB and the parity test keeps it honest.
- *Why straight line × 1.3?* Manhattan's grid makes walking distance about 1.27× the straight line on average. Real walking routes need street data (OpenStreetMap) and a second graph, which is a good next step.

## 16. Any address or place, not just stations (`backend/app/places.py`)

**Turning text into a point.** `GET /api/places?q=` asks two free geocoders at once: NYC GeoSearch (the city's own address database, best for "350 5th Ave") and Photon (OpenStreetMap, best for landmarks and places just outside the city like Elmont). If the text starts with a number it's probably an address, so the city's results go first; otherwise OpenStreetMap's do. Results outside the planner's area, subway stops (the app's own station list covers those) and duplicates (same name in the same area, or within 60 m) are dropped. GeoSearch's database style ("350 5 AVENUE", "120 B'WAY") is rewritten as "350 5th Avenue" and "120 Broadway". The browser calls our API instead of the geocoders so answers are cached for a day (both services ask for fair use) and the geocoders see only the text, never who searched.

**Planning to a place.** The start was already multi-source (section 15). The end is the mirror image: every station near the place can finish the trip, each with its walking time, and the search stops at a pseudo-state `("arrive",)` reached from them. So the planner picks the exit that gets you *to the door* soonest: riding one more stop to land a 1 minute walk away beats getting off early and walking 10. Same change in the TypeScript port, and the parity fixture now has place-to-place trips (33 cases). Two edge cases: places right next to each other get "about a 5 min walk, faster than the subway", and a typed place may be up to 8 km out (a location search still says "you're not near a station" past 3 km).

**Honest limit.** The app only knows the subway. From Elmont it suggests a 109 min walk to Jamaica-179 St, and the trip card says plainly that a bus or the LIRR may be faster. Adding bus GTFS would be the real fix.

**Likely questions**
- *Why a backend proxy instead of calling the geocoder from the browser?* Caching, a proper User-Agent, one place to swap providers, and the rider's IP never reaches a third party.
- *Why not Google Places?* It needs a billing account; these two are free and keyless, and the city's own data is the best source for NYC addresses.

## 17. No station nearby, and the LIRR (`backend/scripts/build_lirr.py`)

**Never give up.** `nearby()` used to take stations within 1.2 km or just the single closest one, and refused past 3 km. Now the radius grows with the distance to the closest station (`max(1.2 km, 1.5 × closest + 500 m)`, up to 8 stations and 8 km). Where stations are that sparse, the closest subway station and the closest LIRR station are always included, so if one isn't running at that hour the other still gives a trip. Dijkstra still picks; the walk is part of the cost.

**The LIRR as more lines.** `build_lirr.py` turns the LIRR's GTFS into the same shape as the subway data, with ids prefixed `LI` (the LIRR's stop "1" would clash with the subway's 1 train). The planner merges the two (`StaticData.merged`), and walking transfers are generated to any subway station within 400 m (Jamaica to Sutphin Blvd, Penn Station, Atlantic Terminal, Woodside...). The LIRR feed has no weekday/weekend services, only dated ones, so the busiest date of each day type stands in for it.

**Timetable waits.** Half the headway is a fine guess for a train every 5 minutes but wrong for one every 70: at Elmont-UBS Arena the Port Jefferson branch averaged "5 minutes" at its busiest stop but has one westbound train all morning. So the LIRR ships its timetable (minutes after midnight per station, branch and direction; 155 KB, 49 KB gzipped) and the planner waits for the next real departure *at the time you reach the platform* (`when + elapsed`). That makes the search time-dependent, which is still correct for Dijkstra because a timetable is FIFO: arriving earlier never makes you leave later.

**Small things a rider would notice.** Alternatives that ride the same line twice in a row (out and back) are dropped. Two walks in a row at the end become one. LIRR legs say "to Penn Station" instead of "toward" a terminal (one branch's trains end at different terminals), list the next trains from the timetable, and say LIRR fares are separate. Alerts stay subway-only, so "Get alerts for this trip" only offers the subway legs.

**Live LIRR.** The LIRR's GTFS-RT feed is free like the subway's but shaped differently: stop ids have no N/S suffix, so direction comes from each trip's `direction_id`, and ids need the `LI` prefix (`parse_lirr_feed` in `app/mta/trips.py`). A test checks that every live (station, branch, direction) also exists in the timetable, so "N" means the same in both. Live times win; the timetable fills in when the feed doesn't have a train.

**Honest limits.** Holidays use the normal timetable, and no buses: the n6 in Elmont is a NICE bus (Nassau County), not MTA.

## 18. Closing the gap with real navigation apps

After using Citymapper, Transit and Google Maps side by side with this app, four things mattered most for a daily rider. Each shipped as its own commit.

**Route choices and "arrive by"** (`frontend/src/views/plan.ts`). The planner already returned up to three options; now each is tagged by what it beats the fastest one at (fewer transfers, less walking), not just "Fastest" on the first. *Arrive by* is the interesting part: Dijkstra only searches forward from a departure time. `planArriveBy` guesses a departure (deadline − 45 min), plans, then slides the departure by how early or late the trip lands, at most four tries, and keeps the latest one that still makes it. It has to iterate because the schedule changes through the day, so a trip's length depends on when you leave. If even leaving now is too late, it says so.

**A real map** (`frontend/src/views/routemap.ts`). MapLibre GL JS draws vector tiles from OpenFreeMap (free, no key, no account). `routeGeometry` is a pure function that turns a trip into GeoJSON: one line per train through every stop (from the plan's stop coordinates), straight dotted lines for walks, points where you get on and off. It's unit-tested without a browser. Two gotchas: the library is ~300 KB gzipped, so it's a dynamic `import()` that loads only when the map opens (the first load is still ~30 KB of JS, gzipped); and MapLibre runs tile parsing in a web worker whose URL it guesses wrong once Vite bundles it, so the worker file is imported with `?url` and passed to `setWorkerUrl`.

**GO mode** (`frontend/src/views/go.ts`). The hard question is "where is the rider?" when GPS doesn't work underground. `goView` combines two sources: the clock (stops reached = the timetable offsets passed since you boarded) and GPS (a fix within 150 m of a later station moves you forward, never back, because one bad fix shouldn't undo progress). Boarding is a tap, or assumed two minutes after the train's time. It's a pure function of (legs, state, now, nearStation), so tests can fast-forward time. One stop before yours: a banner, haptics in the iPhone app, and a notification if allowed. Honest limit: phones pause web pages in the background, so the screen is kept on with the Wake Lock API instead of promising alerts from a locked phone.

**Elevator outages** (`backend/app/mta/elevators.py`). Two free MTA feeds: outages by equipment id, and the list of every elevator with the GTFS stop ids it serves (several for a station complex, like `L03/R20`) plus the MTA's advice for getting around it. Joining them gives "elevators out at this station id". Each ride step lists the ones at its boarding and leaving stations and whether those stations are step-free. Planned (future) outages and escalators are left out. The outage feed is cached 5 minutes; the 640 KB equipment list 12 hours. If the feed fails the plan still comes back, just without the notice.

**Departure boards and live trains** (`backend/app/live.py`). The trip feeds don't say where a train *is*, only when each trip will reach its next stops. A departure board is just those times grouped by station, line and direction (`/api/departures`; the LIRR uses its timetable). A train's position (`/api/trains`) is an estimate: take its next stop B and the seconds until it gets there; the stop before B comes from the planner's edges inverted (`prev_index`), with the scheduled seconds for that hop; the train is `1 - eta/hop` of the way from A to B. When an express and a local track both lead to B the shorter hop wins, and the two are close on a map anyway. Both are pure functions, tested on the recorded L-train feed at its own timestamp. The boards refresh every 30 s and count down in between, stop when they leave the page or the app is in the background, and the near-me card only opens by itself if location was already allowed, so the app never asks for location just for being opened.

**Station entrances** (`backend/scripts/build_entrances.py`, `backend/app/entrances.py`). A station's coordinates are the middle of its platforms, but you walk to a staircase, and on a long platform the right one can save several minutes. The MTA publishes every entrance (2,100 of them) with its station's GTFS id, type, and whether it's entry-only or exit-only; a build script turns that into a 78 KB file. The route search still measures walks to the station center, on purpose: the browser's offline planner must give the same answers and doesn't ship the entrances. Entrances are applied when the trip is *shown*: the first walk goes to the entrance nearest you (one you can enter by), the last leaves by the exit nearest your destination, searched across the whole station complex since all its entrances connect underground (at Atlantic Av that's the stairs on the Barclays Center plaza, not one on 4th Av). "Which side" is the compass bearing from the station's center to the entrance.

## 19. Making it feel finished

A round of fixes from using the app day to day, on a school Mac and from Hicksville. Each is its own commit.

**Status opens at once** (`frontend/src/views/status.ts`). The page used to wait for GPS (up to 20 s) and then the API before drawing anything. Now it draws the last answer straight from `localStorage`, then asks for location and status at the same time and redraws when each comes back. What's cached is the list of *lines* near you (like `L`, `LI10`), never your coordinates.

**Near me works anywhere.** It used to ask the server for nearby stations and, when that failed, show every subway line, which is how a rider in Hicksville got the J train. `linesNear` now works out the lines on the phone from the station data the offline planner already ships: stations within 1 km; otherwise the closest subway station within 2.5 km and the closest LIRR station within 12 km; otherwise simply the closest station of any kind, so it never comes back empty. When location fails, the page says why (on a Mac that's usually System Settings › Privacy & Security › Location Services for the browser) and offers a place picker: type a station, town or address, or tap Home.

**LIRR status.** The MTA publishes LIRR alerts as their own feed (`camsys/lirr-alerts.json`) with plain branch ids. `/api/status?lirr=LI10,...` reads it, adds the `LI` prefix so the ids match the planner's, and leaves the board as it was if the feed is down. The test fixture is hand-written in the feed's format, because the feed couldn't be reached from where it was built.

**Every reasonable way, not only the fastest** (`backend/app/planner.py`, mirrored in `frontend/src/offline/planner.ts`). The old alternatives came from excluding each line of the best trip once. That finds "same trip on the 5 instead of the 4" but misses trips that differ in two places. Now it's a breadth-first search over *sets* of excluded lines (up to 2 lines at a time, 16 searches), plus a run with a high transfer penalty (fewest changes) and, if the best trip uses a bus, one with trains only. Trips are grouped by *shape*: the stations where you get on and off each ride. Two trips with the same shape on different lines are variants (A+4 vs A+5); a new shape is a really different way. Options within 1.5× (+5 min) of the best come first, one per shape and then variants; slower ones (up to 2× +10 min) are kept only if they're a new shape or have fewer changes. The search stops after 0.6 s on the server, so a hard trip still answers quickly. The page can sort by fastest, fewest changes or least walking, and cards slide to their new place (FLIP: measure the old positions, reorder, then animate from old to new).

**A smoother, greener map** (`frontend/src/views/routemap.ts`). The fly-through had two problems: the route was made of straight segments, so the heading jumped at every station, and the camera eased by a fixed fraction *per frame*, so it moved differently at 30 and 120 fps. Lines are now smoothed with Catmull-Rom curves (they pass through every stop), the camera looks a little ahead on the curve, and easing uses the time since the last frame (`1 - exp(-dt/τ)`), so it's the same speed on any screen. The OpenFreeMap style had no grass at the zoom levels that matter, so parks, woods and grass from the `park`/`landcover`/`landuse` layers are added in green, under the roads. There's also sky, light, and buildings shaded by height. Landmark dots used to be separate circle layers, which drifted from their labels and looked fuzzy when zoomed out. They are now one symbol layer per tier with an SDF icon (a shape the GPU can recolor and scale sharply), placed together with the label.

**Commutes say what they're for** (`frontend/src/views/commutes.ts`). A commute is a trip the server watches during the times you pick, and it notifies you of delays, suspensions or long waits. The card now shows whether it's being watched now or when it starts next (`nextWatch`, in New York time), live trains that refresh every minute, each leg's status, the last alert sent, and a link that opens the planner with its stations.

**Why notifications don't work** (`frontend/src/push.ts`). "This browser doesn't support web notifications" was shown for at least four different causes. `pushHelp` uses what the page can check (https, a service worker, the push API, the browser and its version from the user agent) to name the actual cause and give that browser's steps, plus the Mac's own setting under System Settings › Notifications. Ethernet vs Wi-Fi never matters: a push goes from our server to the browser maker's push service (Apple, Google or Mozilla), which delivers it over whatever connection the computer has. What does matter is whether the browser is running, macOS notification settings and Focus, a private window, and, on school computers, policies that block notifications or service workers, or a network that blocks the push service.

**Small things from a second look.** The status card's "Live" badge was squeezed to 16 px because it reused the class name of the plan page's 8 px live dot; CSS class names are global, so the badge got its own. A long planned-work list now shows three lines and folds the rest into one row of bullets. Plan a trip remembers your last three whole trips (both ends, the lines the fastest way took and how long it was) on the phone, next to the saved places, so a daily trip is one tap; a trip from "my location" is kept as just that, never the position.

**A map that doesn't look cheap.** Seen on a real screen, three things gave it away. Buildings had roofs and walls in almost the same grey, so the city read as cardboard boxes: lighter roof colors and a lower sun (`setLight`) make each wall a step darker than its roof, and at night a cool moonlight keeps buildings blue-grey instead of brown. The follow-you camera sat so close (zoom 16.6, tilted 55°) that Midtown was a wall of towers; at 15.7 and 48° you see your block and the streets around it. And the base style labels things for drivers, like highway shields and route codes ("HH;NY 9A") and seaplane bases, so those are hidden. The subway lines on Explore are drawn thicker with a clear outline, like a station's wall map. Explore's search and filter chips use the app's own line icons instead of emoji, which look different on every phone, and sit on a soft fade so map names don't show through them. On Status, the severity color on each card was a thick left border, which a rounded corner bends into a crescent; it's now a band painted inside the card, which the corner clips cleanly. The tab bar is less see-through, so the text scrolling under it can't be read through the tab names.

**Entrances up close** (`frontend/src/entrances.ts`). From zoom 15.5, every subway entrance is a dot on the map: green like the lamps on real entrances, blue for an elevator or ramp, and from zoom 17 a word when it isn't plain stairs ("Elevator", "Exit only"). It's the same MTA open-data file the server uses to pick your entrance (about 2,100 entrances, 80 KB), loaded the first time the map is zoomed in that far, so a map seen from far away doesn't pay for it.

**Global CSS bites again.** The commute switch is a `<label class="switch">` around a checkbox; the trip preferences, added later, use a bare `<input class="switch">`. The newer rule (`.switch { background: grey }` plus a knob) also matched the label, so the commute switch drew a second track and a knob stuck on the left, and looked off while it was on. Scoping the newer rule to `input.switch` fixed it. Settings headings now use the app's line icons instead of emoji, the commute card's bullet has a real gap (a flex row drops leading spaces), and planned-work cards under the "Planned work" heading no longer repeat "Planned work" on screen (screen readers still hear it).

## 20. Structured logs and an uptime check (`backend/app/logs.py`, `.github/workflows/uptime.yml`)

**Logs as JSON lines.** Vercel keeps whatever the function writes to stdout/stderr, one entry per line, and lets you search it. `JsonFormatter` (stdlib `logging`, no new dependency) writes each record as one JSON object: `time`, `level`, `logger`, `message`, then every field passed with `extra=`, then `exception` with the traceback (JSON escapes its newlines, so it stays one line). Anything `json` can't encode is written with `str()` instead of crashing the log call. `LOG_FORMAT=json` is the default so production gets it without setting anything; `.env.example` sets `LOG_FORMAT=text` for local runs, where a plain line is easier to read. Uvicorn's own access lines keep their format (uvicorn sets up its own handlers); Vercel doesn't use uvicorn.

**One line per poll.** The poller used to log only when it sent something or hit an error. Now every poll logs `"poll finished"` with `duration_ms`, `active_commutes`, `alerts_matched`, `pushes_sent`, `failed_routes` (routes whose trip feed failed) and `errors`, at `WARNING` when anything failed. That answers "is it running, how long does it take, which feeds are flaky" with a log search instead of a guess.

**What never goes in a log.** Push endpoints and keys (an endpoint is a capability: whoever has it, with our VAPID key, can push to that browser), device tokens, the poll token, and riders' locations or stations. The poll line only has counts and route letters. As a safety net, `extra` fields with names like `endpoint`, `auth`, `token`, `lat`, `lon` are written as `"[redacted]"`, and a test runs a real poll with a subscription and checks no line contains the endpoint or the device token.

**Poll freshness on `/health`.** `/health` used to say when *this process* last polled. On Vercel that's almost always `null`: the poll (`POST /internal/poll`) and the health check usually land on different instances, and instances don't share memory. So the poll's finish time goes in the database: a one-row `poller_state` table, upserted at the end of every poll (a primary-key lookup to read it, so `/health` stays cheap). The time only moves forward, so a slow poll finishing late doesn't rewind it; two first-ever polls racing to insert the row is handled by retrying as an update after the `IntegrityError`. `/health` keeps `ok` and `last_poll` and the 200, and adds `last_poll_at` and `last_poll_age_seconds`. If the database can't be read, those are `null` and it still answers 200: "the API is up" and "the poll is fresh" are separate questions. A poll counts once it finishes, even if an MTA feed failed: that's the MTA's uptime, and it shows up in `failed_routes`.

**The uptime check.** `.github/workflows/uptime.yml` runs every 15 minutes, calls `/health` and fails (GitHub emails the repo owner about failed scheduled runs) if it doesn't answer 200, or, during commute hours, if the last poll is more than 30 minutes old. Commute hours are keepalive's own UTC window minus its first hour, so the two stay in step through daylight saving time and the first morning polls have time to land. Like keepalive, it skips when `API_URL` isn't set.

**Likely questions**
- *Why not a logging library (structlog, python-json-logger)?* Thirty lines of stdlib do it; one less dependency to update on a serverless bundle.
- *Why not an uptime service (UptimeRobot, Better Stack)?* They can check for a 200 but not "the poll is fresh during commute hours" without paying. GitHub Actions is already where the poll lives, and free for a public repo.
- *Isn't 30 minutes slow to notice?* Polls run every minute, but GitHub can start scheduled runs late, and a check that cries wolf gets ignored. 30 minutes catches a dead poll the same morning without false alarms.
- *Why does the check run on GitHub, the same thing that drives the poll?* If GitHub's scheduler stops, both stop and nobody is told. A second scheduler (a free cron-job.org monitor on `/health`) would cover that.

## 21. Email alerts (`backend/app/email.py`)

Web Push can't reach every browser: a school laptop can have notifications switched off by its owner, and old Safari has no push at all. Email reaches anyone, so it's an opt-in second channel.

**Confirm first.** Anyone could type someone else's address, so the server sends only one email, with a confirmation link, until that link is opened. Asking again resends it, at most once a minute. The confirm token is stored hashed (like device tokens) and works once.

**The links open the app, not the API.** A link like `…/#settings?confirm=TOKEN` opens Settings, which POSTs the token. If the link called the API with a GET instead, the link scanners many mail providers run would confirm or unsubscribe people without them clicking. The app takes the token out of the address bar right away.

**One-click unsubscribe.** Every alert has a "stop these emails" link and a `List-Unsubscribe` header (mail apps show their own button for it). That stop token can't be stored hashed, because each alert has to put it in the link; all it can do is remove that one address. Deleting the device removes the address too.

**Why Resend.** It's one HTTPS POST with a key (no SMTP server, no SDK), and the free tier (3,000 emails a month) covers a few hundred commuters. With no key configured, the server says `email_enabled: false` and the app hides the card, so forks and local runs need no account. An address is never written to the logs, not even when the provider refuses it, since its error can echo the address back.

**Delivery counts.** An alert's `delivered` count includes the email, and the poller now skips a commute only when it has neither a browser with push nor a confirmed address.

## 22. What I'd do next

- Alembic migrations instead of `create_all`.
- Per-station headways for a sharper long-wait rule.
- Holiday timetables for the LIRR (today a holiday runs the normal weekday or weekend schedule).
- Alerts in the iPhone app itself (needs Apple's push service and a paid developer account).

## Trips anywhere (`backend/app/anywhere.py`)

Our planner searches timetables we packed ourselves, so it stops at the edge of the city and Long Island. Packing every city in the world isn't possible on a free server, so for everywhere else the API asks **Transitous**, a public server that runs an open-source planner (MOTIS) on the world's published timetables.

- **When it's asked:** for any trip or place outside our area, and as an extra inside it, for the lines we don't have (Metro-North, PATH, NJ Transit, the ferries, Suffolk's, Long Beach's and Glen Cove's buses). Our own answers stay; one of its trips is added if it uses such a line and is at most 15 minutes slower, or saves 10.
- **Same shapes:** its answers become our own `PlanOptionOut` and board models, so the app's screens didn't need a second version. Its ids start with `x:`, which tells the app to show the line's label, skip MTA-only features (fares, elevators, alerts, live train dots) and plan from a stop's position instead of its id.
- **The track:** each ride's drawn track is resampled so there's the same number of points between every two stops. The fly-through finds stops by counting points, so it works on real tracks without extra data.
- **Being a good guest:** answers are cached for 25 to 60 seconds, every request says which app is asking, and the app credits it. Its rules ask apps to check with them before going past 720 trip searches a day, so past 360 it's only asked for trips we can't plan ourselves.
- **Limits:** a place that doesn't publish its timetables (Lagos, Port-au-Prince, Westchester's Bee-Line buses) has nothing to show. It's run by volunteers, so it can be down; our own answers wait for its extras 3 seconds at most.


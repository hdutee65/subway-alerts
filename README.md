# Subway Alerts for NYC commuters

[![CI](https://github.com/hdutee65/subway-alerts/actions/workflows/ci.yml/badge.svg)](https://github.com/hdutee65/subway-alerts/actions/workflows/ci.yml)
[![CodeQL](https://github.com/hdutee65/subway-alerts/actions/workflows/codeql.yml/badge.svg)](https://github.com/hdutee65/subway-alerts/actions/workflows/codeql.yml)

Pick your train, where you get on and off, and when you ride (for example, the F from Jay St to W 4 St, weekdays 8:00–9:00 AM). The app watches the MTA's real-time feeds during that window and sends a push notification if delays, suspensions or service changes hit **your** part of the line.

**Live demo:** https://hdutee65.github.io/subway-alerts/ · API docs: https://subway-alerts-api.vercel.app/docs

| Trip planner | Line status | Your commute, live | Commute editor |
| --- | --- | --- | --- |
| ![Trip planner route map](docs/screenshots/plan-dark.png) | ![Line status board](docs/screenshots/status-light.png) | ![Commute with next trains](docs/screenshots/commute-dark.png) | ![Editor](docs/screenshots/editor-light.png) |

## Features

- **Trip planner.** Pick any two stations and get the fastest route right now: Dijkstra's algorithm over the schedule (express vs local, transfers, walking connections inside station complexes), skipping lines that aren't running at that hour and track that is suspended, with the first wait taken from live arrivals. Drawn as a strip map with a clock time and live countdown at every stop, and one tap turns it into a watched commute.
- **Start from where you are.** Tap the location button and the search starts from every station within walking distance at once (multi-source Dijkstra), so a farther station on a faster line can win. Your position is used for that one search and never stored.
- **Walking guide.** A small map of you, the station and nearby stations, which turns with your phone's compass, plus turn hints, distance, a progress bar, and whether you'll make the train. Transfers open into step-by-step directions.
- **Works outside New York too.** Our own planner covers the subway, the LIRR and the buses of the city and Long Island. For the lines around it that aren't ours (Metro-North, PATH, NJ Transit, the ferries, Suffolk's, Long Beach's and Glen Cove's buses) and for Boston, London, Tokyo and anywhere else that publishes its timetables, the API asks [Transitous](https://transitous.org/), a free service run by volunteers, and turns its answers into the same trips, boards and guide.
- **Go from anywhere to anywhere.** Type an address or a place ("Barclays Center", "350 5th Ave", "Elmont"), not just a station. Stations are suggested first; addresses come from NYC GeoSearch and landmarks from OpenStreetMap (Photon), through the API so results are cached. The trip walks from the place to the best nearby station and from the last station to the door, and the search counts both walks.
- **Subway plus the LIRR.** Long Island Rail Road branches are part of the same route search, so a trip from Elmont or anywhere in Nassau rides the LIRR into Jamaica, Penn Station, Grand Central or Atlantic Terminal and changes to the subway there. LIRR waits come from the LIRR's live feed when it has the train, and otherwise the real timetable (the next train when you reach the platform), not an average. Where no station is close, the search widens instead of giving up and says when the walk is long.
- **Choices, and arrive by.** Up to six really different ways to go, not just other trains on the same route, found by a wider search over which lines to avoid. Each is tagged with what it's best at (fastest, no/fewer transfers, less walking) and the list can be sorted. Pick a time to leave at, or a time to *arrive by*, and the app works out when to leave.
- **Street map.** The whole trip full screen on a real map (MapLibre GL + OpenStreetMap tiles from OpenFreeMap): each train in its line color through every stop, walks dotted, your position live. The map library loads only when you open it.
- **GO mode.** Start a trip and get one big instruction at a time: walk to the station, board, "3 stops to go", "get off at the next stop", with a buzz and a notification one stop before yours. Underground there's no GPS, so stops are counted from the timetable; a GPS fix at a later station moves it forward.
- **Live departure boards.** "Trains near you" shows the next trains of every line at the stations within a short walk, like the platform countdown clocks, refreshed every 30 s. Tap any stop (on a trip or a board) for its own board.
- **Buses, MTA and NICE.** Every bus route is part of the same route search as the subway and the LIRR: 391 routes and about 16,000 stops, from the MTA's five borough feeds, MTA Bus Company and NICE (Nassau). Trips mix them the way a rider would (a NICE bus to the LIRR, the subway then a crosstown bus, or just the B61 where no train goes). Bus stops are linked to each other and to stations by short walks, and from where you are the search starts at the closest stop of *every* route around you, not just the closest few stops. When the fastest trip takes a bus, a trains-only option is offered too.
- **Trains & buses near you.** The departure board lists the stations and bus stops within a short walk: each bus route with where it's headed and when the next ones come, live from MTA Bus Time when there's a key, NICE's timetable, or otherwise how often it runs.
- **Live trains on the map.** The trains on your trip's lines move on the map, estimated from each train's next predicted stop; the ones going your way are labeled.
- **The right entrance.** Walks from an address go to the station entrance nearest to you, and the last walk leaves by the exit nearest to where you're going ("Go in by the stairs on the south side", step-free ones marked), from the MTA's open data on all 2,100 entrances. The map, the walking guide and GO mode all aim for that door.
- **Elevator outages.** Elevators out at the stations where you get on or off a train, from the MTA's elevator feed, with when they're due back and the MTA's own way around them.
- **Works offline.** The same planner runs on the phone from the schedule when there's no signal (most of the subway). A parity test checks it gives the same answers as the server.
- **iPhone app.** The same app wrapped with Capacitor for the App Store / Xcode ([docs/IOS.md](docs/IOS.md)); or add the web app to your Home Screen from Safari.
- **Live line status** for all 26 subway routes and the LIRR branches, built from the MTA service-alerts feeds. It opens instantly from the last answer and puts the lines near you first, wherever you are, even far from the subway.
- **Commutes with transfers.** Up to 4 legs per trip, any days, any time window, plus a lead time ("start alerting 15 min before"). Each card shows when it's watched, live next trains, each leg's status and the last alert.
- **Precise matching.** An alert only counts if it is on your route, in your direction, and touches a station between your origin and destination. A planned reroute in Coney Island won't ping someone riding from Jay St to W 4 St.
- **Long-wait detection.** Most trip feeds don't report delays, so the app compares the wait for the next train at your station with the *scheduled* gap between trains at that hour.
- **Web Push notifications** (free, no SMS, no email account needed). Installable PWA, works offline for the app shell. On iPhone, add it to the Home Screen first.
- **Email alerts, if you want them.** For a computer where browser notifications are blocked (a school laptop) or as well as push: confirm the address by a link, and every alert has a one-click unsubscribe. Off unless the server has a [Resend](https://resend.com) key.
- **Private by design.** No accounts, no tracking cookies, and no email unless you ask for alerts by email. A random device key in your browser; only its hash is stored. One button deletes everything.

## Architecture

```mermaid
flowchart LR
    subgraph MTA["MTA real-time feeds (free, no key)"]
        A["Service alerts<br/>JSON + Mercury extension"]
        T["Trip updates<br/>GTFS-Realtime protobuf<br/>8 feeds by line group"]
    end
    S["Static GTFS schedule"] -->|"build_static.py (offline)"| D["subway.json<br/>stations, stop orders,<br/>scheduled headways"]

    subgraph API["FastAPI app (Vercel Python function; Docker locally)"]
        C["MtaClient<br/>30 s cache, one request per feed"]
        M["matching.py<br/>pure functions"]
        P["Poller<br/>one run per trigger"]
        R["REST API<br/>rate limited"]
        W["Web Push sender<br/>VAPID"]
    end

    A --> C
    T --> C
    D --> M
    C --> P --> M
    C --> R
    P -->|"new match"| DB[("Postgres / SQLite<br/>devices, commutes,<br/>push subscriptions,<br/>sent notifications")]
    P --> W --> PS["Browser push service<br/>(Google / Mozilla / Apple)"] --> SW
    R <--> DB

    subgraph Web["PWA (GitHub Pages)"]
        UI["Vite + TypeScript UI"]
        SW["Service worker"]
    end
    UI <-->|"HTTPS + device token"| R
    CRON["GitHub Actions cron<br/>every minute at commute times"] -->|"POST /internal/poll"| P
```

**One poll, step by step** (`backend/app/poller.py`):

1. Load enabled commutes and keep those whose window (minus lead time) is open *now* in New York time.
2. If none are, stop. No MTA requests at 3 AM when nobody is commuting.
3. Download the alerts feed and only the trip feeds for routes those commutes use.
4. Match (`backend/app/matching.py`): alerts by route, direction and station; long waits by live arrivals vs schedule.
5. Insert each match with a unique `(commute, dedupe_key)`. If the insert succeeds it's new, so push it; if it hits the unique constraint it was already sent. This makes polls safe to repeat or run from two processes.

## Tech stack

| Layer | Choice | Why |
| --- | --- | --- |
| API | Python 3.12, FastAPI, Pydantic | Typed request validation, async I/O for feeds, auto OpenAPI docs at `/docs` |
| Data | SQLAlchemy 2.0 (typed ORM); SQLite locally, Postgres in prod | Same code on both; tests run on SQLite in a temp dir |
| Feeds | `gtfs-realtime-bindings` (protobuf), Pydantic for the alerts JSON | Feed format changes fail loudly in one place |
| Push | Web Push + VAPID via `pywebpush` | Free, works on Android, desktop and iOS 16.4+ |
| Frontend | Vite + TypeScript (strict), no framework, ~8 KB gzipped JS | Small enough to read in one sitting; fast on a phone on a subway platform |
| Quality | ruff, mypy `--strict`, pytest (137 tests), Vitest, Playwright (mobile + desktop), CodeQL, Dependabot | |
| Hosting | Vercel (API, free Hobby plan), Neon (Postgres, free), GitHub Pages (PWA) | $0/month, no credit card |

## Run it locally

```bash
# API
cd backend
python3 -m venv ../.venv && ../.venv/bin/pip install -e ".[dev]"
cp .env.example .env
../.venv/bin/python scripts/generate_vapid.py   # paste the two keys into .env
../.venv/bin/uvicorn app.main:app_factory --factory --env-file .env --reload
```

```bash
# Frontend (in another terminal); /api is proxied to localhost:8000
cd frontend && npm install && npm run dev
```

Open http://localhost:5173. API docs are at http://localhost:8000/docs.

### Tests

```bash
cd backend && ../.venv/bin/pytest            # unit + API tests against recorded MTA feeds
cd frontend && npm test && npm run e2e       # Vitest + Playwright (mocked API, no backend needed)
```

The parsing tests run against real feeds recorded on 2026-11-28 (`backend/tests/fixtures/`), so they need no network and give the same answer every time.

## Deployment

See [docs/DEPLOY.md](docs/DEPLOY.md): Vercel (API), Neon (free Postgres), GitHub Pages (frontend), and a GitHub Actions cron that runs the poll. The `Dockerfile` and `render.yaml` also work on any Docker host.

## What I learned

- **Real-world data is messier than the spec.** The L train's feed says `direction_id: 0` for southbound trips, so direction comes from the stop-id suffix (`L08S`) instead. Only the L feed fills in `delay`; the others leave it empty, which is why long waits are detected by comparing against the schedule.
- **Precompute what doesn't change.** The static schedule is ~40 MB of CSV. A one-off script turns it into a 90 KB JSON file of stations, stop orders, per-hour headways, stop-to-stop travel times and transfers, so the server starts instantly and never parses CSV at runtime.
- **Idempotency beats locking.** Recording a notification *before* sending it, guarded by a unique constraint, means duplicate polls can't double-send. No distributed lock needed.
- **Don't lie when you're blind.** If a trip feed fails to download, "no trains predicted" would be a false alarm. Failed feeds are tracked per route and gap checks skip them.
- **Free hosting has trade-offs.** Most free hosts now want a credit card, and serverless functions can't run a background loop. The poll is a token-protected endpoint instead, so the same code runs as a long-lived Docker server (in-process loop) or on Vercel (driven by a GitHub Actions cron).
- **Model the problem, then use the textbook algorithm.** The trip planner is plain Dijkstra once the states are right: "on a train at station X" vs "on foot at station X". Boarding costs half the scheduled gap between trains, so express-vs-local and transfer trade-offs fall out of the costs instead of special cases.
- **Big data, small graph.** The bus schedules are 550 MB of CSV unzipped (Brooklyn's stop times alone are 155 MB), so the build script streams them a trip at a time and keeps only what the planner needs (3.7 MB). Walking links between 16,000 stops would be most of that file, so they're computed at startup with a grid of ~300 m cells instead of comparing every pair.
- **Merge bugs hide in nesting.** Timetables are keyed by day type first, so merging NICE's into the LIRR's with a plain dict merge silently replaced the LIRR's weekday timetable. Merging day by day fixed it; a test now checks both survive.
- **Keep keys out of logs.** Bus Time takes its key in the query string, and HTTP clients log full URLs. The bus client turns the HTTP library's request logging down and rewrites its errors without the URL, and the tests check the key never shows up in an error.
- **Testing time-based code** means passing `now` in instead of reading the clock, and keeping matching logic as pure functions.

## Credits and disclaimer

Data from the [MTA developer feeds](https://api.mta.info/), the MTA's [subway entrances](https://data.ny.gov/d/i9wp-a4ja) open data, [MTA Bus Time](https://bustime.mta.info/), and [NICE](https://www.nicebus.com/)'s bus schedules. This project is not affiliated with or endorsed by the MTA. Line colors come from the MTA's public GTFS data so riders can recognize their line; the app's design and icon are its own (no MTA logos or signage). The street map uses [OpenFreeMap](https://openfreemap.org/) tiles with © [OpenMapTiles](https://openmaptiles.org/) and © OpenStreetMap contributors' data, drawn by [MapLibre GL JS](https://maplibre.org/). Address search uses [NYC GeoSearch](https://geosearch.planninglabs.nyc/) (NYC Planning) and [Photon](https://photon.komoot.io/) with © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors' data; only the typed text is sent to them. Trips and departures outside our own network, and live MTA bus times without a Bus Time key, come from [Transitous](https://transitous.org/) and [its sources](https://transitous.org/sources/); it gets points rounded to about 10 m, never who asked. Alerts can be late or wrong; check official sources before you travel.

## License

MIT

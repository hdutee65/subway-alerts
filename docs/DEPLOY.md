# Deploying for $0 (no credit card)

| Piece | Service (free tier) | Notes |
| --- | --- | --- |
| Database | [Neon](https://neon.tech) Postgres | Turn off connection pooling and copy the direct connection string |
| API | [Vercel](https://vercel.com) Hobby, Python (FastAPI) function | Imported from this repo with Root Directory `backend`; redeploys on every push |
| Frontend | GitHub Pages | Deployed by `.github/workflows/pages.yml` on pushes that touch `frontend/` |
| Poll trigger | GitHub Actions cron | `.github/workflows/keepalive.yml`, about once a minute during commute hours |

The live setup: API at https://subway-alerts-api.vercel.app, app at https://hdutee65.github.io/subway-alerts/.

Each step that creates an account is something you do yourself.

## 1. Database

Create a free Neon project, open **Connect**, turn **Connection pooling** off and copy the connection string (`postgresql://...`). The app switches it to the `psycopg` driver and creates its tables on start.

## 2. API on Vercel

1. Add New → Project → import this repo. Set **Root Directory** to `backend`; Vercel detects FastAPI and serves the `app` object in `backend/index.py`.
2. Environment variables (you can paste a whole `.env` block into the first Key field):
   - `DATABASE_URL`: from step 1
   - `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`: run `python backend/scripts/generate_vapid.py` locally
   - `VAPID_SUBJECT`: a `mailto:` address or an `https://` URL push services can use to reach you
   - `POLL_TOKEN`: a long random string, also saved as the `POLL_TOKEN` GitHub Actions secret
   - `CORS_ORIGINS=https://<your-user>.github.io`, `TRUST_PROXY=true`, `RUN_POLLER=false`
   - `LOG_FORMAT` (optional): `json` (the default: one JSON object per line, searchable by field in Vercel's logs) or `text`
   - `MTA_BUS_TIME_KEY` (optional): a free key from [MTA Bus Time](https://register.developer.obanyc.com/). With it, "Trains near you" also lists the next buses at the stops within a 5-minute walk; without it, buses are simply left out. Never commit it: it travels in Bus Time's query string, so the app doesn't log those URLs.
   - `RESEND_API_KEY`, `EMAIL_FROM` and `APP_URL` (optional): email alerts. Make a free [Resend](https://resend.com) account (3,000 emails a month), verify a domain you own there, create an API key, and set `EMAIL_FROM` to an address on that domain (`Subway Alerts <alerts@your-domain>`). `APP_URL` is the GitHub Pages address from step 3; the links in emails open it. Without these, the email card simply doesn't show.
3. Deploy, then check `https://<project>.vercel.app/health` returns `{"ok": true, ...}`. Once polls run (step 4), it also shows `last_poll_at` and `last_poll_age_seconds`.

`RUN_POLLER=false` because a serverless function only runs while it handles a request, so a background loop would never fire. Step 4 drives the poll instead.

## 3. Frontend on GitHub Pages

1. Repo Settings → Pages → Source: **GitHub Actions**.
2. Settings → Secrets and variables → Actions → **Variables** → `API_URL` = `https://<project>.vercel.app`.
3. Run the "Deploy frontend to GitHub Pages" workflow once (later pushes to `frontend/` deploy automatically). The site is at `https://<your-user>.github.io/subway-alerts/`.

## 4. Running the poll

`.github/workflows/keepalive.yml` calls `POST /internal/poll` (with the `X-Poll-Token` header). It asks GitHub to start it every 5 minutes, but GitHub really starts it a few times a day, so one daytime start keeps going until 8 PM New York time: every minute from 6 to 10 AM and 3 to 8 PM, every 20 minutes in between. Jobs can run for 6 hours at most, so it starts its own next run before that. A day GitHub first starts late has no polls until then (on Monday, December 21, 2026 that was 11:43 AM), so use the timer below too. It needs the `API_URL` variable and the `POLL_TOKEN` secret. Polling every minute keeps Neon's free database awake, which is why it doesn't run every minute all day.

`.github/workflows/uptime.yml` checks `/health` every 15 minutes with the same `API_URL` variable and fails (GitHub emails you) if the API is down or, during commute hours, the last poll is over 30 minutes old.

GitHub gives no promise about start times, and its terms are written for building and testing software, so for steadier timing a free [cron-job.org](https://cron-job.org) job can call the same URL every minute (method `POST`, header `X-Poll-Token: <POLL_TOKEN>`). Polls are idempotent, so overlapping triggers never double-send.

## Other hosts

`backend/Dockerfile` runs anywhere that takes a Docker image. With a long-lived server, set `RUN_POLLER=true` and the app polls every 60 seconds by itself. `render.yaml` is a ready-made Render Blueprint (Render now asks for a card even on its free plan).

## Smoke test

1. Open the site on your phone, add a commute that covers right now, turn on notifications, and tap "Send a test".
2. On iPhone: Share → Add to Home Screen first, then open it from the Home Screen.

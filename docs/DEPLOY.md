# Deploying for $0

Each step that creates an account is something you do yourself; no step needs a credit card.

| Piece | Service (free tier) | Notes |
| --- | --- | --- |
| Database | [Neon](https://neon.tech) or [Supabase](https://supabase.com) Postgres | Render's own free Postgres is deleted after 30 days, so use one of these |
| API | [Render](https://render.com) web service, Docker | Sleeps after ~15 min idle; see "Keeping the poller awake" |
| Frontend | GitHub Pages | Deployed by `.github/workflows/pages.yml` |
| Poll trigger (optional) | [cron-job.org](https://cron-job.org) | Calls `POST /internal/poll` every minute |

## 1. Push the repo to GitHub

```bash
git remote add origin https://github.com/hdutee65/subway-alerts.git
git push -u origin main
```

## 2. Database

Create a free Postgres project and copy its connection string (`postgresql://...`). The app converts it to the `psycopg` driver automatically and creates its tables on start.

## 3. API on Render

1. New → Blueprint → pick the repo. Render reads `render.yaml`.
2. Fill in the secret env vars:
   - `DATABASE_URL`: from step 2
   - `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`: run `python backend/scripts/generate_vapid.py` locally
   - `VAPID_SUBJECT`: `mailto:` plus an email the push services can contact
3. `POLL_TOKEN`: the same long random string saved as the `POLL_TOKEN` GitHub Actions secret (step 5).
4. Check `https://<your-service>.onrender.com/health` returns `{"ok": true, ...}`.

## 4. Frontend on GitHub Pages

1. Repo Settings → Pages → Source: **GitHub Actions**.
2. Settings → Secrets and variables → Actions → **Variables** → add `API_URL` = `https://<your-service>.onrender.com`.
3. Run the "Deploy frontend to GitHub Pages" workflow (Actions tab → Run workflow). It is manual until the API exists; afterwards add a `push` trigger so every change deploys. The site is at `https://hdutee65.github.io/subway-alerts/`.
4. Make sure `CORS_ORIGINS` on Render includes `https://hdutee65.github.io`.

## 5. Keeping the poller awake

The free Render instance stops when idle, and so does the in-process poll loop. `.github/workflows/keepalive.yml` calls `POST /internal/poll` every 5 minutes during commute hours. It needs the `API_URL` variable from step 4 and a `POLL_TOKEN` repository secret equal to the server's `POLL_TOKEN`.

For tighter timing, you can use cron-job.org instead:

- URL: `https://<your-service>.onrender.com/internal/poll`
- Method: `POST`, header `X-Poll-Token: <POLL_TOKEN>`
- Schedule: every minute, e.g. 5:00–23:59 New York time (fewer wake-ups overnight)

Each call runs one poll, and the traffic keeps the instance warm. Polls are idempotent, so overlapping with the in-process loop never double-sends.

## 6. Smoke test

1. Open the site on your phone, add a commute that covers right now, turn on notifications, and tap "Send a test".
2. On iPhone: Share → Add to Home Screen first, then open it from the Home Screen.

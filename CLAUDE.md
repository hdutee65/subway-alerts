# Subway Alerts: notes for Claude

NYC subway, bus, LIRR and NICE trip planner and alerts.
- `backend/`: FastAPI, deployed on Vercel (https://subway-alerts-api.vercel.app). Pushing to `main` deploys it.
- `frontend/`: Vite + TypeScript PWA (GitHub Pages: https://hdutee65.github.io/subway-alerts/), also
  wrapped as a Capacitor iPhone app. Setting up a new computer: `docs/NEW-COMPUTER.md`.

## Commands
- Frontend lint and types: `cd frontend && npm run lint`
- Unit tests: `npx vitest run`; e2e: `npx playwright test --workers=2`. E2e can flake when the
  machine is busy; rerun the failures alone (`--last-failed --workers=1`) before calling it broken.
- Backend tests: `cd backend && ../.venv/bin/python -m pytest -q`
- iPhone install (Mac only, phone unlocked): `cd frontend && bash scripts/install-iphone.sh`

## Code
- DOM is built with `h()` from `src/dom.ts` (no framework). Maps are MapLibre in
  `src/views/routemap.ts`; our own map colors are `PALETTE` / `paintBase()` there.
- Comments explain why, in plain words.

## Rules
- Never print, log or commit keys. The Google Maps key is in `frontend/.env.local` (gitignored)
  and the GitHub repo variable `GOOGLE_MAPS_KEY`; the Bus Time key lives only on Vercel.
- The user types every password themself. Ask before creating any hosting or third-party account.
- Location is never stored on a server or put in our URLs (send it in POST bodies).
- Don't make up transit data (fares, times, tracks): say what isn't known.
- Don't copy another app's look; take the idea and use our own style.
- Pushing to `main` is routine. Commit only the files you changed. Don't commit
  `frontend/ios/App/App.xcodeproj/xcshareddata/`.
- The user is on an iPhone: after a user-facing change, install it on the phone and say what
  to look for.

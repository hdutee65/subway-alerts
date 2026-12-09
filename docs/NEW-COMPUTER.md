# Working on Subway Alerts from another computer

Everything except two secret files lives on GitHub (`hdutee65/subway-alerts`), so a new
computer only needs the tools, a clone, and those secrets.

## 1. Install the tools

- **Git** and a GitHub login (`gh auth login`, or GitHub Desktop).
- **Node.js 22 or newer** (nodejs.org).
- **Python 3.11 or newer** (python.org).
- **Claude Code**: the Claude desktop app (Code tab), or `npm install -g @anthropic-ai/claude-code`
  and run `claude` in the project folder.
- Only for installing on the iPhone: a **Mac with Xcode**, signed in with the same Apple ID
  (team HYXY2X6Z79). Windows and Linux can do everything else.

## 2. Get the code

```bash
git clone https://github.com/hdutee65/subway-alerts.git
cd subway-alerts
```

## 3. Bring the secrets over (never through GitHub or a chat)

These files are on purpose not in the repo. Copy them by USB stick, AirDrop, or a password
manager:

| File | What's in it | Needed for |
|---|---|---|
| `frontend/.env.local` | `VITE_GOOGLE_MAPS_KEY` | Street View in your local builds and iPhone installs |
| `backend/.env` | VAPID keys, optional `MTA_BUS_TIME_KEY` | Running the API on your computer |

You can skip both: without `.env.local` Street View is just hidden, and `backend/.env` can be
made fresh from `backend/.env.example` (see the README). The live site and API keep their keys
on GitHub and Vercel, so nothing there changes.

## 4. Install and run

```bash
cd backend && python3 -m venv ../.venv && ../.venv/bin/pip install -e ".[dev]" && cd ..
cd frontend && npm install && npx playwright install chromium && cd ..
```

Then follow **Run it locally** in the README (API in one terminal, `npm run dev` in another).

## 5. Pick up where you left off with Claude

Claude's memory of past chats stays on the computer they happened on. What carries over is
the repo itself: the code, this guide and the README. A `CLAUDE.md` file at the top of the repo
(project rules and commands) would be read by Claude Code in every new session on any
computer; ask Claude to create one if the repo doesn't have it yet. To start, open the folder
in Claude Code and say what you want to work on.

## Keeping two computers in step

- Before you start: `git pull`.
- When you stop: ask Claude to commit and push (or `git add -A && git commit && git push`).
- Pushing to `main` deploys the API (Vercel) and the website (GitHub Pages) by itself.

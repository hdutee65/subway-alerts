"""Entry point for Vercel's Python runtime, which looks for a module-level `app`.

Elsewhere (Docker, local dev) the app is started with `uvicorn app.main:app_factory --factory`.
"""

from app.main import app_factory

app = app_factory()

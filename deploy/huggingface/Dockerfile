# Dockerfile for the Hugging Face Space that hosts the API (free, no credit card).
# The Space holds only this file and README.md; the code comes from the public
# GitHub repo at build time. To ship new code: Space Settings -> "Factory rebuild".
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PORT=7860
WORKDIR /app

RUN python -c "import urllib.request; urllib.request.urlretrieve('https://codeload.github.com/hdutee65/subway-alerts/tar.gz/refs/heads/main', '/tmp/src.tgz')" \
 && mkdir /tmp/src && tar -xzf /tmp/src.tgz -C /tmp/src --strip-components=1 \
 && cp -r /tmp/src/backend/pyproject.toml /tmp/src/backend/app . \
 && rm -rf /tmp/src /tmp/src.tgz \
 && pip install . \
 && useradd --create-home --uid 1000 appuser

# Spaces run the container as uid 1000 and route traffic to app_port (7860).
USER appuser
EXPOSE 7860
CMD ["sh", "-c", "uvicorn app.main:app_factory --factory --host 0.0.0.0 --port ${PORT} --proxy-headers --forwarded-allow-ips='*'"]

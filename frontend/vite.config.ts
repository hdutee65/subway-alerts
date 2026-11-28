import { defineConfig } from "vitest/config";

export default defineConfig({
  // GitHub Pages serves the site from /subway-alerts/; set BASE_PATH there.
  base: process.env.BASE_PATH ?? "/",
  server: {
    // In dev, send /api calls to the FastAPI server so no CORS setup is needed.
    proxy: { "/api": "http://127.0.0.1:8000", "/health": "http://127.0.0.1:8000" },
  },
  test: {
    environment: "jsdom",
    include: ["tests/unit/**/*.test.ts"],
  },
});

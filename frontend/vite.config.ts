import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// Lets the browser open the connection to the API while it is still loading the app.
function preconnectApi(): Plugin {
  const api = process.env.VITE_API_URL;
  return {
    name: "preconnect-api",
    transformIndexHtml: () =>
      api ? [{ tag: "link", attrs: { rel: "preconnect", href: new URL(api).origin, crossorigin: "" }, injectTo: "head" }] : [],
  };
}

export default defineConfig({
  // GitHub Pages serves the site from /subway-alerts/; set BASE_PATH there.
  base: process.env.BASE_PATH ?? "/",
  plugins: [preconnectApi()],
  server: {
    // The schedule data lives in backend/app/data; the offline planner imports it.
    fs: { allow: [".."] },
    // In dev, send /api calls to the FastAPI server so no CORS setup is needed.
    proxy: { "/api": "http://127.0.0.1:8000", "/health": "http://127.0.0.1:8000" },
  },
  test: {
    environment: "jsdom",
    include: ["tests/unit/**/*.test.ts"],
  },
});

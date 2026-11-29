import { defineConfig, devices } from "@playwright/test";

// E2E tests run the real frontend against a mocked API (see tests/e2e/mock-api.ts), so they
// need no backend and no network. Locally, PW_CHANNEL=chrome uses the installed Chrome.
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: "http://127.0.0.1:4173",
    trace: "retain-on-failure",
    // The mocked API (page.route) can miss requests once a service worker controls the
    // page, so tests run without one; the offline test turns it back on.
    serviceWorkers: "block",
    channel: process.env.PW_CHANNEL,
  },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], channel: process.env.PW_CHANNEL } },
    { name: "desktop", use: { ...devices["Desktop Chrome"], channel: process.env.PW_CHANNEL } },
  ],
  webServer: {
    command: "npx vite build && npx vite preview --port 4173 --strictPort --host 127.0.0.1",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});

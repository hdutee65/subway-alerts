import type { CapacitorConfig } from "@capacitor/cli";

// The native iPhone app is the same web app, bundled inside a WebView (see docs/IOS.md).
// Build it with `npm run build:ios`, which points it at the live API.
const config: CapacitorConfig = {
  appId: "io.github.hdutee65.subwayalerts",
  appName: "Subway Alerts",
  webDir: "dist",
  plugins: {
    // Short, and hides on its own so a slow or failed script can never leave it stuck.
    SplashScreen: { launchAutoHide: true, launchShowDuration: 400, backgroundColor: "#101418" },
  },
  ios: {
    contentInset: "never", // the app handles the notch itself (viewport-fit=cover)
    backgroundColor: "#101418",
  },
};

export default config;

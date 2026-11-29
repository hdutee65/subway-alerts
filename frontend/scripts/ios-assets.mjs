// Renders the iOS app icon (1024x1024) and launch image from public/icon.svg.
// Run from frontend/: node scripts/ios-assets.mjs   (uses Playwright's Chromium)
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const svg = readFileSync(new URL("../public/icon.svg", import.meta.url), "utf8");
const assets = new URL("../ios/App/App/Assets.xcassets/", import.meta.url).pathname;
const browser = await chromium.launch({ channel: process.env.PW_CHANNEL });
const page = await browser.newPage();

await page.setViewportSize({ width: 1024, height: 1024 });
await page.setContent(`<style>*{margin:0}svg{width:1024px;height:1024px;display:block}</style>${svg}`);
await page.screenshot({ path: `${assets}AppIcon.appiconset/AppIcon-512@2x.png`, omitBackground: false });

// Launch image: the bell on the app's dark background, centered.
await page.setViewportSize({ width: 2732, height: 2732 });
await page.setContent(
  `<style>*{margin:0}body{background:#101418;display:grid;place-items:center;height:2732px}svg{width:520px;height:520px}</style>${svg}`,
);
for (const name of ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"]) {
  await page.screenshot({ path: `${assets}Splash.imageset/${name}` });
}
await browser.close();
console.log("wrote icon and launch images");

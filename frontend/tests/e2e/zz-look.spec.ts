import { expect, test } from "@playwright/test";
import { mockApi } from "./mock-api";
const OUT = "/tmp/claude-0/-home-user-subway-alerts/9f0c8c02-aee7-587a-894a-2e9654e31669/scratchpad/shots";
for (const scheme of ["light", "dark"] as const) {
  test(`look ${scheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await mockApi(page, { withCommute: true });
    await page.goto("./#status");
    await expect(page.getByRole("button", { name: "6 train Delays" })).toBeVisible();
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/look-status-${scheme}.png`, fullPage: true });
    await page.goto("./#plan");
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/look-planform-${scheme}.png` });
    await page.goto("./#plan?from=L08&to=631");
    await expect(page.locator(".route").first()).toBeVisible();
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/look-plan-${scheme}.png`, fullPage: true });
  });
}

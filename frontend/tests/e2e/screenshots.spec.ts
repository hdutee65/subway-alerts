// Regenerates the README screenshots: SCREENSHOTS=1 npx playwright test screenshots --project=mobile
import { expect, test } from "@playwright/test";
import { mockApi } from "./mock-api";

test.skip(!process.env.SCREENSHOTS, "only when regenerating docs/screenshots");

const OUT = "../docs/screenshots";

for (const scheme of ["light", "dark"] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await mockApi(page, { withCommute: true });

    await page.goto("./#status");
    await expect(page.getByRole("button", { name: "6 train Delays" })).toBeVisible();
    await page.screenshot({ path: `${OUT}/status-${scheme}.png` });

    await page.goto("./#plan?from=L08&to=631");
    await expect(page.getByText("You've arrived")).toBeVisible();
    await page
      .locator(".trip-hero")
      .evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 12));
    await page.screenshot({ path: `${OUT}/plan-${scheme}.png` });

    await page.goto("./#commutes");
    await page.getByRole("button", { name: "Next trains" }).click();
    await expect(page.getByRole("list", { name: "Next trains" })).toBeVisible();
    await page.screenshot({ path: `${OUT}/commute-${scheme}.png` });

    await page.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.screenshot({ path: `${OUT}/editor-${scheme}.png` });
  });
}

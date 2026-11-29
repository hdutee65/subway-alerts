import { expect, test } from "@playwright/test";
import { mockApi } from "./mock-api";

test("status board shows every line and opens alerts", async ({ page }) => {
  await mockApi(page);
  await page.goto("./");
  await expect(page.getByRole("heading", { name: "Line status" })).toBeVisible();
  await expect(page.getByRole("button", { name: / train / })).toHaveCount(26);

  const six = page.getByRole("button", { name: "6 train Delays" });
  await expect(six).toBeVisible();
  await six.click();
  await expect(page.getByRole("heading", { name: /Lexington Avenue Local/ })).toBeVisible();
  await expect(page.locator(".line-detail .alert-card").first()).toBeVisible();
});

test("add a commute and see next trains", async ({ page }) => {
  const state = await mockApi(page);
  await page.goto("./#commutes");
  await expect(page.getByText("No commutes yet.")).toBeVisible();

  await page.getByRole("button", { name: "+ Add a commute" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Line").selectOption("F");
  await dialog.getByLabel("Get on at").selectOption({ label: "Jay St-MetroTech" });
  await dialog.getByLabel("Get off at").selectOption({ label: "W 4 St-Wash Sq" });
  await dialog.getByRole("button", { name: "Sat" }).click();
  await dialog.getByLabel("From", { exact: true }).fill("08:00");
  await dialog.getByLabel("To", { exact: true }).fill("09:00");
  await dialog.getByRole("button", { name: "Save" }).click();

  await expect(dialog).toBeHidden();
  expect(state.created).toEqual([
    expect.objectContaining({
      legs: [{ route: "F", origin: "A41", destination: "D20" }],
      days: [0, 1, 2, 3, 4, 5],
      start: "08:00",
      end: "09:00",
    }),
  ]);
  await expect(page.getByText("Jay St-MetroTech → W 4 St-Wash Sq")).toBeVisible();

  await page.getByRole("button", { name: "Next trains" }).click();
  await expect(page.getByRole("list", { name: "Next trains" }).getByRole("listitem")).toHaveCount(4);
});

test("editor requires stations before saving", async ({ page }) => {
  const state = await mockApi(page);
  await page.goto("./#commutes");
  await page.getByRole("button", { name: "+ Add a commute" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert")).toHaveText("Pick where you get on and off for each train.");
  expect(state.created).toEqual([]);
});

test("settings explain privacy and notification state", async ({ page }) => {
  await mockApi(page, { withCommute: true });
  await page.goto("./#settings");
  await expect(page.getByRole("heading", { name: "Privacy" })).toBeVisible();
  await expect(page.getByText("1 visit today · 1 visit since launch")).toBeVisible();
  await expect(page.getByTestId("push-status")).not.toBeEmpty();
});

test("no horizontal scrolling on any screen", async ({ page }) => {
  await mockApi(page, { withCommute: true });
  for (const view of ["status", "plan?from=L08&to=631", "commutes", "settings"]) {
    await page.goto(`./#${view}`);
    await expect(page.locator("main h1")).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, view).toBeLessThanOrEqual(0);
  }
});

test("plan a trip and save it as a commute", async ({ page }) => {
  const state = await mockApi(page);
  await page.goto("./#plan");
  await page.getByLabel("From").fill("Bedford Av (L)");
  await page.getByLabel("To").fill("Grand Central-42 St (4 5 6)");
  await page.getByRole("button", { name: "Find the fastest route" }).click();

  const trip = page.getByRole("article");
  await expect(trip.getByText("Change platforms · 3 min")).toBeVisible();
  await expect(trip.getByText("You've arrived")).toBeVisible();
  await expect(page).toHaveURL(/#plan\?from=L08&to=631$/);

  await trip.getByRole("button", { name: "Get alerts for this trip" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  expect(state.created).toEqual([
    expect.objectContaining({
      legs: [
        { route: "L", origin: "L08", destination: "L03" },
        { route: "4", origin: "635", destination: "631" },
      ],
    }),
  ]);
});

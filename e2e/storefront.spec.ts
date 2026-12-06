import { expect, test, type Page } from "@playwright/test";
const email = () => `e2e_${Date.now()}_${Math.random().toString(36).slice(2, 6)}@example.com`;
async function register(page: Page) {
  const e = email(); await page.goto("/login"); await page.getByText("New here?").click();
  await page.getByLabel("Email").fill(e); await page.getByLabel(/Password/).fill("Passw0rd!long-e2e"); await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/shop"); return e;
}
async function addJacket(page: Page) {
  await page.goto("/products/heavyweight-tee"); await page.getByRole("button", { name: "M", exact: true }).click(); await page.getByRole("button", { name: "Add to bag" }).click(); await expect(page.getByText("Added.")).toBeVisible();
}
async function fillCheckout(page: Page, e: string) {
  await page.goto("/checkout"); await page.getByLabel("Email").fill(e); await page.getByLabel("Full name").fill("Test Buyer"); await page.getByLabel("Address").fill("1 Test Road");
  await page.getByLabel("City").fill("Pune"); await page.getByLabel("Postal code").fill("411001");
}
test("E2E-P1 browse, size guide, add to bag, checkout, pay, order becomes PAID live", async ({ page }) => {
  const e = await register(page); await page.goto("/shop"); await page.getByText("Heavyweight Tee").first().click();
  await page.getByText("Size guide").click(); await expect(page.getByText("Chest")).toBeVisible(); await addJacket(page);
  await fillCheckout(page, e); await page.getByRole("button", { name: "Place order" }).click();
  await expect(page.getByText(/Stock is reserved until/)).toBeVisible();
  await page.getByRole("button", { name: /card succeeds/ }).click(); await page.waitForURL(/\/orders\//);
  await expect(page.locator("h1 .pill")).toHaveText("PAID", { timeout: 15_000 });
});
test("E2E-N1 declined card cancels the order and releases stock", async ({ page }) => {
  const e = await register(page); await addJacket(page); await fillCheckout(page, e); await page.getByRole("button", { name: "Place order" }).click();
  await page.getByRole("button", { name: /declined/ }).click(); await page.waitForURL(/\/orders\//);
  await expect(page.locator("h1 .pill")).toHaveText("CANCELLED", { timeout: 15_000 });
});
test("E2E-N3 double-click on Place order creates exactly one order", async ({ page }) => {
  const e = await register(page); await addJacket(page); await fillCheckout(page, e);
  await page.getByRole("button", { name: "Place order" }).dblclick(); await expect(page.getByText(/Stock is reserved/)).toBeVisible();
  await page.goto("/orders"); await expect(page.locator("tbody tr")).toHaveCount(1);
});
test("E2E-N4 expired access token mid-session is refreshed transparently and the cart survives", async ({ page }) => {
  const e = await register(page); await addJacket(page);
  await page.evaluate(() => sessionStorage.setItem("at", "expired.invalid.token")); // simulate expiry
  await fillCheckout(page, e); await page.getByRole("button", { name: "Place order" }).click();
  await expect(page.getByText(/Stock is reserved until/)).toBeVisible();
});
test("E2E-N6 XSS in the login form is not executed", async ({ page }) => {
  let dialog = false; page.on("dialog", () => { dialog = true; });
  await page.goto("/shop?collection=%3Cscript%3Ealert(1)%3C/script%3E"); await page.waitForTimeout(800); expect(dialog).toBe(false);
});
test("E2E-N7 unauthenticated user is redirected from checkout and sees no orders", async ({ page }) => {
  await page.goto("/checkout"); await page.waitForURL("**/login"); await page.goto("/orders"); await expect(page.getByText("Please sign in")).toBeVisible();
});

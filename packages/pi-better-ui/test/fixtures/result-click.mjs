import assert from "node:assert/strict";
import { chromium } from "playwright-core";

let target = "";
for await (const chunk of process.stdin) target += chunk;
const browser = await chromium.launch({ executablePath: process.argv[2], chromiumSandbox: true });
try {
  const page = await browser.newPage();
  await page.goto(target);
  await page.getByRole("cell", { name: "South", exact: true }).waitFor();
  await page.getByRole("searchbox", { name: "Filter results" }).fill("South");
  const committed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/selection") &&
    response.request().method() === "POST");
  await page.getByRole("button", { name: "Apply filter" }).click();
  const response = await committed;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON().rows, [1]);
  await page.locator('#status[data-selection-version="1"]').waitFor();
  assert.equal(await page.getByRole("cell", { name: "North", exact: true }).count(), 0);
} finally {
  await browser.close();
}

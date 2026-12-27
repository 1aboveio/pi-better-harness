import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";

const [scenario, executablePath, evidence] = process.argv.slice(2);
let link = "";
for await (const chunk of process.stdin) link += chunk;
const browser = await chromium.launch({ executablePath, chromiumSandbox: true });
const context = await browser.newContext({ viewport: { width: 760, height: 640 } });
const page = await context.newPage();
page.setDefaultTimeout(4500);
const workers = [];
const requests = [];
const errors = [];
const observations = {};
page.on("worker", worker => workers.push(new URL(worker.url()).pathname));
page.on("request", request => requests.push(new URL(request.url()).pathname));
page.on("pageerror", error => errors.push(error.message));
const amount = page.getByLabel("Purchase amount", { exact: true });
const fallback = page.getByRole("table");
const state = page.locator("#interactive-status");
const reset = page.getByRole("button", { name: "Reset interactive view" });
const text = async (locator, value) => locator.getByText(value, { exact: true }).or(locator.filter({ hasText: value })).waitFor();
async function waitForFallback(message, cell = "80") {
  await text(state, message);
  await fallback.getByRole("cell", { name: cell }).waitFor();
}

try {
  const started = performance.now();
  const response = await page.goto(link);
  assert.match(response.headers()["content-security-policy"], /worker-src 'self'/);
  const asciiOverflow = scenario === "page-jsx-ascii-limit";
  await page.getByRole("heading", { name: asciiOverflow ? "Fallback" : "Purchase amount" }).waitFor();
  if (asciiOverflow || ["page-jsx-invalid", "page-jsx-limit", "page-jsx-dynamic"].includes(scenario)) {
    await waitForFallback("could not be prepared", asciiOverflow ? "4" : "80");
    if (asciiOverflow) await fallback.getByRole("columnheader", { name: "Sort by Guests" }).waitFor();
    assert.equal(workers.length, 0);
    assert.ok(!requests.includes("/runtime/host.js"));
  } else if (scenario === "page-jsx-dom") {
    await page.getByText("undefined,undefined,undefined,undefined").waitFor();
  } else if (scenario === "page-jsx-stall") {
    const stall = page.getByRole("button", { name: "Stall" });
    await stall.click();
    await waitForFallback("state was reset");
    await reset.click();
    await stall.waitFor();
    assert.equal(workers.length, 2);
  } else {
    await text(amount, "320 g");
    observations.firstPaintMs = Math.round(performance.now() - started);
    const firstPaintWorkers = workers.length;
    assert.equal(firstPaintWorkers, 1);
    const before = requests.slice();
    const input = page.getByRole("spinbutton", { name: "Guests" });
    const turn = performance.now();
    await input.fill("5");
    await text(amount, "400 g");
    assert.equal(await input.evaluate(node => node === document.activeElement), true);
    observations.inputToPaintMs = Math.round(performance.now() - turn);
    await input.fill("6");
    await text(amount, "480 g");
    assert.equal(await input.evaluate(node => node === document.activeElement), true);
    const reserve = page.getByRole("checkbox", { name: "Reserve" });
    await reserve.check();
    await text(amount, "600 g");
    await reserve.uncheck();
    await text(amount, "480 g");
    const units = page.getByRole("combobox", { name: "Unit" });
    await units.press("k");
    observations.selectedUnit = await units.inputValue();
    observations.amountAfterUnit = await amount.textContent();
    await text(amount, "0.48 kg");
    const add = page.getByRole("button", { name: "Add a guest" });
    await add.click();
    await text(amount, "0.56 kg");
    await add.click();
    await text(amount, "0.64 kg");
    assert.deepEqual(requests, before);
    assert.equal(workers.length, firstPaintWorkers);
    await reset.click();
    await text(amount, "320 g");
    assert.equal(workers.length, 2);
    observations.healthyReset = true;

    // Exercise real resource loading failures on a fresh navigation.
    await page.route("**/runtime/host.js", route => route.abort());
    await page.reload();
    await waitForFallback("engine is unavailable");
    await page.unroute("**/runtime/host.js");
    await page.route("**/runtime/worker.js", route => route.abort());
    await page.reload();
    await waitForFallback("state was reset");
    await page.unroute("**/runtime/worker.js");
    await reset.click();
    await text(amount, "320 g");
    observations.workerLoadRecovery = true;

    const copy = await context.newPage();
    copy.setDefaultTimeout(4500);
    const copyReady = copy.waitForResponse(response => response.url().endsWith("/instances") && response.status() === 201);
    await copy.goto(link);
    const instanceResponse = await copyReady;
    const { instance } = await instanceResponse.json();
    const copyAmount = copy.getByLabel("Purchase amount", { exact: true });
    await text(copyAmount, "320 g");
    assert.notEqual(await page.locator("#instance-label").textContent(), await copy.locator("#instance-label").textContent());
    await copy.getByRole("spinbutton", { name: "Guests" }).fill("10");
    await text(copyAmount, "800 g");
    await text(amount, "320 g");
    const copyWorker = copy.workers()[0];
    assert.ok(copyWorker);
    const workerClosed = copyWorker.waitForEvent("close", { timeout: 4500 });
    const tabUrl = `${instanceResponse.url()}/${instance.instanceId}`;
    const headers = { Authorization: `Bearer ${instance.token}` };
    for (const route of ["selection", "action"]) {
      const refused = await copy.request.post(`${tabUrl}/${route}`, { headers, data: {} });
      assert.equal(refused.status(), 404);
    }
    const released = await copy.request.delete(tabUrl, { headers });
    assert.equal(released.status(), 204);
    await workerClosed;
    await copy.getByText("This link is missing, expired, or no longer available.").waitFor();
    await text(amount, "320 g");
    observations.duplicateTabIsolationAndDisposal = true;
  }
  assert.equal(errors.length, 0, errors.join("\n"));
  console.log(`${scenario}: installed Chrome ${browser.version()} PASS`);
} catch (error) {
  await page.screenshot({ path: join(evidence, "failure.png"), timeout: 1500 }).catch(() => {});
  throw error;
} finally {
  await writeFile(join(evidence, "browser.json"), JSON.stringify({ chromium: browser.version(), requests, workers, errors, observations }, null, 2));
  await browser.close();
}

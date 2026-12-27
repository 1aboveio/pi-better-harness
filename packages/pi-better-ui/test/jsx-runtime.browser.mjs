import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { compileJsx } from "../src/jsx/compiler.ts";
import { ResultServer } from "../src/result-server.ts";

const evidence = process.env.UI_RUNTIME_EVIDENCE;
const executablePath = process.env.UI_CHROME;
assert(evidence && executablePath, "Set UI_RUNTIME_EVIDENCE and UI_CHROME");
await mkdir(evidence, { recursive: true });
const load = (path) => readFile(new URL(path, import.meta.url), "utf8");
const compile = async (source) => {
  const result = await compileJsx(source);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.code;
};
const fixtures = Object.fromEntries(await Promise.all(["hooks", "graph"].map(async name =>
  [name, await compile(await load(`./fixtures/jsx-${name}.jsx`))])));
const host = await load("../runtime/host.js");
const worker = await load("../runtime/worker.js");
const html = `<meta charset="utf-8"><title>Isolated JSX</title><button id="outside">Standalone control</button>
<div id="fixtures"></div><script type="module" src="/fixture.js"></script>`;
const fixture = `import { mountJsx } from './host.js';
const fixtures = ${JSON.stringify(fixtures)};
window.mount = (name, data = null, code = fixtures[name]) => {
  const outer = document.createElement('section');
  const surface = document.createElement('div');
  const status = document.createElement('output');
  const restart = document.createElement('button');
  restart.textContent = 'Restart';
  const samples = [];
  outer.id = name;
  outer.append(status, restart, surface);
  document.querySelector('#fixtures').append(outer);
  const handle = mountJsx(surface, { code, data: JSON.stringify(data), onStatus(value) {
    outer.dataset.status = value.state;
    outer.dataset.reason = value.reason || '';
    status.textContent = value.state + (value.reset ? ' / component state reset' : '');
    restart.hidden = value.state !== 'failed';
    window.onMountStatus?.(name, value);
  }, onTurn(sample) { samples.push(sample); }});
  restart.onclick = () => handle.restart();
  mounts[name] = { handle, samples };
};
window.mounts = Object.create(null);
document.querySelector('#outside').onclick = event => { event.currentTarget.textContent = 'Standalone control works'; };`;
const csp = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";
const requests = [];
const canaryRequests = [];
const canary = createServer((req, res) => {
  canaryRequests.push(req.url);
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end('<link rel="icon" href="data:,">Browser request observer control');
});
const server = createServer((req, res) => {
  requests.push(req.url);
  const [path] = req.url.split("?");
  const assets = { "/": html, "/host.js": host, "/worker.js": worker, "/fixture.js": fixture };
  const body = Object.hasOwn(assets, path) ? assets[path] : undefined;
  res.writeHead(body ? 200 : 404, { "Content-Type": path.endsWith(".js") ? "text/javascript" : "text/html", "Content-Security-Policy": csp });
  res.end(body);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
await new Promise(resolve => canary.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const canaryOrigin = `http://127.0.0.1:${canary.address().port}`;
const browser = await chromium.launch({ executablePath, chromiumSandbox: true });
const context = await browser.newContext({ viewport: { width: 1000, height: 940 } });
await context.addInitScript(() => {
  const NativeWorker = window.Worker;
  window.workerAudit = { launches: 0, boots: 0, terminations: 0, held: 0 };
  window.Worker = class extends NativeWorker {
    constructor(...args) { super(...args); workerAudit.launches++; }
    postMessage(message) {
      if (message.seq === 0) workerAudit.boots++;
      if (message.seq > 0 && window.holdTurn) {
        window.holdTurn = false;
        window.releaseTurn = () => super.postMessage(message);
        workerAudit.held++;
        return;
      }
      super.postMessage(message);
    }
    terminate() { workerAudit.terminations++; super.terminate(); }
  };
});
await context.tracing.start({ screenshots: true, snapshots: true });
const page = await context.newPage();
page.setDefaultTimeout(4000);
const logs = [];
const browserRequests = [];
const measurements = {};
context.on("request", request => browserRequests.push({ url: request.url(), type: request.resourceType() }));
context.on("requestfailed", request => logs.push(["requestfailed", request.url(), request.failure()?.errorText]));
page.on("pageerror", error => logs.push(["pageerror", error.message]));
page.on("console", message => logs.push(["console", message.type(), message.text()]));
const state = async (name, expected, reason = "") => {
  await page.locator(`#${name}[data-status="${expected}"][data-reason="${reason}"]`).waitFor();
};
const mount = async (name, data = null, code) => page.evaluate(([name, data, code]) => window.mount(name, data, code), [name, data, code]);
const text = async (name, label, value) => {
  await page.locator(`#${name}`).getByLabel(label).filter({ hasText: value }).waitFor();
  assert.equal(await page.locator(`#${name}`).getByLabel(label).textContent(), value);
};

let step = "load";
try {
  await page.goto(origin);
  step = "hooks, continuous input, retained focus and caret";
  await mount("hooks", ["ape", "apple", "plum", "pear"]);
  await state("hooks", "ready");
  await text("hooks", "Summary", "4 matches");
  await text("hooks", "Audit", "1/0/0/0/true/true:4");
  const filter = page.getByRole("textbox", { name: "Filter" });
  await filter.pressSequentially("ap");
  await text("hooks", "Summary", "2 matches");
  await filter.press("ArrowLeft");
  await filter.press("p");
  await text("hooks", "Summary", "1 matches");
  assert.deepEqual(await filter.evaluate(field => [field === document.activeElement, field.value, field.selectionStart]), [true, "app", 2]);
  await filter.press("Backspace");
  await text("hooks", "Summary", "2 matches");
  const audit = page.locator("#hooks").getByLabel("Audit");
  const [memos, cleanups] = (await audit.textContent()).split("/").map(Number);
  assert(memos >= 4 && memos <= 5, `Memo count ${memos}`);
  await text("hooks", "Audit", `${memos}/${memos - 1}/0/0/true/true:2`);
  assert.equal(cleanups, memos - 1);
  await page.getByRole("button", { name: "Switch units" }).click();
  await text("hooks", "Summary", "50%");
  await page.getByRole("button", { name: "Toggle summary" }).click();
  await page.getByLabel("Summary").waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Toggle summary" }).click();
  await text("hooks", "Summary", "50%");
  await text("hooks", "Audit", `${memos}/${memos - 1}/1/1/true/true:2`);

  step = "authorized props refresh preserves local state and only updates the target worker";
  const refreshCase = await compile(`import {useState} from "react"; export default function A({data}) {
    const [filter,setFilter] = useState("");
    return <section><input aria-label="Refresh filter" value={filter} onInput={setFilter}/>
      <output aria-label="Snapshot">{data.version + ':' + filter}</output></section>;
  }`);
  await mount("refresh", { version: "v1" }, refreshCase);
  await text("refresh", "Snapshot", "v1:");
  const refreshFilter = page.getByRole("textbox", { name: "Refresh filter" });
  await refreshFilter.fill("selection");
  await text("refresh", "Snapshot", "v1:selection");
  const baseline = await page.evaluate(() => [workerAudit.launches, mounts.hooks.samples.length, mounts.refresh.samples.length]);
  assert.equal(await page.evaluate(() => mounts.refresh.handle.setData(JSON.stringify({ version: "v2" }))), true);
  await text("refresh", "Snapshot", "v2:selection");
  assert.deepEqual(await page.evaluate(() => [workerAudit.launches, mounts.hooks.samples.length, mounts.refresh.samples.length]),
    [baseline[0], baseline[1], baseline[2] + 1]);
  assert.equal(await refreshFilter.evaluate(field => field === document.activeElement), true);
  await page.evaluate(() => { mounts.refresh.handle.dispose(); document.querySelector("#refresh").remove(); });

  step = "generated public row selection and directed refresh reconcile delayed receipts";
  {
    const results = new ResultServer(undefined, { approveData: async () => true });
    const copies = await browser.newContext();
    const [a, b] = await Promise.all([copies.newPage(), copies.newPage()]);
    try {
      let reads = 0;
      await a.addInitScript(() => {
        const onmessage = Object.getOwnPropertyDescriptor(WebSocket.prototype, "onmessage");
        Object.defineProperty(WebSocket.prototype, "onmessage", { ...onmessage, set(handler) {
          let selection;
          onmessage.set.call(this, event => {
            const { kind } = JSON.parse(event.data);
            if (kind === "selection" && window.holdSelectionFrame) {
              selection = event;
              window.holdSelectionFrame = false;
              return;
            }
            if (kind === "data" && selection) {
              handler.call(this, selection);
              selection = undefined;
              handler.call(this, event);
            }
            handler.call(this, event);
          });
        } });
        window.holdSelectionFrame = true;
      });
      const code = await compile(`import {useState} from 'react'; export default function View({data}) {
        const [picked, set] = useState('');
        return <section><button data-pi-row={0} aria-pressed={picked === 'North'} onClick={() => set('North')}>North</button>
          <button data-pi-row={1} aria-pressed={picked === 'South'} onClick={() => set('South')}>South</button>
          <button disabled={picked === ''}>Fixture control</button>
          <output aria-label="Picked">{picked}</output>
          <output aria-label="Version">{data.snapshot?.version ?? 'Initial'}</output></section>;
      }`);
      const { reference } = await results.publish(JSON.stringify({ title: "Readings", columns: ["Station"], rows: [["North"], ["South"]] }),
        () => true, undefined, undefined, undefined, { code, reset: false, actions: ["select"] }, {
          descriptor: { action: "refresh", scope: "Public fixture", publicView: "linked-issues" },
          async read(request) {
            reads++;
            if (await request.approve()) request.finish({ data: { type: "linked-issues", completeness: "complete", source: "Fixture",
              version: "Updated", readAt: "2026-01-01T00:00:00Z", units: { estimateHours: "h" }, issues: [], statuses: [], blocks: [] } });
          },
        });
      const link = results.terminalTarget(reference, new URL(reference).hash.slice(1));
      assert.ok(link);
      await Promise.all([a.goto(link), b.goto(link)]);
      await b.getByLabel("Version").filter({ hasText: "Initial" }).waitFor();
      const north = a.getByRole("button", { name: "North", exact: true });
      const south = a.getByRole("button", { name: "South", exact: true });
      const refresh = a.getByRole("button", { name: "Refresh data" });
      const nativeControl = a.getByRole("button", { name: "Fixture control" });
      await north.waitFor();
      const [aLabel, bLabel] = await Promise.all([a, b].map(tab => tab.locator("#instance-label").textContent()));
      assert.ok(aLabel && bLabel);
      assert.notEqual(aLabel, bLabel);
      const owner = results.targetForLabel(aLabel);
      const copy = results.targetForLabel(bLabel);
      assert.ok(owner && copy);
      assert.notEqual(owner.target.instanceId, copy.target.instanceId);
      assert.equal(copy.rows, null);
      const summary = () => results.publicSummary(results.targetForLabel(aLabel).target);
      assert.equal(await north.getAttribute("aria-pressed"), "false");
      assert.equal(await nativeControl.isDisabled(), true);
      const selected = a.waitForResponse(response => new URL(response.url()).pathname.endsWith("/selection"));
      await north.click();
      assert.equal((await selected).status(), 200);
      await a.getByRole("button", { name: "North", pressed: true }).waitFor();
      assert.deepEqual(summary().sample, [["North"]]);
      assert.equal(await north.getAttribute("aria-pressed"), "true");
      assert.equal(await nativeControl.isEnabled(), true);
      await a.evaluate(() => {
        window.dataPaints = 0;
        new MutationObserver(records => { window.dataPaints += records.length; })
          .observe(document.querySelector("#data-version"), { childList: true });
      });
      await refresh.click({ timeout: 3000 });
      await a.getByLabel("Version").filter({ hasText: "Updated" }).waitFor();
      assert.equal(reads, 1);
      assert.equal(await a.evaluate(() => window.dataPaints), 1);
      assert.equal(await b.getByLabel("Version").textContent(), "Initial");

      const release = Promise.withResolvers();
      const committed = Promise.withResolvers();
      await a.route("**/selection", async route => {
        const response = await route.fetch();
        committed.resolve(response.status());
        await release.promise;
        await route.fulfill({ response });
      }, { times: 1 });
      await south.click();
      assert.equal(await committed.promise, 200);
      await a.getByRole("button", { name: "South", pressed: true }).waitFor();
      await north.click();
      release.resolve();
      await refresh.click({ trial: true, timeout: 3000 });
      assert.equal(await a.getByLabel("Picked").textContent(), "South");
      assert.deepEqual(summary().sample, [["South"]]);
      assert.equal(await north.getAttribute("aria-pressed"), "false");
      const next = a.waitForResponse(response => new URL(response.url()).pathname.endsWith("/selection"));
      await north.click();
      assert.equal((await next).status(), 200);
      await a.getByRole("button", { name: "North", pressed: true }).waitFor();
      assert.deepEqual(summary().sample, [["North"]]);
      assert.deepEqual(results.targetForLabel(bLabel), copy);
      assert.equal(await b.getByLabel("Picked").textContent(), "");
      assert.equal(await b.getByLabel("Version").textContent(), "Initial");
    } finally {
      await copies.close();
      results.close();
    }
  }

  step = "controlled select follows option value, fallback text and child edits";
  const selectCase = await compile(`import {useCallback,useState} from "react"; export default function A({data}) {
    const [swap,set]=useState(false); const change=useCallback(()=>set(previous=>!previous),[]);
    const first=swap?"b":"a", second=swap?"a":"b";
    const options = data === "values" ? <><option value={first}>First</option><option value={second}>Second</option></>
      : data === "text" ? <><option>{first}</option><option>{second}</option></>
      : data === "nested" ? <><option><span key={first}>{first}</span></option><option><span key={second}>{second}</span></option></>
      : data === "empty-value" ? <option value={swap?"":"x"}>First</option>
      : data === "empty-insert" ? <><option key="other">x</option>{swap && <option key="match" value="">Match</option>}</>
      : data === "uncontrolled" ? <><option value={swap?"":"x"}>First</option><option>y</option></>
      : swap ? <><option key="match">b</option><option key="other">c</option></> : <option key="other">c</option>;
    const value = data === "uncontrolled" ? undefined : data === "empty-value" || data === "empty-insert" ? "" : "b";
    return <section><select aria-label="Option under edit" value={value}>{options}</select>
      <select aria-label="Peer option" value="peer"><option>peer</option></select>
      <button onClick={change}>Change options</button></section>;
  }`);
  measurements.select = [];
  for (const [kind, initial, options, selectedIndex] of [
    ["values", { value: "b", index: 1 }, ["b", "a"], 0],
    ["text", { value: "b", index: 1 }, ["b", "a"], 0],
    ["nested", { value: "b", index: 1 }, ["b", "a"], 0],
    ["insert", { value: "", index: -1 }, ["b", "c"], 0],
    ["empty-value", { value: "", index: -1 }, [""], 0],
    ["empty-insert", { value: "", index: -1 }, ["x", ""], 1],
    ["uncontrolled", { value: "x", index: 0 }, ["", "y"], 1],
  ]) {
    const name = `select-${kind}`;
    await mount(name, kind, selectCase);
    await state(name, "ready");
    const root = page.locator(`#${name}`);
    const select = root.getByLabel("Option under edit");
    const selection = () => select.evaluate(element => ({ value: element.value, index: element.selectedIndex }));
    assert.deepEqual(await selection(), initial);
    if (kind === "uncontrolled") {
      await select.selectOption("y");
      assert.deepEqual(await selection(), { value: "y", index: 1 });
    }
    const peer = root.getByLabel("Peer option");
    await peer.evaluate(element => {
      const { get, set } = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
      element.valueReads = 0;
      Object.defineProperty(element, "value", { get() { this.valueReads++; return get.call(this); }, set });
    });
    const changeOptions = root.getByRole("button", { name: "Change options" });
    await changeOptions.click();
    await page.waitForFunction(id => mounts[id].samples.length === 2, name);
    const result = await select.evaluate(element => ({ options: Array.from(element.options, option => option.value),
      value: element.value, selectedIndex: element.selectedIndex }));
    assert.deepEqual(result.options, options);
    const turn = await page.evaluate(id => mounts[id].samples[1], name);
    let withoutMatch;
    if (kind === "empty-value" || kind === "empty-insert") {
      await changeOptions.click();
      await page.waitForFunction(id => mounts[id].samples.length === 3, name);
      withoutMatch = await selection();
      assert.deepEqual(withoutMatch, initial);
    }
    const peerReads = await peer.evaluate(element => element.valueReads);
    measurements.select.push({ kind, ...result, expected: { value: options[selectedIndex], selectedIndex }, withoutMatch, peerReads, turn });
    await page.evaluate(id => { mounts[id].handle.dispose(); document.getElementById(id).remove(); }, name);
  }
  assert.deepEqual(measurements.select.filter(({ value, selectedIndex, expected, peerReads }) =>
    value !== expected.value || selectedIndex !== expected.selectedIndex || peerReads !== 0), []);

  step = "transformed SVG hover, click, drag, pan, zoom and cancel";
  await mount("graph");
  await state("graph", "ready");
  const node = page.getByLabel("Movable node");
  await node.hover();
  await text("graph", "Graph state", "true/false/idle/30,30/20,20,1.5");
  await node.click();
  await text("graph", "Graph state", "true/true/idle/30,30/20,20,1.5");
  const box = (await page.getByLabel("Graph", { exact: true }).boundingBox());
  const marker = await page.locator("#graph marker").getAttribute("id");
  assert.equal(await page.locator("#graph line").getAttribute("marker-end"), `url(#${marker})`);
  const native = (x, y) => page.mouse.move(box.x + x * 2, box.y + y * 2);
  await native(65, 65); await page.mouse.down();
  await text("graph", "Graph state", "true/true/node/30,30/20,20,1.5");
  await native(80, 80); await text("graph", "Graph state", "true/true/node/40,40/20,20,1.5");
  assert.equal(await page.locator("#graph line").getAttribute("x1"), "40");
  // Chromium dispatches a trusted lostpointercapture after explicit capture loss.
  await node.evaluate(element => element.releasePointerCapture(1));
  await native(81, 81);
  await text("graph", "Graph state", "false/false/idle/40,40/20,20,1.5");
  await page.mouse.up();
  await native(200, 120); await page.mouse.down();
  await text("graph", "Graph state", "false/false/pan/40,40/20,20,1.5");
  await native(215, 130); await page.mouse.up();
  await text("graph", "Graph state", "false/false/idle/40,40/35,30,1.5");
  await page.mouse.wheel(0, -250);
  await text("graph", "Graph state", "false/false/idle/40,40/35,30,2");
  await native(115, 110);
  await text("graph", "Graph state", "true/false/idle/40,40/35,30,2");

  step = "captured pointer release before and after the pointer-down render";
  const captureCase = await compile(`import {useState} from "react"; export default function A({data}) {
    const [drag,set]=useState(false); const [cancels,cancelled]=useState(0); const [ends,ended]=useState(0);
    return <section><svg width={100} height={80}>{(!drag || data !== "target") && <rect aria-label="Target" width={100} height={80}
      onPointerDown={()=>set(true)} onPointerUp={drag && data === "up" ? undefined : () => {set(false); ended(n => n+1);}}
      onPointerCancel={drag && data === "cancel" ? undefined : () => {set(false); cancelled(n => n+1);}}/>}</svg>
      <output aria-label="Capture state">{(drag ? "dragging" : "idle") + "/" + cancels + "/" + ends}</output></section>;
  }`);
  measurements.captures = [];
  for (const timing of ["after", "before"]) {
    for (const change of ["target", "cancel", "up", "none"]) {
      const name = `capture-${timing}-${change}`;
      await mount(name, change, captureCase);
      await state(name, "ready");
      const surface = page.locator(`#${name}`);
      const summary = surface.getByLabel("Capture state");
      await surface.getByLabel("Target").hover();
      const heldBefore = await page.evaluate(() => workerAudit.held);
      if (timing === "before") await page.evaluate(() => { window.holdTurn = true; });
      await page.mouse.down();
      if (timing === "before") {
        assert.equal(await page.evaluate(() => workerAudit.held), heldBefore + 1);
        assert.equal(await surface.locator("rect").count(), 1);
        assert.equal(await summary.textContent(), "idle/0/0");
        await page.mouse.up();
        assert.equal(await page.evaluate(id => mounts[id].samples.length, name), 1);
        await page.evaluate(() => { window.releaseTurn(); window.releaseTurn = null; });
      } else {
        await text(name, "Capture state", "dragging/0/0");
        assert.equal(await surface.locator("rect").count(), change === "target" ? 0 : 1);
        await page.mouse.up();
      }
      await page.waitForFunction(id => mounts[id].samples.length >= 3, name);
      await state(name, "ready");
      const observed = await summary.textContent();
      const expected = change === "none" ? "idle/0/1" : "idle/1/0";
      measurements.captures.push({ timing, change, expected, observed });
      await page.evaluate(id => { mounts[id].handle.dispose(); document.getElementById(id).remove(); }, name);
    }
  }
  assert.deepEqual(measurements.captures.filter(({ expected, observed }) => expected !== observed), []);

  step = "captured activation follows the gesture outcome and pointer identity";
  const activationCase = await compile(`import {useState} from "react"; export default function A({data}) {
    const [drag,set]=useState(false); const [starts,begin]=useState(0); const [cancels,cancel]=useState(0);
    const [ends,end]=useState(0); const [clicks,activate]=useState(0); const [checks,check]=useState(0);
    const remove=drag && starts === 1 && data !== "live";
    return <section><svg aria-label="Activation canvas" width={100} height={80} onClick={()=>activate(n=>n+1)}>
      {!remove && <rect aria-label="Activation target" width={100} height={80}
        onPointerDown={e=>{if(data === "mutate" && starts === 0) e.pointerId+=1; set(true); begin(n=>n+1);}}
        onPointerUp={()=>{set(false); end(n=>n+1);}} onPointerCancel={()=>{set(false); cancel(n=>n+1);}}/>}</svg>
      <button onClick={()=>check(n=>n+1)}>Check gesture</button>
      <output aria-label="Activation state">{(drag ? "dragging" : "idle") + "/" + cancels + "/" + ends + "/" + clicks}</output>
      <output aria-label="Checks">{checks}</output></section>;
  }`);
  measurements.activation = [];
  for (const timing of ["before", "after"]) {
    for (const mode of ["remove", "mutate", "live"]) {
      const name = `activation-${timing}-${mode}`;
      await mount(name, mode, activationCase);
      await state(name, "ready");
      const surface = page.locator(`#${name}`);
      const target = surface.getByLabel("Activation target");
      const summary = surface.getByLabel("Activation state");
      await target.hover();
      await surface.getByLabel("Activation canvas").evaluate(svg => {
        svg.addEventListener("click", event => {
          if (event.isTrusted) svg.dataset.nativeClick = "yes";
        }, { capture: true });
      });
      const heldBefore = await page.evaluate(() => workerAudit.held);
      if (timing === "before") await page.evaluate(() => { window.holdTurn = true; });
      await page.mouse.down();
      if (timing === "before") {
        assert.equal(await page.evaluate(() => workerAudit.held), heldBefore + 1);
        assert.equal(await target.count(), 1);
      } else await text(name, "Activation state", "dragging/0/0/0");
      await page.mouse.up();
      if (timing === "before") {
        assert.equal(await surface.getByLabel("Activation canvas").getAttribute("data-native-click"), "yes");
        assert.equal(await page.evaluate(id => mounts[id].samples.length, name), 1);
        await page.evaluate(() => { window.releaseTurn(); window.releaseTurn = null; });
      }
      // Keyboard activation joins the same FIFO after release and any native click.
      const check = surface.getByRole("button", { name: "Check gesture" });
      await check.press("Enter");
      await text(name, "Checks", "1");
      const observed = await summary.textContent();
      const expected = mode === "live" ? "idle/0/1/1" : "idle/1/0/0";
      let later = null;
      if (await target.count()) {
        await target.click();
        await check.press("Enter");
        await text(name, "Checks", "2");
        later = await summary.textContent();
      }
      const expectedLater = mode === "live" ? "idle/0/2/2" : "idle/1/1/1";
      measurements.activation.push({ timing, mode, expected, observed, expectedLater, later });
      await page.evaluate(id => { mounts[id].handle.dispose(); document.getElementById(id).remove(); }, name);
    }
  }
  assert.deepEqual(measurements.activation.filter(row => row.observed !== row.expected || row.later !== row.expectedLater), []);

  step = "a second pointer cancels the old gesture before beginning the new one";
  await mount("two-pointers", null, await compile(`import {useState} from "react"; export default function A() {
    const [side,set]=useState("idle"); const [count,increment]=useState(0); const [ends,end]=useState(0);
    const cancel=()=>{set("idle"); increment(n=>n+1);};
    const finish=()=>{set("idle"); end(n=>n+1);};
    return <section><svg width={180} height={80} aria-label="Two targets"><rect x={0} width={70} height={80}
      onPointerDown={()=>set("left")} onPointerCancel={cancel} onPointerUp={finish}/><rect x={100} width={70} height={80}
      onPointerDown={()=>set("right")} onPointerCancel={cancel} onPointerUp={finish}/></svg>
      <output aria-label="Active pointer">{side + "/" + count + "/" + ends}</output></section>;
  }`));
  await state("two-pointers", "ready");
  const touch = await context.newCDPSession(page);
  const targets = await page.getByLabel("Two targets").boundingBox();
  const left = { x: targets.x + 20, y: targets.y + 30, id: 1 };
  const right = { x: targets.x + 120, y: left.y, id: 2 };
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [left] });
  await text("two-pointers", "Active pointer", "left/0/0");
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [left, right] });
  await text("two-pointers", "Active pointer", "right/1/0");
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await text("two-pointers", "Active pointer", "idle/1/1");
  await touch.detach();
  await page.evaluate(() => { mounts["two-pointers"].handle.dispose(); document.getElementById("two-pointers").remove(); });

  step = "pointer motion burst coalesces behind one in-flight event";
  await mount("burst", null, await compile(`import { useState } from 'react'; export default function Answer() {
    const [x, set] = useState(0); return <svg width={400} height={80} viewBox="0 0 400 80" aria-label="Burst surface"
      onPointerMove={event => set(Math.round(event.x))}><rect width={400} height={80}/><text x={2} y={20} fill="white" aria-label="Position">{x}</text></svg>;
  }`));
  await state("burst", "ready");
  const cdp = await context.newCDPSession(page);
  const burstBox = await page.getByLabel("Burst surface").boundingBox();
  await page.mouse.move(burstBox.x + 1, burstBox.y + 30);
  await text("burst", "Position", "1");
  const beforeBurst = await page.evaluate(() => mounts.burst.samples.length);
  await page.evaluate(() => { window.holdTurn = true; });
  await page.mouse.move(burstBox.x + 2, burstBox.y + 30);
  await Promise.all(Array.from({ length: 72 }, (_, index) => cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved", x: burstBox.x + index + 3, y: burstBox.y + 30,
  })));
  await page.mouse.move(burstBox.x + 330, burstBox.y + 30);
  await page.evaluate(() => { window.releaseTurn(); window.releaseTurn = null; });
  await text("burst", "Position", "330");
  measurements.burst = await page.evaluate(from => mounts.burst.samples.slice(from), beforeBurst);
  assert.equal(measurements.burst.length, 2);
  assert.equal(measurements.burst[0].queued, 1);
  await cdp.detach();

  step = "resource failure, interactive fallback and restart";
  const faults = await compile(`import { useState } from 'react';
    export default function Answer() { const [n, set] = useState(0); return <section>
      <button onClick={() => set(n + 1)}>Count {n}</button><button onClick={() => { while(true) {} }}>Loop</button>
      <button onClick={() => new ArrayBuffer(64 * 1024 * 1024)}>Allocate</button></section>; }`);
  await mount("faults", null, faults);
  await state("faults", "ready");
  await page.getByRole("button", { name: "Count 0" }).click();
  await page.getByRole("button", { name: "Count 1" }).waitFor();
  await page.getByRole("button", { name: "Loop" }).click();
  await state("faults", "failed", "interrupted");
  await page.getByRole("button", { name: "Standalone control" }).click();
  await page.getByRole("button", { name: "Standalone control works" }).waitFor();
  const normalRestart = await page.evaluate(() => {
    window.onMountStatus = (name, value) => {
      if (name === "faults" && value.state === "starting" && value.reset) mounts[name].handle.restart();
    };
    return { ...workerAudit };
  });
  await page.locator("#faults").getByRole("button", { name: "Restart" }).click();
  await state("faults", "ready");
  await page.getByRole("button", { name: "Count 0" }).waitFor();
  assert.match(await page.locator("#faults > output").textContent(), /state reset/);
  const afterNormalRestart = await page.evaluate(() => {
    window.onMountStatus = undefined;
    return { ...workerAudit };
  });
  assert.equal(afterNormalRestart.launches - normalRestart.launches, 1);
  assert.equal(afterNormalRestart.boots - normalRestart.boots, 1);
  await page.getByRole("button", { name: "Allocate" }).click();
  await state("faults", "failed", "allocation");
  await state("hooks", "ready");
  await state("graph", "ready");

  step = "host watchdog, worker termination and restart";
  await page.locator("#faults").getByRole("button", { name: "Restart" }).click();
  await state("faults", "ready");
  const beforeWatchdog = await page.evaluate(() => ({ ...window.workerAudit }));
  await page.evaluate(() => { window.holdTurn = true; });
  await page.getByRole("button", { name: "Count 0" }).click();
  await state("faults", "failed", "terminated");
  const afterWatchdog = await page.evaluate(() => ({ ...window.workerAudit }));
  assert.equal(afterWatchdog.held - beforeWatchdog.held, 1);
  assert.equal(afterWatchdog.terminations - beforeWatchdog.terminations, 1);
  await page.locator("#faults").getByRole("button", { name: "Restart" }).click();
  await state("faults", "ready");
  await page.getByRole("button", { name: "Count 0" }).waitFor();

  step = "revocation discards in-flight work and blocks restart";
  await page.evaluate(() => { window.holdTurn = true; });
  await page.getByRole("button", { name: "Count 0" }).click();
  await page.evaluate(() => window.mounts.faults.handle.dispose());
  await state("faults", "disposed");
  await page.evaluate(() => window.mounts.faults.handle.restart());
  await state("faults", "disposed");
  assert.equal(await page.locator("#faults > div").innerHTML(), "");

  step = "synchronous status callbacks can permanently dispose the mount";
  const invalid = await compile("export default () => <unknown/>");
  await mount("restart-disposal", null, invalid);
  await state("restart-disposal", "failed", "invalid-patch");
  const revokedRestart = await page.evaluate(() => {
    const before = { ...workerAudit };
    const { handle } = mounts["restart-disposal"];
    window.onMountStatus = (name, value) => {
      if (name === "restart-disposal" && value.state === "starting" && value.reset) handle.dispose();
    };
    handle.restart();
    handle.restart();
    handle.dispose();
    window.onMountStatus = undefined;
    return { before, after: { ...workerAudit } };
  });
  measurements.disposal = { revokedRestart, normalRestart, afterNormalRestart };
  await state("restart-disposal", "disposed");
  assert.deepEqual(revokedRestart.after, revokedRestart.before, "revocation during starting must prevent launch and boot");

  await mount("ready-disposal", null, faults);
  await state("ready-disposal", "ready");
  await page.locator("#ready-disposal").getByRole("button", { name: "Loop" }).click();
  await state("ready-disposal", "failed", "interrupted");
  const beforeReady = await page.evaluate(() => {
    const mount = mounts["ready-disposal"];
    window.onMountStatus = (name, value) => {
      if (name === "ready-disposal" && value.state === "ready" && value.reset) mount.handle.dispose();
    };
    return { ...workerAudit, turns: mount.samples.length };
  });
  await page.locator("#ready-disposal").getByRole("button", { name: "Restart" }).click();
  await state("ready-disposal", "disposed");
  const afterReady = await page.evaluate(() => {
    window.onMountStatus = undefined;
    return { ...workerAudit, turns: mounts["ready-disposal"].samples.length };
  });
  measurements.disposal.ready = { before: beforeReady, after: afterReady };
  assert.equal(afterReady.boots - beforeReady.boots, 1);
  assert.equal(afterReady.terminations - beforeReady.terminations, 1);
  assert.equal(afterReady.turns, beforeReady.turns, "a revoked ready callback must prevent delivery of the boot turn");
  assert.equal(await page.locator("#ready-disposal > div").innerHTML(), "");

  await page.evaluate(() => {
    window.onMountStatus = (name, value) => {
      if (name === "failed-disposal" && value.state === "failed") mounts[name].handle.dispose();
    };
  });
  await mount("failed-disposal", null, invalid);
  await state("failed-disposal", "disposed");
  const disposedFailure = await page.evaluate(() => {
    window.onMountStatus = undefined;
    const before = { ...workerAudit };
    mounts["failed-disposal"].handle.restart();
    return { before, after: { ...workerAudit } };
  });
  measurements.disposal.failed = disposedFailure;
  assert.deepEqual(disposedFailure.after, disposedFailure.before);

  step = "compiler allowlist and isolated guest capabilities";
  for (const source of [
    `import fs from 'node:fs'; export default () => null;`,
    `export default () => import('react');`,
    `export { default as x } from './local'; export default () => null;`,
    `export default function( {`,
  ]) assert.deepEqual(await compileJsx(source), { ok: false, reason: "invalid" });
  const pragma = await compile(`/** @jsxImportSource external */ export default () => <div/>;`);
  assert.match(pragma, /from "react\/jsx-runtime"/);
  assert.deepEqual(await compileJsx("界".repeat(25_000)), { ok: false, reason: "limit" });
  const controller = new AbortController();
  const compiling = compileJsx(`export default () => <div/>`, controller.signal);
  controller.abort();
  assert.deepEqual(await compiling, { ok: false, reason: "cancelled" });
  const isolated = await compile(`export default function Answer() {
    const names = ['document','window','fetch','XMLHttpRequest','WebSocket','indexedDB','localStorage','sessionStorage','caches',
      'navigator','File','process','require','Deno','pi','tools','postMessage','importScripts','Worker','secretMarker'];
    return <p aria-label="Guest capabilities">{names.filter(name => typeof globalThis[name] !== 'undefined').join(',') || 'unavailable'}</p>;
  }`);
  await page.evaluate(() => { window.secretMarker = "synthetic-credential"; });
  await mount("isolated", null, isolated);
  await state("isolated", "ready");
  await text("isolated", "Guest capabilities", "unavailable");

  step = "bound SVG and reject unsafe nodes, props and references";
  const observer = await context.newPage();
  await observer.goto(`${canaryOrigin}/observer-control`);
  await observer.close();
  assert.deepEqual(canaryRequests, ["/observer-control"]);
  assert(browserRequests.some(({ url }) => url === `${canaryOrigin}/observer-control`));
  const beforeInvalid = { browser: browserRequests.length, receiver: canaryRequests.length, diagnostics: logs.length };
  const invalidViews = [
    ["foreign", `<svg><foreignObject/></svg>`], ["script", `<svg><script/></svg>`],
    ["inline", `<svg><rect onClick="console.log(1)"/></svg>`], ["wrong-event", `<p onPointerDown={() => {}}>text</p>`],
    ["external", `<svg><path d="M 0 0 L 1 1" markerEnd="url(${canaryOrigin}/marker.svg#a)"/></svg>`],
    ["resource", `<svg><image href="${canaryOrigin}/image.svg"/></svg>`],
    ["missing-marker", `<svg><line markerEnd="url(#missing)"/></svg>`],
    ["huge-coordinate", `<svg><circle cx={100001}/></svg>`], ["infinite", `<svg><circle cx={Infinity}/></svg>`, "render"],
    ["bad-transform", `<svg><g transform="translate(1e999)"/></svg>`],
    ["complex-path", `<svg><path d={'M 0 0 ' + 'L 1 1 '.repeat(180)}/></svg>`],
    ["svg-nodes", `<svg>{Array.from({length: 256}, (_, i) => <circle key={i}/>)}</svg>`, "limit"],
    ["html-nodes", `<div>{Array.from({length: 512}, (_, i) => <i key={i}/>)}</div>`, "limit"],
    ["frame-bytes", `<div>{Array.from({length: 50}, (_, i) => <p key={i}>{'界'.repeat(1200)}</p>)}</div>`, "limit"],
  ];
  for (const [name, jsx, reason] of invalidViews) {
    await mount(name, null, await compile(`export default () => (${jsx});`));
    await state(name, "failed", reason ?? "invalid-patch");
    assert.equal(await page.locator(`#${name} > div`).innerHTML(), "", name);
  }
  assert.deepEqual([...new Set(requests)].sort(), ["/", "/fixture.js", "/host.js", "/worker.js"]);
  const invalidRequests = browserRequests.slice(beforeInvalid.browser);
  assert.deepEqual(invalidRequests.filter(({ url }) => url !== `${origin}/worker.js`), []);
  assert.deepEqual(canaryRequests.slice(beforeInvalid.receiver), []);
  assert.deepEqual(logs.slice(beforeInvalid.diagnostics), []);
  await state("graph", "ready");
  assert.equal(await page.locator("#graph line").getAttribute("x1"), "40");

  step = "missing engine fails closed under Worker CSP";
  await context.route(`${origin}/worker.js`, route => route.fulfill({ body: worker, contentType: "text/javascript",
    headers: { "Content-Security-Policy": csp.replace(" 'wasm-unsafe-eval'", "") } }));
  await mount("engine-off", null, isolated);
  await state("engine-off", "failed", "unavailable");
  await context.unroute(`${origin}/worker.js`);

  step = "one text update and an empty patch beside many stable rows";
  const delta = await compile(`import {useCallback,useState} from "react"; export default function A({data}) {
    const [count,set]=useState(0); const inc=useCallback(()=>set(n=>n+1),[]); const noop=useCallback(()=>{},[]);
    return <section><button onClick={inc}>Increment counter</button><button onClick={noop}>Empty turn</button>
      <output aria-label="Counter">{count}</output><ul>{Array.from({length:data}, (_, i) => <li key={i}>Row {i}</li>)}</ul></section>;
  }`);
  measurements.delta = [];
  for (const size of [1, 100]) {
    const name = `delta-${size}`;
    await mount(name, size, delta);
    await state(name, "ready");
    const surface = page.locator(`#${name}`);
    assert.equal(await surface.getByRole("listitem").count(), size);
    await surface.getByRole("button", { name: "Increment counter" }).click();
    await text(name, "Counter", "1");
    await surface.getByRole("button", { name: "Empty turn" }).click();
    await page.waitForFunction(name => mounts[name].samples.length === 3, name);
    const [boot, changed, empty] = await page.evaluate(name => mounts[name].samples, name);
    for (const [sample, expected] of [[changed, 1], [empty, 0]]) {
      assert.deepEqual([sample.changed, sample.guestInspected, sample.hostInspected], [expected, expected, expected]);
    }
    measurements.delta.push({ rows: size, boot, changed, empty });
    await page.evaluate(id => { mounts[id].handle.dispose(); document.getElementById(id).remove(); }, name);
  }

  step = "one target turn with one and sixteen unrelated instances";
  await page.evaluate(() => { for (const id of Object.keys(mounts)) { mounts[id].handle.dispose(); document.getElementById(id)?.remove(); } });
  const count = await compile(`import { useState } from 'react'; export default function Answer() {
    const [n, set] = useState(0); return <button onClick={() => set(n + 1)}>Count {n}</button>;
  }`);
  await mount("target", null, count);
  await state("target", "ready");
  const snapshot = () => page.evaluate(() => ({ ...workerAudit, turns: Object.fromEntries(Object.keys(mounts).filter(name =>
    document.getElementById(name)).map(name => [name, mounts[name].samples.length])) }));
  measurements.fanout = [];
  for (const size of [1, 16]) {
    for (let index = size === 1 ? 0 : 1; index < size; index++) {
      const id = `other-${index}`;
      await mount(id, null, count);
      await state(id, "ready");
    }
    const before = await snapshot();
    const old = size === 1 ? 0 : 1;
    await page.locator("#target").getByRole("button", { name: `Count ${old}` }).click();
    await page.locator("#target").getByRole("button", { name: `Count ${old + 1}` }).waitFor();
    const after = await snapshot();
    assert.equal(after.launches - before.launches, 0);
    assert.equal(after.terminations - before.terminations, 0);
    for (const [name, turns] of Object.entries(before.turns)) assert.equal(after.turns[name] - turns, name === "target" ? 1 : 0, name);
    measurements.fanout.push({ unrelated: size, before, after });
  }
  measurements.turns = await page.evaluate(() => Object.fromEntries(Object.entries(window.mounts).map(([name, { samples }]) => [name, samples])));
  console.log(`PASS standalone JSX in Chromium ${browser.version()}`);
} catch (error) {
  console.error(`FAIL ${step}`, error);
  measurements.statuses = await page.locator("[data-status]").evaluateAll(nodes => nodes.map(node => [node.id, node.dataset.status, node.dataset.reason])).catch(() => []);
  console.error(measurements.statuses);
  console.error(await page.locator("#fixtures").innerText().catch(() => "fixture unavailable"));
  await page.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(join(evidence, "browser.json"), JSON.stringify({ browser: browser.version(), step, requests, browserRequests, canaryRequests, logs, ...measurements }, null, 2));
  await context.tracing.stop({ path: join(evidence, "trace.zip") });
  await browser.close();
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => canary.close(resolve));
}

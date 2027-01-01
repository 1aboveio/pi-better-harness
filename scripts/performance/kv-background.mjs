import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "../../packages/pi-better-server/test/helpers.ts";

export async function startBackground(fixture, name, callback, backend = "direct") {
  const started = join(fixture.root, `${name}.started`);
  const release = join(fixture.root, `${name}.release`);
  const script = `const fs = require('node:fs'); const [start, release] = process.argv.slice(1);
fs.writeFileSync(start, 'running');
const timer = setInterval(() => { if (fs.existsSync(release)) {
  clearInterval(timer); console.log('kv-background-result');
} }, 20);`;
  const result = await fixture.call("bg_task_spawn", { name, callback, shell: false, timeout_seconds: 20,
    argv: [process.execPath, "-e", script, started, release] });
  const id = result.details?.id;
  assert.ok(id, `Background spawn failed: ${result.content[0]?.text}`);
  assert.equal(result.details.executionMode, backend, "Background admission must use the selected backend");
  fixture.beforeClose.push(() => {
    if (!existsSync(release) && existsSync(fixture.root)) writeFileSync(release, "");
  });
  await waitFor("Background child entered its barrier", () => existsSync(started), 4_000);
  return { id, async complete() {
    writeFileSync(release, "");
    await waitFor("Background task succeeded", async () => {
      const status = await fixture.call("bg_task_status", { id });
      return /\bsucceeded\b/.test(status.content[0].text) && /\bexit=0\b/.test(status.content[0].text);
    }, 5_000);
  }, async verifyResult() {
    const log = await fixture.call("bg_task_log", { id });
    assert.ok(log.content.some(item => item.text?.includes("kv-background-result")), "owner could not retrieve the task's result");
  } };
}

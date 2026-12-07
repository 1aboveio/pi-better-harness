import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

assert.equal(process.version, "v24.14.1");
const metadata = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"));
assert.equal(metadata.marker, "pi-msix-placement");

const timeout = setTimeout(() => {
  console.error("MSIX Node named-pipe exchange timed out");
  process.exit(1);
}, 10_000).unref();

const [mode, endpoint] = process.argv.slice(2);
if (mode === "--send") {
  assert.match(endpoint, /^\\\\\.\\pipe\\PiMsixPlacement-[a-f0-9-]{36}$/);
  const client = createConnection(endpoint);
  const lines = createInterface({ input: client });
  const [challenge] = await once(lines, "line");
  assert.match(challenge, /^[a-f0-9-]{36}$/);
  const closed = once(client, "close");
  client.end(JSON.stringify({ pid: process.pid, node: process.execPath, marker: metadata.marker, challenge }));
  await closed;
} else {
  assert.equal(mode, undefined);
  const pipe = `\\\\.\\pipe\\PiMsixPlacement-${randomUUID()}`;
  const challenge = randomUUID();
  const server = createServer();
  try {
    server.listen(pipe);
    await once(server, "listening");
    const receive = once(server, "connection").then(async ([socket]) => {
      socket.write(`${challenge}\n`);
      const chunks = [];
      for await (const chunk of socket) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    });
    const child = spawn(process.execPath, ["--no-global-search-paths", fileURLToPath(import.meta.url), "--send", pipe], {
      stdio: "inherit", timeout: 10_000, windowsHide: true,
    });
    const exited = once(child, "exit").then(([code, signal]) => assert.equal(code, 0, `Node child failed (${signal ?? code})`));
    const [message] = await Promise.all([receive, exited]);
    assert.deepEqual(message, { pid: child.pid, node: process.execPath, marker: metadata.marker, challenge });
    assert.notEqual(child.pid, process.pid);
    console.log(JSON.stringify({
      event: "node-pipe", node: process.execPath, version: process.version,
      cwd: process.cwd(), pid: process.pid, pipe, child: message,
    }));
  } finally {
    server.close();
  }
}
clearTimeout(timeout);

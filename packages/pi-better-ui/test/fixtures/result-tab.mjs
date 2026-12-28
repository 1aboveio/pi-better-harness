import assert from "node:assert/strict";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

const { WebSocket } = createRequire(process.argv[2])("ws");
const input = createInterface({ input: process.stdin });
const sockets = [];
try {
  for await (const line of input) {
    const url = new URL(line);
    const [id, token] = url.hash.slice(1).split(".");
    const route = `${url.origin}/result/${id}/instances`;
    const open = await fetch(route, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    assert.equal(open.status, 201);
    const { instance } = await open.json();
    const tab = `${route}/${instance.instanceId}`;
    const socket = new WebSocket(tab.replace(/^http:/, "ws:") + "/events", ["pi-result-v1", `tab.${instance.token}`], { origin: url.origin });
    sockets.push(socket);
    const [ready] = await once(socket, "message");
    const { viewVersion, selectionVersion, connectionVersion } = JSON.parse(ready);
    const result = await fetch(`${tab}/selection`, {
      method: "POST", headers: { Authorization: `Bearer ${instance.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ viewVersion, selectionVersion, connectionVersion, rows: [1] }),
    });
    assert.equal(result.status, 200);
    console.log("COMMITTED");
  }
} catch (error) {
  console.error(`Tab protocol fixture failed: ${error.code ?? error.name}`);
  process.exitCode = 1;
} finally {
  for (const socket of sockets) socket.terminate();
  input.close();
}

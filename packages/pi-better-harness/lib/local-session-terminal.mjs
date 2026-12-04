import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { localSessionDirectory, viewerFile } from "./local-session-discovery.mjs";

import { mirrorTui } from "./local-tui.mjs";

function conversation(ctx) {
  let remaining = 60000;
  const messages = [];
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    const m = entry.message;
    if (!m || !["user", "assistant"].includes(m.role)) continue;
    const text = typeof m.content === "string" ? m.content : m.content?.filter(p => p.type === "text").map(p => p.text).join("\n");
    if (!text) continue;
    messages.push({ role: m.role, text: text.slice(-remaining) });
    remaining -= text.length;
    if (remaining <= 0 || messages.length >= 80) break;
  }
  return messages.reverse();
}

export function registerLocalSessions(pi, agentDir) {
  let current;
  pi.on("session_start", (_event, ctx) => {
    current?.close(); current = undefined;
    if (!ctx.hasUI || (ctx.mode && ctx.mode !== "tui")) return;
    const dir = localSessionDirectory(agentDir);
    const id = randomUUID(), sockets = new Map();
    let closed = false, running = !ctx.isIdle(), updatedAt = Date.now(), mirror;
    function releaseMirror() {
      if ([...sockets.values()].some(peer => peer.observed)) return;
      mirror?.close(); mirror = undefined;
    }
    const row = () => ({ id, sessionId: ctx.sessionManager.getSessionId?.(), name: ctx.sessionManager.getSessionName?.() || ctx.sessionManager.getSessionId(), cwd: ctx.cwd, running, updatedAt });
    const push = (ws, value) => ws.send(JSON.stringify(value));
    function sync(file) {
      if (closed || !viewerFile.test(file)) return;
      const path = join(dir, file);
      if (!existsSync(path)) { sockets.get(file)?.stop(); return; }
      if (sockets.has(file)) return;
      let info;
      try {
        process.kill(Number(viewerFile.exec(file)[1]), 0);
        info = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        if (error.code === "ESRCH") rmSync(path, { force: true });
        return;
      }
      if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535 || !/^[a-f0-9]{64}$/.test(info.key) || !/^[a-f0-9]{64}$/.test(info.proof)) return;
      const peer = { observed: false, verified: false };
      let ws, retry;
      peer.stop = () => { sockets.delete(file); releaseMirror(); clearTimeout(retry); ws?.terminate(); };
      sockets.set(file, peer);
      import("ws").then(({ WebSocket }) => {
        if (sockets.get(file) !== peer) return;
        ws = new WebSocket(`ws://127.0.0.1:${info.port}/local-terminal`, { handshakeTimeout: 2500, maxPayload: 256 * 1024 });
        ws.on("open", () => push(ws, { key: info.key }));
        peer.send = value => { if (peer.verified && ws.readyState === WebSocket.OPEN) push(ws, value); };
        ws.on("error", () => ws.terminate());
        ws.on("close", () => {
          peer.verified = false; peer.observed = false;
          releaseMirror();
          if (sockets.get(file) !== peer) return;
          retry = setTimeout(() => { sockets.delete(file); sync(file); }, 1000);
          retry.unref();
        });
        ws.on("message", bytes => {
          if (sockets.get(file) !== peer || closed) return;
          try {
            const msg = JSON.parse(bytes);
            if (!peer.verified) {
              if (msg.type !== "verified" || msg.proof !== info.proof) return ws.terminate();
              peer.verified = true;
              peer.send({ type: "row", row: row() });
            } else if (msg.type === "observe") {
              peer.observed = msg.active === true;
              if (peer.observed && ctx.ui?.setWidget) {
                mirror ??= mirrorTui(ctx.ui,screen => {
                  for (const observer of sockets.values()) if (observer.observed) observer.send({type:"tui",row:row(),screen});
                });
                const screen = mirror.frame();
                if (screen) peer.send({type:"tui",row:row(),screen});
              } else if (peer.observed) peer.send({ type: "frame", row: row(), messages: conversation(ctx) });
              else releaseMirror();
            } else if (msg.type === "input" && peer.observed && typeof msg.data === "string" && msg.data.length <= 65536) {
              mirror?.input(msg.data);
            } else if (msg.type === "send" && typeof msg.text === "string" && msg.text.trim() && msg.text.length <= 32000) {
              let error;
              try { pi.sendUserMessage(msg.text, { deliverAs: "steer" }); }
              catch (e) { error = e.message; }
              peer.send({ type: "result", id: msg.id, error });
            }
          } catch { ws.terminate(); }
        });
      }).catch(() => peer.stop());
    }
    const watcher = watch(dir, { persistent: false }, (_, file) => {
      if (file) sync(file);
      else for (const name of new Set([...sockets.keys(), ...readdirSync(dir)])) sync(name);
    });
    for (const file of readdirSync(dir)) sync(file);
    current = {
      update(busy) {
        if (busy !== undefined) running = busy;
        updatedAt = Date.now();
        let messages;
        for (const peer of sockets.values()) {
          if (!peer.verified) continue;
          if (busy !== undefined) peer.send({ type: "row", row: row() });
          if (peer.observed && !mirror) peer.send({ type: "frame", row: row(), messages: messages ??= conversation(ctx) });
        }
      },
      close() { closed = true; watcher.close(); for (const peer of sockets.values()) peer.stop(); }
    };
  });
  pi.on("agent_start", () => current?.update(true));
  pi.on("agent_end", () => current?.update(false));
  pi.on("turn_end", () => current?.update());
  pi.on("session_tree", () => current?.update());
  pi.on("session_shutdown", () => { current?.close(); current = undefined; });
}

import { randomBytes, randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { localSessionDirectory } from "./local-session-discovery.mjs";

const secret = () => randomBytes(32).toString("hex");
const send = (socket, value) => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
};

export function attachLocalConsole(server, agentDir, browserToken) {
  const dir = localSessionDirectory(agentDir);
  const marker = join(dir, `viewer-${process.pid}-${randomUUID()}.json`);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const viewers = new Map(), peers = new Map(), terminalSockets = new Set(), routes = new Map();
  let credentials;
  function audience(scope, frame, view) {
    for (const [viewer, subscription] of viewers) {
      if (subscription.focus === scope && (!view || subscription.view === view)) send(viewer, frame);
    }
  }
  function observe(id, refresh) {
    const peer = peers.get(id);
    if (!peer) return;
    const views = new Set();
    for (const { focus, view } of viewers.values()) if (focus === id) views.add(view);
    send(peer.socket, { type: "observe", active: views.has("terminal"), conversation: views.has("conversation"), refresh });
  }
  function synchronize() {
    if (viewers.size && !credentials) {
      const access = { key: secret(), proof: secret(), port: server.address().port };
      const staging = marker + ".tmp";
      writeFileSync(staging, JSON.stringify(access), { mode: 0o600 });
      renameSync(staging, marker);
      credentials = access;
    } else if (!viewers.size && credentials) {
      credentials = undefined;
      rmSync(marker, { force: true });
      for (const socket of terminalSockets) socket.terminate();
    }
  }
  function listenViewer(socket, first) {
    if (first.token !== browserToken) return socket.close(1008);
    const focus = typeof first.focus === "string" ? first.focus : "";
    const subscription = { focus, view: first.view === "conversation" ? "conversation" : "terminal" };
    viewers.set(socket, subscription);
    socket.on("close", () => {
      viewers.delete(socket);
      for (const [id, route] of routes) if (route.viewer === socket) routes.delete(id);
      observe(focus);
      if (!viewers.size) synchronize();
    });
    synchronize();
    if (focus === "list") for (const { row } of peers.values()) send(socket, { type: "row", row });
    observe(focus, subscription.view);
    return msg => {
      if (msg.type === "view" && (msg.view === "terminal" || msg.view === "conversation")) {
        if (msg.view !== subscription.view) {
          subscription.view = msg.view;
          observe(focus, subscription.view);
        }
        return;
      }
      if (msg.type === "input" && typeof msg.data === "string" && msg.data.length <= 65536) {
        const peer = peers.get(focus);
        if (peer && credentials && subscription.view === "terminal") send(peer.socket,{type:"input",data:msg.data});
        return;
      }
      if (msg.type === "send" && typeof msg.text === "string" && msg.text.trim() && msg.text.length <= 32000) {
        const peer = peers.get(focus);
        if (!credentials || !peer) return send(socket, { type: "result", error: "Local session disconnected." });
        if ([...routes.values()].some(r => r.viewer === socket)) return;
        const id = randomUUID();
        routes.set(id, { viewer: socket, peer: peer.socket });
        send(peer.socket, { type: "send", id, text: msg.text });
      }
    };
  }
  function listenPeer(socket, first) {
    const access = credentials;
    if (!access || first.key !== access.key) return socket.close(1008);
    terminalSockets.add(socket);
    send(socket, { type: "verified", proof: access.proof });
    // Each terminal process owns a distinct connection, even when two terminals resume the same file.
    let id;
    socket.on("close", () => {
      terminalSockets.delete(socket);
      if (peers.get(id)?.socket !== socket) return;
      peers.delete(id);
      audience("list", { type: "remove", id });
      audience(id, { type: "remove", id });
      for (const [key, route] of routes) if (route.peer === socket) {
        send(route.viewer, { type: "result", error: "Connection closed. Check the conversation before sending again." });
        routes.delete(key);
      }
    });
    return msg => {
      if (credentials !== access) return socket.close();
      if (msg.type === "row") {
        if (!/^[a-f0-9-]{36}$/.test(msg.row?.id) || (id && id !== msg.row.id)) return socket.close(1008);
        const initial = !id;
        id = msg.row.id;
        if (peers.has(id) && peers.get(id).socket !== socket) return socket.close(1008);
        peers.set(id, { socket, row: msg.row });
        audience("list", msg);
        if (initial) observe(id);
      } else if ((msg.type === "frame" || msg.type === "tui" || msg.type === "conversation") && id) {
        audience(id, msg, msg.type === "conversation" ? "conversation" : "terminal");
      } else if (msg.type === "result" && routes.get(msg.id)?.peer === socket) {
        send(routes.get(msg.id).viewer, { type: "result", error: msg.error });
        routes.delete(msg.id);
      }
    };
  }
  server.on("upgrade", (request, stream, head) => {
    const origin = `http://127.0.0.1:${server.address()?.port}`;
    const viewer = request.url === "/local-viewer" && request.headers.origin === origin;
    const terminal = request.url === "/local-terminal" && !request.headers.origin && credentials;
    if ((!viewer && !terminal) || "http://" + request.headers.host !== origin) return stream.destroy();
    sockets.handleUpgrade(request, stream, head, socket => {
      const deadline = setTimeout(() => socket.terminate(), 3000);
      let handle;
      socket.on("error", () => socket.terminate());
      socket.on("close", () => clearTimeout(deadline));
      socket.on("message", bytes => {
        try {
          const msg = JSON.parse(bytes);
          if (handle) handle(msg);
          else { clearTimeout(deadline); handle = viewer ? listenViewer(socket, msg) : listenPeer(socket, msg); }
        } catch { socket.close(1011); }
      });
    });
  });
  return {close() {
    viewers.clear(); synchronize();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
  }};
}

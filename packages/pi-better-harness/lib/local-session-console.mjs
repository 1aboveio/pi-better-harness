import { randomBytes, randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { localSessionDirectory } from "./local-session-discovery.mjs";
import { ANSWER_BYTES, PRESENT_BYTES, UI_VERSION, fits, staleSelection, uiId } from "./local-selection.mjs";

const secret = () => randomBytes(32).toString("hex");
const send = (socket, value) => {
  if (socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(value));
  return true;
};

export function attachLocalConsole(server, agentDir, browserToken) {
  const dir = localSessionDirectory(agentDir);
  const marker = join(dir, `viewer-${process.pid}-${randomUUID()}.json`);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const viewers = new Map(), peers = new Map(), terminalSockets = new Set(), routes = new Map();
  const selectionViewers = new Map();
  let credentials;
  function availability(peer, viewer) {
    send(viewer, { type: "ui.available", available: peer?.available ?? null });
  }
  function detachClaim(claim, release) {
    claim.peer.claim = claim.subscription.claim = undefined;
    if (release) send(claim.peer.socket, { type: "ui.release", route: claim.route });
  }
  function subscribeSelection(socket, subscription, enabled) {
    if (!subscription.compatible) return;
    const { focus } = subscription;
    let set = selectionViewers.get(focus);
    if (enabled) {
      if (!set) selectionViewers.set(focus, set = new Set());
      set.add(socket);
      availability(peers.get(focus), socket);
    } else {
      if (subscription.claim) detachClaim(subscription.claim, true);
      set?.delete(socket);
      if (!set?.size) selectionViewers.delete(focus);
    }
  }
  function selectionRequest(socket, subscription, msg, bytes) {
    if (!subscription.compatible || subscription.view !== "conversation") return;
    const peer = peers.get(subscription.focus), claim = subscription.claim;
    if (msg.type === "ui.release") {
      if (claim && msg.view === claim.view && msg.epoch === claim.epoch) detachClaim(claim, true);
    } else if (msg.type === "ui.open") {
      const reject = error => send(socket, { type: "ui.error", view: msg.view, error });
      if (!uiId(msg.view)) return;
      if (claim || peer?.claim || peer?.available?.status === "claimed") return reject("Selection is open in another window.");
      if (peer?.available?.view !== msg.view) return reject(staleSelection);
      const next = { peer, viewer: socket, subscription, route: randomUUID(), view: msg.view };
      peer.claim = subscription.claim = next;
      if (!send(peer.socket, { type: "ui.open", view: msg.view, route: next.route })) {
        detachClaim(next, false);
        reject(staleSelection);
      }
    } else if (msg.type === "ui.answer" && uiId(msg.view) && uiId(msg.epoch)) {
      const reject = error => send(socket, { type: "ui.error", view: msg.view, epoch: msg.epoch, error });
      if (!claim || claim.view !== msg.view || claim.epoch !== msg.epoch) return reject(staleSelection);
      if (claim.answering) return;
      const { type, ...answer } = msg;
      const command = { type, route: claim.route, answer };
      if (bytes > ANSWER_BYTES || !fits(command, ANSWER_BYTES)) return reject("Selection is too large. Choose fewer fields.");
      claim.answering = true;
      if (!send(peer.socket, command)) {
        detachClaim(claim, false);
        reject("Selection unconfirmed. Check the conversation before trying again.");
      }
    }
  }
  function selectionResult(peer, msg, bytes) {
    if (msg.type === "ui.available") {
      const value = msg.available;
      peer.available = value?.version === UI_VERSION && uiId(value.view) && ["available", "claimed"].includes(value.status)
        ? { version: UI_VERSION, view: value.view, status: value.status } : null;
      const claim = peer.claim;
      if (claim && (claim.view !== peer.available?.view || (claim.epoch && peer.available?.status !== "claimed"))) detachClaim(claim, false);
      for (const viewer of selectionViewers.get(peer.row.id) ?? []) availability(peer, viewer);
      return;
    }
    const claim = peer.claim;
    if (!claim || msg.route !== claim.route) {
      // The viewer may have left while the terminal was preparing the projection.
      if (msg.type === "ui.present" && uiId(msg.route)) send(peer.socket, { type: "ui.release", route: msg.route });
      return;
    }
    const { viewer, view } = claim;
    if (msg.type === "ui.present" && !claim.epoch) {
      const { present } = msg;
      const frame = { type: "ui.present", present };
      if (bytes <= PRESENT_BYTES && present?.version === UI_VERSION && present.view === view && uiId(present.epoch)
          && fits(frame, PRESENT_BYTES) && send(viewer, frame)) {
        claim.epoch = present.epoch;
      } else {
        detachClaim(claim, true);
        send(viewer, { type: "ui.error", view, error: "Could not open the selection. Continue in the terminal." });
      }
    } else if (msg.type === "ui.closed" && claim.answering && ["continue", "cancel"].includes(msg.action)) {
      detachClaim(claim, false);
      send(viewer, { type: "ui.closed", view, epoch: claim.epoch, action: msg.action });
    } else if (msg.type === "ui.error") {
      const epoch = claim.epoch;
      if (!epoch) detachClaim(claim, false);
      else claim.answering = false;
      send(viewer, { type: "ui.error", view, epoch, error: String(msg.error ?? staleSelection).slice(0, 240) });
    }
  }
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
    send(peer.socket, { type: "observe", active: views.has("terminal"), conversation: views.has("conversation"), refresh,
      ui: selectionViewers.has(id) ? UI_VERSION : undefined });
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
    const subscription = { focus, view: first.view === "conversation" ? "conversation" : "terminal",
      compatible: uiId(focus) && first.ui === UI_VERSION };
    viewers.set(socket, subscription);
    socket.on("close", () => {
      viewers.delete(socket);
      subscribeSelection(socket, subscription, false);
      for (const [id, route] of routes) if (route.viewer === socket) routes.delete(id);
      observe(focus);
      if (!viewers.size) synchronize();
    });
    synchronize();
    if (subscription.view === "conversation") subscribeSelection(socket, subscription, true);
    if (focus === "list") for (const { row } of peers.values()) send(socket, { type: "row", row });
    observe(focus, subscription.view);
    return (msg, bytes) => {
      if (msg.type === "view" && (msg.view === "terminal" || msg.view === "conversation")) {
        if (msg.view !== subscription.view) {
          subscription.view = msg.view;
          subscribeSelection(socket, subscription, msg.view === "conversation");
          observe(focus, subscription.view);
        }
        return;
      }
      if (["ui.open", "ui.answer", "ui.release"].includes(msg.type)) return selectionRequest(socket, subscription, msg, bytes);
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
      const peer = peers.get(id);
      if (peer.claim) detachClaim(peer.claim, false);
      peers.delete(id);
      audience("list", { type: "remove", id });
      audience(id, { type: "remove", id });
      for (const [key, route] of routes) if (route.peer === socket) {
        send(route.viewer, { type: "result", error: "Connection closed. Check the conversation before sending again." });
        routes.delete(key);
      }
    });
    return (msg, bytes) => {
      if (credentials !== access) return socket.close();
      if (msg.type === "row") {
        if (!/^[a-f0-9-]{36}$/.test(msg.row?.id) || (id && id !== msg.row.id)) return socket.close(1008);
        const initial = !id;
        id = msg.row.id;
        if (peers.has(id) && peers.get(id).socket !== socket) return socket.close(1008);
        if (initial) peers.set(id, { socket, row: msg.row });
        else peers.get(id).row = msg.row;
        audience("list", msg);
        if (initial) observe(id);
      } else if ((msg.type === "frame" || msg.type === "tui" || msg.type === "conversation") && id) {
        audience(id, msg, msg.type === "conversation" ? "conversation" : "terminal");
      } else if (msg.type === "result" && routes.get(msg.id)?.peer === socket) {
        send(routes.get(msg.id).viewer, { type: "result", error: msg.error });
        routes.delete(msg.id);
      } else if (id && ["ui.available", "ui.present", "ui.closed", "ui.error"].includes(msg.type)) {
        selectionResult(peers.get(id), msg, bytes);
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
          if (handle) handle(msg, bytes.length);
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

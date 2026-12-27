import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { ResultTable } from "./view.ts";

const LOOPBACK = "127.0.0.1";
export const RESULT_TTL_MS = 15 * 60 * 1000;
const MAX_RESULTS = 16;
const MAX_TABS = 32;
const MAX_SELECTION_BYTES = 16 * 1024;
const TAB_LEASE_MS = 15_000;
const EVENT_PROTOCOL = "pi-result-v1";
const TAB_RELEASED = 4000;
const TAB_UNAVAILABLE = 4001;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'";
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": CSP,
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const assetFiles = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/result.js": ["result.js", "text/javascript; charset=utf-8"],
  "/result.css": ["result.css", "text/css; charset=utf-8"],
} as const;
const RESULT_ROUTE = /^\/result\/([a-f0-9-]{36})\/instances(?:\/([a-f0-9-]{36})(?:\/(events|selection))?)?$/;

export type ResultTarget = Readonly<{
  resultId: string;
  instanceId: string;
  viewVersion: number;
  selectionVersion: number;
  connectionVersion: number;
}>;

export type ResultSelection = Readonly<{
  target: ResultTarget;
  label: string;
  rows: readonly number[] | null;
}>;

type Tab = {
  credential: Buffer;
  label: string;
  viewVersion: number;
  selectionVersion: number;
  connectionVersion: number;
  rows: readonly number[] | null;
  socket?: WebSocket;
  lease?: { expires: number; timer: NodeJS.Timeout };
};

type Publication = {
  reference: string;
  label: string;
  body: string;
  table: ResultTable;
  credential: Buffer;
  available: () => boolean;
  expires: number;
  timer: NodeJS.Timeout;
  tabs: Map<string, Tab>;
  nextTab: number;
};

type Listener = { stop: AbortController; ready: Promise<string>; server?: ReturnType<typeof createServer> };
type Options = {
  leaseMs?: number;
  onTab?: (label: string, open: boolean) => void;
  onDisconnect?: (label: string) => void;
  onSelection?: (selection: ResultSelection) => void;
};

function matches(authorization: string | undefined, expected: Buffer) {
  if (authorization?.length !== expected.length) return false;
  const actual = Buffer.from(authorization);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function reply(response: ServerResponse, status: number, body?: string | Buffer, type?: string, csp = CSP) {
  response.writeHead(status, type ? { ...HEADERS, "Content-Security-Policy": csp, "Content-Type": type } : HEADERS);
  response.end(body);
}

function rowsValid(rows: unknown, rowCount: number): rows is number[] | null {
  if (rows === null) return true;
  if (!Array.isArray(rows) || rows.length > rowCount) return false;
  let previous = -1;
  for (const row of rows) {
    if (!Number.isInteger(row) || row <= previous || row >= rowCount) return false;
    previous = row;
  }
  return true;
}

export class ResultServer {
  #publications = new Map<string, Publication>();
  #labels = new Map<string, { resultId: string; instanceId: string }>();
  #listener?: Listener;
  #closed = false;
  #publishing = 0;
  #tabCount = 0;
  #nextResult = 0;
  #events = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024, perMessageDeflate: false,
    handleProtocols: () => EVENT_PROTOCOL });

  constructor(private readonly now = () => performance.now(), private readonly options: Options = {}) {}

  async publish(body: string, available: () => boolean): Promise<{ reference: string; label: string }> {
    if (this.#closed || !available()) throw new Error("Result is unavailable.");
    const table: ResultTable = JSON.parse(body);
    ++this.#publishing;
    try {
      const host = await (this.#listener ??= this.#start()).ready;
      if (this.#closed || !available()) throw new Error("Result is unavailable.");
      if (this.#publications.size >= MAX_RESULTS) throw new Error("The local results limit has been reached.");

      const id = randomUUID();
      const reference = `http://${host}/#${id}`;
      const label = `R${++this.#nextResult}`;
      const expires = this.now() + RESULT_TTL_MS;
      const timer = setTimeout(() => this.revoke(id), RESULT_TTL_MS).unref();
      const credential = Buffer.from(`Bearer ${randomBytes(32).toString("base64url")}`);
      this.#publications.set(id, { reference, label, body, table, credential, available, expires, timer, tabs: new Map(), nextTab: 0 });
      return { reference, label };
    } finally {
      --this.#publishing;
      this.#stopWhenIdle();
    }
  }

  terminalTarget(url: string, id: string): string | undefined {
    const result = this.#publications.get(id);
    if (result?.reference === url && this.#available(id, result)) return `${url}.${result.credential.toString("ascii", 7)}`;
  }

  currentTarget(target: ResultTarget): ResultSelection | undefined {
    const { resultId, instanceId } = target;
    const result = this.#publications.get(resultId);
    const tab = result?.tabs.get(instanceId);
    if (!result || !tab || !this.#available(resultId, result) || result.tabs.get(instanceId) !== tab ||
        tab.socket?.readyState !== WebSocket.OPEN || !this.#versionsMatch(tab, target)) return;
    return this.#selection(resultId, instanceId, tab);
  }

  targetForLabel(label: string): ResultSelection | undefined {
    const identity = this.#labels.get(label);
    if (!identity) return;
    const { resultId, instanceId } = identity;
    const result = this.#publications.get(resultId);
    const tab = result?.tabs.get(instanceId);
    if (!result || !tab || !this.#available(resultId, result) || result.tabs.get(instanceId) !== tab ||
        tab.socket?.readyState !== WebSocket.OPEN) return;
    return this.#selection(resultId, instanceId, tab);
  }

  publicSummary(target: ResultTarget) {
    const selection = this.currentTarget(target);
    if (!selection) return;
    const { title, columns, rows } = this.#publications.get(target.resultId)!.table;
    const positions = selection.rows;
    const count = positions?.length ?? rows.length;
    return {
      tab: selection.label, title, selectedRows: count, totalRows: rows.length, columns,
      sample: Array.from({ length: Math.min(3, count) }, (_, i) => rows[positions?.[i] ?? i].map(cell => cell.slice(0, 120))),
    };
  }

  selectionAuthorized(target: ResultTarget): boolean {
    const result = this.#publications.get(target.resultId);
    const tab = result?.tabs.get(target.instanceId);
    // A later selection cannot retarget a submitted question. Closing the tab or changing the
    // connection, view or publication authority withdraws its captured context from later calls.
    return !!result && !!tab && this.#available(target.resultId, result) && result.tabs.get(target.instanceId) === tab &&
      tab.socket?.readyState === WebSocket.OPEN && tab.viewVersion === target.viewVersion && tab.connectionVersion === target.connectionVersion;
  }

  revoke(resultId: string) {
    const result = this.#publications.get(resultId);
    if (!result) return;
    this.#publications.delete(resultId);
    clearTimeout(result.timer);
    for (const instanceId of result.tabs.keys()) this.#release(result, instanceId);
    this.#stopWhenIdle();
  }

  close() {
    this.#closed = true;
    for (const id of this.#publications.keys()) this.revoke(id);
    this.#stopListener();
  }

  #available(id: string, result: Publication): boolean {
    try {
      if (this.now() < result.expires && result.available()) return this.#publications.get(id) === result;
    } catch { /* Authority is unavailable. */ }
    this.revoke(id);
    return false;
  }

  #release(result: Publication, instanceId: string) {
    const tab = result.tabs.get(instanceId);
    if (!tab) return;
    result.tabs.delete(instanceId);
    this.#labels.delete(tab.label);
    --this.#tabCount;
    clearTimeout(tab.lease?.timer);
    const socket = tab.socket;
    if (socket) {
      const timer = setTimeout(() => socket.terminate(), 1000).unref();
      socket.once("close", () => clearTimeout(timer));
      socket.close(TAB_UNAVAILABLE);
    }
    this.#tabChanged(tab.label, false);
  }

  #tabChanged(label: string, open: boolean) {
    try { this.options.onTab?.(label, open); } catch { /* A UI observer cannot interrupt lifecycle cleanup. */ }
  }

  #lease(result: Publication, instanceId: string, tab: Tab) {
    const duration = this.options.leaseMs ?? TAB_LEASE_MS;
    tab.lease = { expires: this.now() + duration, timer: setTimeout(() => this.#release(result, instanceId), duration).unref() };
  }

  #tabAvailable(result: Publication, instanceId: string, tab: Tab) {
    if (tab.lease && this.now() >= tab.lease.expires) this.#release(result, instanceId);
    return result.tabs.get(instanceId) === tab;
  }

  #stopWhenIdle() {
    if (this.#publications.size === 0 && this.#publishing === 0) this.#stopListener();
  }

  #stopListener() {
    const listener = this.#listener;
    this.#listener = undefined;
    listener?.stop.abort();
  }

  #start(): Listener {
    const stop = new AbortController();
    const listener: Listener = { stop, ready: this.#listen(stop.signal, server => { listener.server = server; }) };
    return listener;
  }

  async #listen(signal: AbortSignal, started: (server: ReturnType<typeof createServer>) => void): Promise<string> {
    const assets = new Map(await Promise.all(Object.entries(assetFiles).map(async ([route, [file, type]]) => {
      const body = await readFile(new URL(`./result-page/${file}`, import.meta.url));
      return [route, { type, body }] as const;
    })));
    signal.throwIfAborted();
    let host: string;
    const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 5000 }, (request, response) => {
      void this.#serve(request, response, host, assets).catch(() => {
        if (response.headersSent) response.destroy();
        else reply(response, 400);
      });
    });
    server.on("upgrade", (request, socket, head) => {
      const route = RESULT_ROUTE.exec(request.url ?? "");
      const protocols = request.headers["sec-websocket-protocol"]?.split(",").map(value => value.trim());
      if (request.socket.remoteAddress !== LOOPBACK || request.headers.host !== host || request.headers.origin !== `http://${host}` ||
          route?.[3] !== "events" || protocols?.length !== 2 || protocols[0] !== EVENT_PROTOCOL || !protocols[1].startsWith("tab.")) {
        return socket.destroy();
      }
      const [, resultId, instanceId] = route;
      const result = this.#publications.get(resultId);
      const tab = result?.tabs.get(instanceId);
      if (!result || !tab || !matches(`Bearer ${protocols[1].slice(4)}`, tab.credential) ||
          !this.#available(resultId, result) || !this.#tabAvailable(result, instanceId, tab) || tab.socket) {
        return socket.destroy();
      }
      request.socket.setKeepAlive(true, 30_000);
      this.#events.handleUpgrade(request, socket, head, ws => this.#subscribe(ws, resultId, instanceId, result, tab));
    });
    started(server);
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new Error("Result listener was closed."));
      signal.addEventListener("abort", abort, { once: true });
      server.on("error", error => {
        signal.removeEventListener("abort", abort);
        reject(error);
        if (this.#listener?.server === server) {
          for (const id of this.#publications.keys()) this.revoke(id);
          this.#stopListener();
        }
      });
      server.listen({ host: LOOPBACK, port: 0, signal }, () => {
        signal.removeEventListener("abort", abort);
        const address = server.address() as AddressInfo | null;
        if (!address || signal.aborted) return abort();
        host = `${LOOPBACK}:${address.port}`;
        server.unref();
        resolve();
      });
    });
    return host!;
  }

  async #serve(request: IncomingMessage, response: ServerResponse, host: string, assets: Map<string, { type: string; body: Buffer }>) {
    const { origin, "sec-fetch-site": site, authorization } = request.headers;
    if (request.socket.remoteAddress !== LOOPBACK || request.headers.host !== host ||
        (origin !== undefined && origin !== `http://${host}`) ||
        (site !== undefined && site !== "same-origin" && site !== "none")) return reply(response, 403);

    const route = request.url ?? "";
    const asset = assets.get(route);
    if (asset) {
      if (request.method !== "GET") return reply(response, 405);
      const csp = route === "/" ? CSP.replace("connect-src 'self'", `connect-src 'self' ws://${host}`) : CSP;
      return reply(response, 200, asset.body, asset.type, csp);
    }
    const match = RESULT_ROUTE.exec(route);
    if (!match) return reply(response, 404);
    const [, resultId, instanceId, action] = match;
    if (action === "events") return reply(response, 404);
    const method = action === "selection" || !instanceId ? "POST" : "DELETE";
    if (request.method !== method) return reply(response, 405);
    const result = this.#publications.get(resultId);
    const tab = result?.tabs.get(instanceId);
    const credential = instanceId ? tab?.credential : result?.credential;
    if (!result || !credential || !matches(authorization, credential) || !this.#available(resultId, result)) return reply(response, 404);

    if (!instanceId) {
      if (this.#tabCount >= MAX_TABS) return reply(response, 429);
      return this.#open(response, resultId, result);
    }
    if (!tab || !this.#tabAvailable(result, instanceId, tab)) return reply(response, 404);
    if (action === "selection") return this.#select(request, response, resultId, instanceId, result, tab);
    this.#release(result, instanceId);
    reply(response, 204);
  }

  #open(response: ServerResponse, resultId: string, result: Publication) {
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tab: Tab = {
      credential: Buffer.from(`Bearer ${token}`), label: `${result.label}.${++result.nextTab}`,
      viewVersion: 1, selectionVersion: 0, connectionVersion: 0, rows: null,
    };
    result.tabs.set(id, tab);
    this.#labels.set(tab.label, { resultId, instanceId: id });
    ++this.#tabCount;
    this.#lease(result, id, tab);
    const instance = JSON.stringify({ ...this.#selection(resultId, id, tab).target, label: tab.label, token });
    const expiresIn = Math.max(0, Math.floor(result.expires - this.now()));
    reply(response, 201, `{"instance":${instance},"expiresIn":${expiresIn},"table":${result.body}}`, "application/json; charset=utf-8");
    this.#tabChanged(tab.label, true);
  }

  #subscribe(socket: WebSocket, resultId: string, instanceId: string, result: Publication, tab: Tab) {
    clearTimeout(tab.lease?.timer);
    tab.lease = undefined;
    tab.socket = socket;
    ++tab.connectionVersion;
    socket.on("error", () => socket.terminate());
    socket.on("message", () => this.#release(result, instanceId));
    socket.once("close", code => {
      if (result.tabs.get(instanceId) !== tab || tab.socket !== socket) return;
      tab.socket = undefined;
      if (code === TAB_RELEASED) this.#release(result, instanceId);
      else {
        this.#lease(result, instanceId, tab);
        try { this.options.onDisconnect?.(tab.label); } catch { /* A UI observer cannot interrupt lifecycle cleanup. */ }
      }
    });
    this.#send(tab, "ready", this.#selection(resultId, instanceId, tab));
  }

  async #select(request: IncomingMessage, response: ServerResponse, resultId: string, instanceId: string, result: Publication, tab: Tab) {
    const length = Number(request.headers["content-length"]);
    if (request.headers["content-type"] !== "application/json" || !(length > 0 && length <= MAX_SELECTION_BYTES)) {
      return reply(response, 400);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const change = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!change || Object.keys(change).length !== 4 || !rowsValid(change.rows, result.table.rows.length)) return reply(response, 400);
    if (response.destroyed || !this.#available(resultId, result) || result.tabs.get(instanceId) !== tab) return reply(response, 404);
    if (tab.socket?.readyState !== WebSocket.OPEN || !this.#versionsMatch(tab, change)) return reply(response, 409);
    const { rows } = change;
    const same = rows === null ? tab.rows === null : tab.rows !== null && tab.rows.length === rows.length && tab.rows.every((row, i) => row === rows[i]);
    if (same) return reply(response, 204);
    tab.rows = rows === null ? null : Object.freeze(rows);
    ++tab.selectionVersion;
    const selection = this.#selection(resultId, instanceId, tab);
    this.#send(tab, "selection", selection);
    try { this.options.onSelection?.(selection); } catch { /* A trusted observer cannot interrupt delivery. */ }
    reply(response, 200, JSON.stringify(selection.target), "application/json; charset=utf-8");
  }

  #versionsMatch(tab: Tab, target: Pick<ResultTarget, "viewVersion" | "selectionVersion" | "connectionVersion">) {
    return target.viewVersion === tab.viewVersion && target.selectionVersion === tab.selectionVersion &&
      target.connectionVersion === tab.connectionVersion;
  }

  #selection(resultId: string, instanceId: string, tab: Tab): ResultSelection {
    const { label, rows, viewVersion, selectionVersion, connectionVersion } = tab;
    return Object.freeze({ label, rows, target: Object.freeze({ resultId, instanceId, viewVersion, selectionVersion, connectionVersion }) });
  }

  #send(tab: Tab, kind: "ready" | "selection", selection: ResultSelection) {
    const socket = tab.socket;
    // Keep at most one pending frame. A slow client can reconnect for its current version.
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 0) socket.terminate();
    else socket.send(JSON.stringify({ kind, ...selection.target }));
  }
}

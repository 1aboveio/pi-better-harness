import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { ACTION_TIMEOUT_MS, MAX_UPDATE_ACTION_BYTES, explanation, parseResultAction, returnText, updatePrompt, type RequestAddress, type ResultActionFrame, type ResultQuestion, type ResultRequest } from "./result-action.ts";
import type { DataBinding, DataReturn } from "./result-data.ts";
import { limits } from "./jsx/limits.ts";
import { publicationBytes, replacementBytes, RESULT_DATA_ROWS, RESULT_MEMORY_LIMIT, RESULT_PAYLOAD_LIMIT,
  RESULT_SESSION_BYTES, RESULT_STAGING_BYTES, RESULT_WORKER_BYTES, tabBytes } from "./result-memory.ts";
import { retainRows, type CompiledResult, type Replacement, type ReplacementFrame } from "./result-replacement.ts";
import type { ResultTable } from "./view.ts";

const LOOPBACK = "127.0.0.1";
export const RESULT_TTL_MS = 15 * 60 * 1000;
const MAX_RESULTS = 16;
const MAX_TABS = 32;
// One further Worker can stage a replacement without displacing the current view.
const MAX_WORKER_TABS = 17;
const MAX_SELECTION_BYTES = 16 * 1024;
const MAX_ACTION_BYTES = 1024;
const TAB_LEASE_MS = 15_000;
const EVENT_PROTOCOL = "pi-result-v1";
const TAB_RELEASED = 4000;
const TAB_UNAVAILABLE = 4001;
const MEMORY_NOTICE = "The local result session memory budget has been reached. Close a result tab or wait for a result link to expire, then try again.";
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'";
const WORKER_CSP = "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'";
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
  "/actions.js": ["actions.js", "text/javascript; charset=utf-8"],
  "/data.js": ["data.js", "text/javascript; charset=utf-8"],
  "/result.css": ["result.css", "text/css; charset=utf-8"],
} as const;
const RESULT_ROUTE = /^\/result\/([a-f0-9-]{36})\/instances(?:\/([a-f0-9-]{36})(?:\/(events|selection|action|replacement))?)?$/;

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
  item?: string;
}>;

export type ResultJsx = CompiledResult | { failure: "invalid" | "limit" | "unavailable" };

type Tab = {
  credential: Buffer;
  label: string;
  viewVersion: number;
  selectionVersion: number;
  connectionVersion: number;
  rows: readonly number[] | null;
  lastRequest: number;
  viewBytes: number;
  revision?: { table: ResultTable; jsx: CompiledResult; id: string };
  socket?: WebSocket;
  lease?: { expires: number; timer: NodeJS.Timeout };
};

type Publication = {
  reference: string;
  label: string;
  body: string;
  jsx?: ResultJsx;
  table: ResultTable;
  question?: ResultQuestion;
  binding?: DataBinding;
  controlled: boolean;
  credential: Buffer;
  available: () => boolean;
  expires: number;
  timer: NodeJS.Timeout;
  tabs: Map<string, Tab>;
  nextTab: number;
  retainedBytes: number;
  tabBytes: number;
};

type Listener = { stop: AbortController; ready: Promise<string>; server?: ReturnType<typeof createServer> };
type ActiveRequest = { request: ResultRequest; timer: NodeJS.Timeout; deadline: number; suppressed: boolean };
type ActiveData = { target: ResultTarget; stop: AbortController };
type UpdateCapacity = "capacity" | "memory";
type Candidate = { target: ResultTarget; tab: Tab; id: string; table: ResultTable; jsx: CompiledResult;
  addsWorker: boolean; bytes: number; rows: readonly number[] | null; timer: NodeJS.Timeout; finish: (success: boolean) => void };
type ResultFrame = ResultActionFrame | ReplacementFrame | (RequestAddress & { kind: "data" } & DataReturn) | (ResultTarget & (
  { kind: "ready"; rows: ResultSelection["rows"]; updateId?: string; question?: { id: string; text: string } } | { kind: "selection" }
));
type Options = {
  leaseMs?: number;
  actionTimeoutMs?: number;
  allocateResultNumber?: () => number;
  onTab?: (label: string, open: boolean) => void;
  onDisconnect?: (label: string) => void;
  onReconnect?: (selection: ResultSelection) => void;
  onSelection?: (selection: ResultSelection) => void;
  onReplace?: (selection: ResultSelection) => void;
  onUpdateFailure?: (capacity?: UpdateCapacity) => void;
  canExplain?: () => boolean;
  canReadData?: () => boolean;
  onExplain?: (request: ResultRequest) => boolean;
  approveData?: (label: string, scope: string, signal: AbortSignal) => Promise<boolean>;
  onData?: (label: string, kind: "iris-sample" | "linked-issues", count: number) => void;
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

export class ResultCapacityError extends Error {}

export class ResultServer {
  #publications = new Map<string, Publication>();
  #runtimeAssets = new Map<string, Promise<Buffer | undefined>>();
  #labels = new Map<string, { resultId: string; instanceId: string }>();
  #listener?: Listener;
  #closed = false;
  #publishing = new Set<() => boolean>();
  #tabCount = 0;
  #workerTabs = 0;
  #memoryBytes = RESULT_SESSION_BYTES;
  #nextResult = 0;
  #active?: ActiveRequest;
  #data?: ActiveData;
  #candidate?: Candidate;
  #events = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024, perMessageDeflate: false,
    handleProtocols: () => EVENT_PROTOCOL });

  constructor(private readonly now = () => performance.now(), private readonly options: Options = {}) {}

  async publish(body: string, available: () => boolean, current = available, question?: ResultQuestion,
      controlled?: { binding?: DataBinding }, jsx?: ResultJsx, binding = controlled?.binding): Promise<{ reference: string; label: string }> {
    const canPublish = () => !this.#closed && current();
    if (!canPublish()) throw new Error("Result is unavailable.");
    this.#publishing.add(canPublish);
    try {
      const host = await (this.#listener ??= this.#start()).ready;
      if (!canPublish()) throw new Error("Result is unavailable.");
      if (this.#publications.size >= MAX_RESULTS) throw new ResultCapacityError(
        "The local results limit has been reached. Wait for a result link to expire, then try again.");
      const bodyBytes = Buffer.byteLength(body);
      const codeBytes = jsx && "code" in jsx ? Buffer.byteLength(jsx.code) : 0;
      const descriptorBytes = binding ? Buffer.byteLength(JSON.stringify(binding.descriptor)) : 0;
      if (bodyBytes > RESULT_PAYLOAD_LIMIT || codeBytes > limits.codeBytes || descriptorBytes > 8 * 1024) {
        throw new ResultCapacityError("The local result payload is too large. Narrow the result and try again.");
      }
      const payloadBytes = bodyBytes + codeBytes + descriptorBytes + Buffer.byteLength(question?.text ?? "");
      const retainedBytes = publicationBytes(payloadBytes);
      if (!this.#canReserve(retainedBytes)) throw new ResultCapacityError(MEMORY_NOTICE);
      const table = JSON.parse(body) as ResultTable;
      const tabReservation = tabBytes(table, payloadBytes, !!binding);

      const id = randomUUID();
      const reference = `http://${host}/#${id}`;
      const label = `R${this.options.allocateResultNumber?.() ?? ++this.#nextResult}`;
      const expires = this.now() + RESULT_TTL_MS;
      const timer = setTimeout(() => this.revoke(id), RESULT_TTL_MS).unref();
      const credential = Buffer.from(`Bearer ${randomBytes(32).toString("base64url")}`);
      this.#memoryBytes += retainedBytes;
      this.#publications.set(id, { reference, label, body, jsx, table, question, binding, controlled: !!controlled,
        retainedBytes, tabBytes: tabReservation,
        credential, available, expires, timer, tabs: new Map(), nextTab: 0 });
      return { reference, label };
    } finally {
      this.#publishing.delete(canPublish);
      this.#stopWhenIdle();
    }
  }

  terminalTarget(url: string, id: string): string | undefined {
    const result = this.#publications.get(id);
    if (result?.reference === url && this.#available(id, result)) return `${result.reference}.${result.credential.toString("ascii", 7)}`;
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
    const result = this.#publications.get(target.resultId)!;
    const { title, columns, rows } = result.tabs.get(target.instanceId)!.revision?.table ?? result.table;
    const positions = selection.rows;
    const count = positions?.length ?? rows.length;
    return {
      tab: selection.label, title, selectedRows: count, totalRows: rows.length, columns,
      sample: Array.from({ length: Math.min(3, count) }, (_, i) => rows[positions?.[i] ?? i].map(cell => cell.slice(0, 120))),
    };
  }

  prepareReplacement(target: ResultTarget, replacement: Replacement): Promise<boolean | UpdateCapacity> {
    return new Promise(resolve => {
      if (this.#candidate || !this.currentTarget(target)) return resolve(false);
      const result = this.#publications.get(target.resultId)!;
      const tab = result.tabs.get(target.instanceId)!;
      if (result.controlled || result.question?.pending() || this.#data?.target.instanceId === target.instanceId) return resolve(false);
      const addsWorker = !this.#usesWorker(result, tab);
      if (addsWorker && this.#workerTabs >= MAX_WORKER_TABS) return resolve("capacity");
      const previous = tab.revision?.table ?? result.table;
      const table = replacement.table ?? { ...previous, title: replacement.title };
      const { jsx } = replacement;
      const tableSize = Buffer.byteLength(JSON.stringify(table));
      const codeSize = Buffer.byteLength(jsx.code);
      if (tableSize > RESULT_PAYLOAD_LIMIT || codeSize > limits.codeBytes) return resolve(false);
      const bytes = replacementBytes(table, tableSize + codeSize);
      if (!this.#canReserve(bytes + RESULT_STAGING_BYTES)) return resolve("memory");
      const { rows, cleared } = retainRows(previous, table, tab.rows, !!jsx.actions?.includes("select"));
      const id = randomUUID();
      const timer = setTimeout(() => this.#abortCandidate(tab), 10_000).unref();
      this.#memoryBytes += bytes + RESULT_STAGING_BYTES;
      this.#candidate = { target, tab, id, table, jsx, addsWorker, bytes, rows, timer, finish: resolve };
      if (!this.#send(tab, { kind: "prepare-ui", ...target, updateId: id, table, jsx, rows, cleared })) this.#abortCandidate(tab);
    });
  }

  #abortCandidate(tab: Tab) {
    const candidate = this.#candidate;
    if (!candidate || candidate.tab !== tab) return;
    this.#candidate = undefined;
    clearTimeout(candidate.timer);
    this.#memoryBytes -= candidate.bytes + RESULT_STAGING_BYTES;
    candidate.finish(false);
    this.#send(tab, { kind: "abort-ui", ...candidate.target, updateId: candidate.id });
  }

  #jsx(result: Publication, tab: Tab) { return tab.revision?.jsx ?? result.jsx; }

  #canReserve(bytes: number) { return this.#memoryBytes + bytes <= RESULT_MEMORY_LIMIT; }

  #usesWorker(result: Publication, tab: Tab) {
    const jsx = this.#jsx(result, tab);
    return !!jsx && "code" in jsx;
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
    this.#memoryBytes -= result.retainedBytes;
    clearTimeout(result.timer);
    for (const instanceId of result.tabs.keys()) this.#release(result, instanceId);
    this.#stopWhenIdle();
  }

  close() {
    this.#closed = true;
    if (this.#active) clearTimeout(this.#active.timer);
    this.#active = undefined;
    this.#data?.stop.abort();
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
    this.#cancelData(instanceId);
    this.#abortCandidate(tab);
    --this.#tabCount;
    this.#memoryBytes -= result.tabBytes + tab.viewBytes;
    if (this.#usesWorker(result, tab)) --this.#workerTabs;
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
    if (this.#publications.size === 0 && this.#publishing.size === 0) this.#stopListener();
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
    // A newer admitted call can keep a shared startup live after the first call expires.
    if (!Array.from(this.#publishing).some(current => current())) throw new Error("Result is unavailable.");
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
      const csp = route === "/" ? CSP.replace("connect-src 'self'", `connect-src 'self' ws://${host}`)
        .replace("worker-src 'none'", "worker-src 'self'") : CSP;
      return reply(response, 200, asset.body, asset.type, csp);
    }
    if (route === "/runtime/host.js" || route === "/runtime/worker.js") {
      if (request.method !== "GET") return reply(response, 405);
      let runtime = this.#runtimeAssets.get(route);
      if (!runtime) {
        runtime = readFile(new URL(`..${route}`, import.meta.url)).catch(() => undefined);
        this.#runtimeAssets.set(route, runtime);
      }
      const body = await runtime;
      if (!body) return reply(response, 404);
      return reply(response, 200, body, "text/javascript; charset=utf-8", route === "/runtime/worker.js" ? WORKER_CSP : CSP);
    }
    const match = RESULT_ROUTE.exec(route);
    if (!match) return reply(response, 404);
    const [, resultId, instanceId, action] = match;
    if (action === "events") return reply(response, 404);
    const method = action || !instanceId ? "POST" : "DELETE";
    if (request.method !== method) return reply(response, 405);
    const result = this.#publications.get(resultId);
    const tab = result?.tabs.get(instanceId);
    const credential = instanceId ? tab?.credential : result?.credential;
    if (!result || !credential || !matches(authorization, credential) || !this.#available(resultId, result)) return reply(response, 404);

    if (!instanceId) {
      const generated = !!result.jsx && "code" in result.jsx;
      const viewBytes = generated ? RESULT_WORKER_BYTES : 0;
      const limit = this.#tabCount >= MAX_TABS ? "tabs" :
        generated && this.#workerTabs + Number(this.#candidate?.addsWorker === true) >= MAX_WORKER_TABS ? "workers" :
        !this.#canReserve(result.tabBytes + viewBytes) ? "memory" : undefined;
      if (limit) return reply(response, 429, JSON.stringify({ limit }), "application/json; charset=utf-8");
      return this.#open(response, resultId, result, viewBytes);
    }
    if (!tab || !this.#tabAvailable(result, instanceId, tab)) return reply(response, 404);
    const jsx = this.#jsx(result, tab);
    const registered = jsx && "code" in jsx ? jsx.actions : undefined;
    if (action === "selection") return jsx === undefined || registered?.includes("select")
      ? this.#select(request, response, resultId, instanceId, result, tab) : reply(response, 404);
    if (action === "action") return jsx === undefined || (jsx && "code" in jsx && !!result.binding) ||
        registered?.some(name => name === "answer" || name === "explain" || name === "update")
      ? this.#action(request, response, resultId, instanceId, result, tab) : reply(response, 404);
    if (action === "replacement") return this.#ackReplacement(request, response, resultId, instanceId, tab);
    this.#release(result, instanceId);
    reply(response, 204);
  }

  #open(response: ServerResponse, resultId: string, result: Publication, viewBytes: number) {
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const tab: Tab = {
      credential: Buffer.from(`Bearer ${token}`), label: `${result.label}.${++result.nextTab}`,
      viewVersion: 1, selectionVersion: 0, connectionVersion: 0, rows: null, lastRequest: 0, viewBytes,
    };
    result.tabs.set(id, tab);
    this.#labels.set(tab.label, { resultId, instanceId: id });
    ++this.#tabCount;
    this.#memoryBytes += result.tabBytes + viewBytes;
    if (this.#usesWorker(result, tab)) ++this.#workerTabs;
    this.#lease(result, id, tab);
    const instance = JSON.stringify({ ...this.#selection(resultId, id, tab).target, label: tab.label, token });
    const expiresIn = Math.max(0, Math.floor(result.expires - this.now()));
    const binding = result.binding ? `,"binding":${JSON.stringify({ action: result.binding.descriptor.action,
      scope: result.binding.descriptor.scope, ...(!result.controlled && result.binding.descriptor.action === "refresh" &&
        result.binding.descriptor.publicView === "linked-issues" ? { publicView: "linked-issues" } : {}) })}` : "";
    const controlled = result.controlled ? ',"controlled":true' : "";
    const jsx = result.jsx === undefined ? "" : `,"jsx":${JSON.stringify(result.jsx)}`;
    reply(response, 201, `{"instance":${instance},"expiresIn":${expiresIn},"table":${result.body}${controlled}${binding}${jsx}}`, "application/json; charset=utf-8");
    this.#tabChanged(tab.label, true);
  }

  #subscribe(socket: WebSocket, resultId: string, instanceId: string, result: Publication, tab: Tab) {
    clearTimeout(tab.lease?.timer);
    tab.lease = undefined;
    tab.socket = socket;
    ++tab.connectionVersion;
    tab.lastRequest = 0;
    socket.on("error", () => socket.terminate());
    socket.on("message", () => this.#release(result, instanceId));
    socket.once("close", code => {
      if (result.tabs.get(instanceId) !== tab || tab.socket !== socket) return;
      tab.socket = undefined;
      this.#cancelData(instanceId);
      this.#abortCandidate(tab);
      if (code === TAB_RELEASED) this.#release(result, instanceId);
      else {
        this.#lease(result, instanceId, tab);
        try { this.options.onDisconnect?.(tab.label); } catch { /* A UI observer cannot interrupt lifecycle cleanup. */ }
      }
    });
    const question = tab.revision ? undefined : result.question;
    const selection = this.#selection(resultId, instanceId, tab);
    this.#send(tab, { kind: "ready", ...selection.target, rows: tab.rows,
      ...(tab.revision ? { updateId: tab.revision.id } : {}),
      ...(question?.pending() ? { question: { id: question.id, text: question.text } } : {}) });
    if (tab.connectionVersion > 1) {
      try { this.options.onReconnect?.(selection); } catch { /* A UI observer cannot interrupt connection setup. */ }
    }
  }

  async #select(request: IncomingMessage, response: ServerResponse, resultId: string, instanceId: string, result: Publication, tab: Tab) {
    const length = Number(request.headers["content-length"]);
    if (request.headers["content-type"] !== "application/json" || !(length > 0 && length <= MAX_SELECTION_BYTES)) {
      return reply(response, 400);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const change = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!change || Object.keys(change).length !== 4) return reply(response, 400);
    if (response.destroyed || !this.#available(resultId, result) || result.tabs.get(instanceId) !== tab) return reply(response, 404);
    if (tab.socket?.readyState !== WebSocket.OPEN || !this.#versionsMatch(tab, change)) return reply(response, 409);
    if (!rowsValid(change.rows, (tab.revision?.table ?? result.table).rows.length)) return reply(response, 400);
    const { rows } = change;
    const same = rows === null ? tab.rows === null : tab.rows !== null && tab.rows.length === rows.length && tab.rows.every((row, i) => row === rows[i]);
    if (same) return reply(response, 204);
    tab.rows = rows === null ? null : Object.freeze(rows);
    ++tab.selectionVersion;
    this.#cancelData(instanceId);
    const selection = this.#selection(resultId, instanceId, tab);
    this.#send(tab, { kind: "selection", ...selection.target });
    try { this.options.onSelection?.(selection); } catch { /* A trusted observer cannot interrupt delivery. */ }
    this.#abortCandidate(tab);
    reply(response, 200, JSON.stringify(selection.target), "application/json; charset=utf-8");
  }

  async #ackReplacement(input: IncomingMessage, response: ServerResponse, resultId: string, instanceId: string, tab: Tab) {
    const length = Number(input.headers["content-length"]);
    if (input.headers["content-type"] !== "application/json" || !(length > 0 && length <= 256)) return reply(response, 400);
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(chunk);
    const ack = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!ack || typeof ack.ready !== "boolean" || Object.keys(ack).length !== 2) return reply(response, 400);
    const candidate = this.#candidate;
    if (response.destroyed || !candidate || candidate.tab !== tab || candidate.id !== ack.updateId ||
        candidate.target.resultId !== resultId || candidate.target.instanceId !== instanceId || !this.currentTarget(candidate.target)) {
      return reply(response, 409);
    }
    if (!ack.ready) {
      this.#abortCandidate(tab);
      return reply(response, 204);
    }
    this.#candidate = undefined;
    clearTimeout(candidate.timer);
    this.#memoryBytes -= tab.viewBytes + RESULT_STAGING_BYTES;
    tab.viewBytes = candidate.bytes;
    if (candidate.addsWorker) ++this.#workerTabs;
    tab.revision = { id: candidate.id, jsx: candidate.jsx, table: candidate.table };
    tab.rows = candidate.rows;
    ++tab.viewVersion;
    ++tab.selectionVersion;
    const selection = this.#selection(resultId, instanceId, tab);
    this.#send(tab, { kind: "commit-ui", ...selection.target, updateId: candidate.id });
    try { this.options.onReplace?.(selection); } catch { /* A trusted observer cannot interrupt delivery. */ }
    candidate.finish(true);
    reply(response, 204);
  }

  async #action(input: IncomingMessage, response: ServerResponse, resultId: string, instanceId: string, result: Publication, tab: Tab) {
    const length = Number(input.headers["content-length"]);
    const view = this.#jsx(result, tab);
    const limit = view && "code" in view && view.actions?.includes("update") ? MAX_UPDATE_ACTION_BYTES : MAX_ACTION_BYTES;
    if (input.headers["content-type"] !== "application/json" || !(length > 0 && length <= limit)) return reply(response, 400);
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(chunk);
    const action = parseResultAction(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!action || action.resultId !== resultId || action.instanceId !== instanceId ||
        (action.action !== "update" && length > MAX_ACTION_BYTES)) return reply(response, 400);
    if (response.destroyed || !this.#available(resultId, result) || result.tabs.get(instanceId) !== tab) return reply(response, 404);
    if (tab.socket?.readyState !== WebSocket.OPEN || !this.#versionsMatch(tab, action)) return reply(response, 409);

    const jsx = this.#jsx(result, tab);
    if (action.action === "sample" || action.action === "refresh") {
      if (jsx && (!("code" in jsx) || !result.binding)) return reply(response, 404);
    } else if (action.action !== "cancel" && jsx !== undefined &&
        (!("code" in jsx) || !jsx.actions?.some(name => name === action.action))) {
      return reply(response, 404);
    }
    if (action.action === "update" && jsx === undefined) return reply(response, 404);
    const active = this.#active;
    if (action.action === "cancel") {
      const address = active?.request.address;
      if (!active || !address || address.resultId !== resultId || address.instanceId !== instanceId ||
          address.requestId !== action.requestId || !this.#versionsMatch(tab, address)) return reply(response, 409);
      active.suppressed = true;
      clearTimeout(active.timer);
      return reply(response, 204);
    }
    if (action.requestId <= tab.lastRequest) return reply(response, 409);
    tab.lastRequest = action.requestId;
    if (active || this.#data || this.#candidate?.tab === tab) return reply(response, 423);
    if (action.action === "answer") {
      const question = tab.revision ? undefined : result.question;
      if (!question || question.id !== action.questionId || !question.pending()) return reply(response, 410);
      if (action.row >= result.table.rows.length || (tab.rows !== null && !tab.rows.includes(action.row))) return reply(response, 400);
      return reply(response, question.answer(action.row) ? 204 : 410);
    }

    if (action.action === "sample" || action.action === "refresh") {
      const { binding } = result;
      if (binding?.descriptor.action !== action.action || !this.options.approveData) return reply(response, 403);
      if (this.options.canReadData?.() === false) return reply(response, 423);
      const { target } = this.#selection(resultId, instanceId, tab);
      const address = Object.freeze({ ...target, component: action.component, requestId: action.requestId });
      reply(response, 202);
      void this.#readData(tab, target, address, binding);
      return;
    }

    // Controlled publications do not route work to the model.
    if (result.controlled) return reply(response, 403);

    if (!this.options.onExplain || this.options.canExplain?.() === false) return reply(response, 423);
    const { target } = this.#selection(resultId, instanceId, tab);
    const updating = action.action === "update";
    const prompt = updating ? updatePrompt(action.instruction, this.publicSummary(target)) : explanation(tab.revision?.table ?? result.table, tab.rows);
    if (!prompt) return reply(response, 422);
    const address = Object.freeze({ ...target, component: action.component, requestId: action.requestId });
    const current = () => this.#active === work && !work.suppressed && !!this.currentTarget(target);
    const deliver = (result: Parameters<ResultRequest["finish"]>[0]) => {
      if (!current()) return;
      if (updating && result.kind === "ui") {
        void this.prepareReplacement(target, result.replacement).then(outcome => {
          if (outcome === true) return;
          if (outcome) this.#send(tab, { kind: "action", ...address, status: outcome });
          this.options.onUpdateFailure?.(outcome || undefined);
        });
        return;
      }
      const text = result.kind === "text" ? returnText(result.text) : undefined;
      this.#send(tab, text ? { kind: "action", ...address, status: "text", text } :
        { kind: "action", ...address, status: result.kind === "timeout" ? "timeout" : "failed" });
    };
    const request: ResultRequest = Object.freeze({ address, prompt, ...(updating ? { mode: "update" as const } : {}), current, finish: value => {
      if (this.#active !== work) return;
      if (updating && (value.kind !== "ui" || !current())) this.options.onUpdateFailure?.();
      deliver(this.now() >= work.deadline ? { kind: "timeout" } : value);
      clearTimeout(work.timer);
      this.#active = undefined;
    } });
    const duration = this.options.actionTimeoutMs ?? ACTION_TIMEOUT_MS;
    const work: ActiveRequest = { request, deadline: this.now() + duration, suppressed: false, timer: setTimeout(() => {
      deliver({ kind: "timeout" });
      work.suppressed = true;
    }, duration).unref() };
    this.#active = work;
    try {
      if (this.options.onExplain(request)) return reply(response, 202);
    } catch { /* A failed dispatch does not leave the session reserved. */ }
    clearTimeout(work.timer);
    if (this.#active === work) this.#active = undefined;
    reply(response, 423);
  }

  #cancelData(instanceId: string) {
    if (this.#data?.target.instanceId === instanceId) this.#data.stop.abort();
  }

  async #readData(tab: Tab, target: ResultTarget, address: RequestAddress, binding: DataBinding) {
    const stop = new AbortController();
    const work = this.#data = { target, stop };
    const duration = this.options.actionTimeoutMs ?? ACTION_TIMEOUT_MS;
    const deadline = this.now() + duration;
    let finished = false;
    let approved = false;
    const live = () => this.#data === work && !finished && !stop.signal.aborted && !!this.currentTarget(target);
    const current = () => this.now() < deadline && live();
    const finish = (value: DataReturn) => {
      if (!live()) return;
      finished = true;
      if (this.now() >= deadline || (!approved && "data" in value)) value = { failure: "unavailable" };
      const data = "data" in value ? value.data : undefined;
      const tooManyRows = data && (data.type === "linked-issues"
        ? Math.max(data.issues.length, data.statuses.length, data.blocks.length) > RESULT_DATA_ROWS
        : data.rows.length > 3);
      const frame = tooManyRows ? undefined : JSON.stringify({ kind: "data", ...address, ...value });
      if (!frame || Buffer.byteLength(frame) > RESULT_PAYLOAD_LIMIT) {
        this.#send(tab, { kind: "data", ...address, failure: "incomplete" });
        return;
      }
      if (this.#sendEncoded(tab, frame) && data) {
        try { this.options.onData?.(tab.label, data.type, data.type === "iris-sample" ? data.rows.length : data.issues.length); }
        catch { /* A terminal observer cannot interrupt data delivery. */ }
      }
    };
    const timer = setTimeout(() => {
      finish({ failure: "unavailable" });
      stop.abort();
    }, duration).unref();
    try {
      const approve = async () => {
        approved = current() && !!await this.options.approveData?.(tab.label, binding.descriptor.scope, stop.signal) && current();
        return approved;
      };
      await binding.read({ target, label: tab.label, signal: stop.signal, current, approve, finish });
    } catch { /* Adapter errors may contain private details. */ }
    finally {
      finish({ failure: "unavailable" });
      stop.abort();
      clearTimeout(timer);
      if (this.#data === work) this.#data = undefined;
    }
  }

  #versionsMatch(tab: Tab, target: Pick<ResultTarget, "viewVersion" | "selectionVersion" | "connectionVersion">) {
    return target.viewVersion === tab.viewVersion && target.selectionVersion === tab.selectionVersion &&
      target.connectionVersion === tab.connectionVersion;
  }

  #selection(resultId: string, instanceId: string, tab: Tab): ResultSelection {
    const { label, rows, viewVersion, selectionVersion, connectionVersion } = tab;
    const result = rows?.length === 1 ? this.#publications.get(resultId) : undefined;
    const jsx = result && !result.controlled ? this.#jsx(result, tab) : undefined;
    const item = result && rows && jsx && "code" in jsx && jsx.actions?.includes("select")
      ? (tab.revision?.table ?? result.table).rows[rows[0]]?.[0]?.slice(0, 48) : undefined;
    return Object.freeze({ label, rows, ...(item ? { item } : {}),
      target: Object.freeze({ resultId, instanceId, viewVersion, selectionVersion, connectionVersion }) });
  }

  #send(tab: Tab, frame: ResultFrame) {
    return this.#sendEncoded(tab, JSON.stringify(frame));
  }

  #sendEncoded(tab: Tab, frame: string) {
    const socket = tab.socket;
    // Keep at most one pending frame. A slow client can reconnect for its current version.
    if (socket?.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > 0) {
      socket.terminate();
      return false;
    }
    socket.send(frame);
    return true;
  }
}

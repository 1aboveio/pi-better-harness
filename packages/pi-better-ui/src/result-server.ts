import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const LOOPBACK = "127.0.0.1";
export const RESULT_TTL_MS = 15 * 60 * 1000;
const MAX_RESULTS = 16;
const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'",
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

type Publication = {
  body: string;
  reference: string;
  token: Buffer;
  available: () => boolean;
  expires: number;
  timer: NodeJS.Timeout;
};
type Reply = { status: number; type?: string; body?: Buffer | string; expiresIn?: number };

export class ResultServer {
  #publications = new Map<string, Publication>();
  #stop = new AbortController();
  #listener?: Promise<string>;
  #server?: ReturnType<typeof createServer>;

  constructor(private readonly now = () => performance.now()) {}

  async publish(body: string, available: () => boolean, current = available): Promise<string> {
    if (this.#stop.signal.aborted || !current()) throw new Error("Result is unavailable.");
    this.#listener ??= this.#listen(current).catch(error => {
      this.#listener = undefined;
      throw error;
    });
    const host = await this.#listener;
    if (this.#stop.signal.aborted || !current()) throw new Error("Result is unavailable.");
    if (this.#publications.size >= MAX_RESULTS) throw new Error("The local results limit has been reached.");

    const id = randomUUID();
    const reference = `http://${host}/#${id}`;
    const token = randomBytes(32).toString("base64url");
    const expires = this.now() + RESULT_TTL_MS;
    const timer = setTimeout(() => this.#publications.delete(id), RESULT_TTL_MS).unref();
    this.#publications.set(id, { body, reference, token: Buffer.from(`Bearer ${token}`), available, expires, timer });
    return reference;
  }

  terminalTarget(url: string, id: string): string | undefined {
    const result = this.#publications.get(id);
    if (!result || url !== result.reference || this.now() >= result.expires) return;
    return `${result.reference}.${result.token.toString("ascii", 7)}`;
  }

  close() {
    this.#stop.abort();
    this.#server?.closeAllConnections();
    for (const result of this.#publications.values()) clearTimeout(result.timer);
    this.#publications.clear();
  }

  async #listen(current: () => boolean): Promise<string> {
    const assets = new Map(await Promise.all(Object.entries(assetFiles).map(async ([route, [file, type]]) => {
      const body = await readFile(new URL(`./result-page/${file}`, import.meta.url));
      return [route, { type, body }] as const;
    })));
    const signal = this.#stop.signal;
    signal.throwIfAborted();
    if (!current()) throw new Error("Result is unavailable.");
    let host: string;
    const server = this.#server = createServer({ maxHeaderSize: 8192 }, (request, response: ServerResponse) => {
      const { status, type, body, expiresIn } = this.#serve(request, host, assets);
      response.writeHead(status, {
        ...HEADERS,
        ...(type ? { "Content-Type": type } : {}),
        ...(expiresIn === undefined ? {} : { "X-Result-Expires-In": expiresIn }),
      });
      response.end(body);
    });
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new Error("Result listener was closed."));
      signal.addEventListener("abort", abort, { once: true });
      // Keep runtime listener errors private and fail closed.
      server.on("error", error => { reject(error); this.close(); });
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

  #serve(request: IncomingMessage, host: string, assets: Map<string, { type: string; body: Buffer }>): Reply {
    const { origin, "sec-fetch-site": site, authorization } = request.headers;
    if (request.socket.remoteAddress !== LOOPBACK || request.headers.host !== host) return { status: 403 };
    if ((origin !== undefined && origin !== `http://${host}`) ||
        (site !== undefined && site !== "same-origin" && site !== "none")) return { status: 403 };
    if (request.method !== "GET") return { status: 405 };

    const route = request.url ?? "";
    const asset = assets.get(route);
    if (asset) return { status: 200, ...asset };

    const id = /^\/result\/([a-f0-9-]{36})$/.exec(route)?.[1];
    if (!id) return { status: 404 };
    const result = this.#publications.get(id);
    if (!result || !authorization || authorization.length !== result.token.length) return { status: 404 };
    const credential = Buffer.from(authorization);
    if (credential.length !== result.token.length || !timingSafeEqual(credential, result.token)) return { status: 404 };
    const remaining = Math.ceil(result.expires - this.now());
    let available = false;
    try { available = remaining > 0 && result.available(); } catch { /* Deny on authority failure. */ }
    if (!available || this.#publications.get(id) !== result) {
      clearTimeout(result.timer);
      this.#publications.delete(id);
      return { status: 404 };
    }
    return { status: 200, type: "application/json; charset=utf-8", body: result.body, expiresIn: remaining };
  }
}

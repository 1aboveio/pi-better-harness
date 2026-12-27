import { createDom } from "./dom.ts";
import { fits, limits } from "./limits.ts";
import { validEvent, type ViewEvent } from "./protocol.ts";
import type { Failure, RuntimeHandle, RuntimeOptions, RuntimeStatus } from "./runtime-api.d.ts";

const reasons = new Set<Failure>(["unavailable", "invalid-message", "invalid-patch", "interrupted", "allocation", "terminated", "limit", "render"]);
const canCoalesce = (event: ViewEvent) => event.name === "pointermove" || event.name === "input";

/** Mount to a dedicated, trusted container. No transport, credentials or Pi bridge. */
export function mountJsx(container: HTMLElement, options: RuntimeOptions): RuntimeHandle {
  let { code, data = "null" } = options;
  const { onStatus, onTurn } = options;
  const queue: ViewEvent[] = [];
  const surface = createDom(container, enqueue, id => queue.some(event => event.id === id && (event.name === "input" || event.name === "change")));
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: { seq: number; sent: number; event?: ViewEvent } | undefined;
  let nextData: string | undefined;
  let seq = 0;
  let reset = false;
  let state: RuntimeStatus["state"] = "starting";

  function status(value: RuntimeStatus) {
    state = value.state;
    onStatus(value);
  }

  function stop() {
    clearTimeout(timer);
    const active = worker;
    worker = undefined;
    if (active) active.terminate();
    flight = undefined;
    nextData = undefined;
    queue.length = 0;
    surface.clear();
  }

  function fail(reason: Failure) {
    stop();
    if (state === "disposed") return;
    reset = true;
    status({ state: "failed", reason, reset: true });
  }

  function send(body: { code: string; data: string } | { event: string } | { data: string }, event?: ViewEvent) {
    const active = worker;
    if (!active) return;
    const sequence = seq++;
    const pending = flight = { seq: sequence, sent: performance.now(), event };
    const failTurn = (reason: Failure) => { if (worker === active && flight === pending) fail(reason); };
    timer = setTimeout(() => failTurn("terminated"), sequence === 0 ? limits.startupWatchdogMs : limits.watchdogMs);
    try { active.postMessage({ ...body, seq: sequence }); }
    catch { failTurn(sequence === 0 ? "unavailable" : "terminated"); }
  }

  function drain() {
    if (flight || state !== "ready") return;
    if (nextData !== undefined) {
      const raw = nextData;
      nextData = undefined;
      send({ data: raw });
      return;
    }
    while (queue.length) {
      const event = queue.shift()!;
      if (!surface.accepts(event)) continue;
      const raw = JSON.stringify(event);
      if (!fits(raw, limits.eventBytes)) return fail("limit");
      send({ event: raw }, event);
      return;
    }
  }

  function enqueue(event: ViewEvent): boolean {
    if (state !== "ready" || !validEvent(event) || !surface.accepts(event)) return false;
    const last = queue.at(-1);
    if (last && canCoalesce(event) && last.id === event.id && last.name === event.name &&
        (event.name !== "pointermove" || (last.value as { pointerId: number }).pointerId === (event.value as { pointerId: number }).pointerId)) {
      queue[queue.length - 1] = event;
    } else if (queue.length >= limits.queue) {
      // A discrete event (including cancel) must never disappear behind a motion burst.
      if (event.name === "pointermove") return false;
      fail("limit");
      return false;
    } else queue.push(event);
    drain();
    return true;
  }

  function start() {
    seq = 0;
    status({ state: "starting", reset });
    if (state !== "starting") return;
    if (!fits(code, limits.codeBytes) || !fits(data, limits.dataBytes)) return fail("limit");
    let active: Worker;
    try { active = new Worker(new URL("./worker.js", import.meta.url), { type: "module", name: "pi-better-ui" }); }
    catch { return fail("unavailable"); }
    worker = active;
    const workerError = () => { if (worker === active) fail(state === "starting" ? "unavailable" : "terminated"); };
    active.onerror = workerError;
    active.onmessageerror = workerError;
    active.onmessage = ({ data: message }) => {
      if (worker !== active) return;
      if (!flight || message?.seq !== flight.seq) return fail("invalid-message");
      clearTimeout(timer);
      const completed = flight;
      flight = undefined;
      if (reasons.has(message.reason)) return fail(message.reason);
      if (!fits(message.raw, limits.frameBytes) || typeof message.elapsedMs !== "number" || !Number.isFinite(message.elapsedMs) || message.elapsedMs < 0 ||
          !Number.isSafeInteger(message.heapBytes) || message.heapBytes < 0 || message.heapBytes > limits.heapBytes) return fail("invalid-message");
      let patch: ReturnType<typeof surface.apply>;
      try { patch = surface.apply(message.raw, completed.event?.id); }
      catch (error) { return fail(error instanceof Error && error.message === "limit" ? "limit" : "invalid-patch"); }
      if (completed.seq === 0) status({ state: "ready", reset });
      if (worker !== active) return;
      onTurn?.({ seq: completed.seq, workerMs: message.elapsedMs, roundTripMs: performance.now() - completed.sent, heapBytes: message.heapBytes, queued: queue.length, ...patch });
      if (worker === active) drain();
    };
    send({ code, data });
  }

  start();
  return {
    setData(raw) {
      if (state !== "ready" || !fits(raw, limits.dataBytes)) return false;
      data = nextData = raw;
      drain();
      return true;
    },
    restart() { if (state === "failed") start(); },
    dispose() {
      if (state === "disposed") return;
      state = "disposed";
      code = data = "";
      stop();
      onStatus({ state: "disposed" });
    },
  };
}

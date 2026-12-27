import { EvalFlags, QuickJS, type JSValueHandle } from "quickjs-wasi";
import { fits, limits } from "./limits.ts";
import type { Failure } from "./runtime-api.d.ts";

declare const WASM_BASE64: string;
declare const GUEST_RUNTIME: string;
declare const REACT_MODULE: string;
declare const JSX_MODULE: string;

let vm: QuickJS | undefined;
let api: JSValueHandle | undefined;
let expected = 0;
let busy = false;
let deadline = 0;
let interrupted = false;
let rejected = false;

async function boot(code: string) {
  const bytecode = Uint8Array.from(atob(WASM_BASE64), byte => byte.charCodeAt(0));
  vm = await QuickJS.create({
    wasm: bytecode,
    memoryLimit: limits.heapBytes,
    maxStackSize: limits.stackBytes,
    wasi: () => ({ fd_write: () => 8 }),
    interruptHandler: () => interrupted ||= performance.now() >= deadline,
    onUnhandledRejection: (_promise, _reason, isHandled) => { if (!isHandled) rejected = true; },
    moduleLoader: {
      normalize(base, name) {
        if (base === "bootstrap" && (name === "guest" || name === "runtime") ||
            base === "guest" && (name === "react" || name === "react/jsx-runtime") ||
            (base === "react" || base === "react/jsx-runtime") && name === "runtime") return name;
        throw Error("Unsupported module");
      },
      load(name) {
        if (name === "guest") return code;
        if (name === "runtime") return GUEST_RUNTIME;
        if (name === "react") return REACT_MODULE;
        if (name === "react/jsx-runtime") return JSX_MODULE;
        throw Error("Unsupported module");
      },
    },
  });
}

function call(handle: JSValueHandle, argument?: string) {
  const engine = vm!;
  if (argument === undefined) return engine.callFunction(handle, engine.undefined);
  return engine.newString(argument).consume(value => engine.callFunction(handle, engine.undefined, value));
}

function fail(seq: number, reason: Failure) {
  self.postMessage({ seq, reason });
  self.close();
}

self.onmessage = async ({ data }) => {
  if (busy || data?.seq !== expected) return fail(expected, "invalid-message");
  busy = true;
  const seq = expected++;
  const started = performance.now();
  interrupted = rejected = false;
  try {
    if (seq === 0) {
      if (!fits(data.code, limits.codeBytes) || !fits(data.data, limits.dataBytes)) return fail(seq, "invalid-message");
      try { await boot(data.code); }
      catch { return fail(seq, "unavailable"); }
    } else if (Object.hasOwn(data, "data") ? !fits(data.data, limits.dataBytes) || Object.hasOwn(data, "event") :
      !fits(data.event, limits.eventBytes)) return fail(seq, "invalid-message");

    const engine = vm!;
    deadline = performance.now() + (seq === 0 ? limits.bootMs : limits.executionMs);
    if (seq === 0) {
      const module = engine.evalCode(`
        import Component from "guest";
        import { mount, dispatch, flush, capture } from "runtime";
        export const render = data => mount(Component, data);
        export { dispatch, flush, capture };
      `, "bootstrap", EvalFlags.TYPE_MODULE);
      try {
        engine.markPromiseHandled(module);
        engine.executePendingJobs();
        if (module.promiseState === 0) return fail(seq, "render");
        const result = await engine.resolvePromise(module);
        if ("error" in result) {
          const error = result.error.consume(value => value.getProp("message").consume(message => message.isString ? message.toString() : ""));
          throw Error(error);
        }
        api = result.value;
      } finally { module.dispose(); }
    }
    if (Object.hasOwn(data, "data")) api!.getProp("render").consume(handle => call(handle, data.data).dispose());
    else api!.getProp("dispatch").consume(handle => call(handle, data.event).dispose());
    // Drain VM microtasks and React commits before collecting the patch for this turn.
    let stable = false;
    for (let i = 0; i < limits.queue; i++) {
      api!.getProp("flush").consume(handle => call(handle).dispose());
      if (engine.executePendingJobs() === 0) { stable = true; break; }
    }
    if (interrupted || performance.now() >= deadline) return fail(seq, "interrupted");
    if (!stable) return fail(seq, "limit");
    if (rejected) return fail(seq, "render");
    const raw = api!.getProp("capture").consume(handle => call(handle).consume(value => value.isString ? value.toString() : null));
    if (interrupted || performance.now() >= deadline) return fail(seq, "interrupted");
    if (!fits(raw, limits.frameBytes)) return fail(seq, "limit");
    self.postMessage({ seq, raw, elapsedMs: performance.now() - started, heapBytes: engine.getMemoryUsage().memoryUsedSize });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const reason = interrupted ? "interrupted" : /out of memory/i.test(message) ? "allocation" :
      /BETTER_UI_LIMIT|stack overflow/i.test(message) ? "limit" : "render";
    fail(seq, reason);
  } finally {
    busy = false;
  }
};

import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { availableParallelism, release } from "node:os";

const key = "pi-windows-startup-timing";
const observer = `globalThis[Symbol.for(${JSON.stringify(key)})]`;
// Pin the raw LF pack members and the CRLF members packed from the Windows checkout.
const sources = {
  "runtime-generation/generation.ts": {
    lf: "a92a7ace72a031f84b4bfaf1ba408230aa36d0ff6b90f078b4ca16219972af07",
    crlf: "f5d4c3493492c65322423cf1645ce285e525c4d0684c54d78c45862bcc2038e1",
  },
  "runtime-generation/index.ts": {
    lf: "d000e5835088eb169d1ce242738a2e5a4ddc175030c8c526594a14bb90d4bbc8",
    crlf: "a796186fa2490ea01e4e7db32777c86fddb4ae12888bc31c3799be76d04d5016",
  },
  "runtime-generation/activate.ts": {
    lf: "fc49ef2ad4e6972a194d423cf06e3c9f1a83bcdf5cd46b7a6023ad720e7c0c5f",
    crlf: "36bbd99c18f813bf4cd54397f2e5c5abf143138744fa3babc9d0e2225bae3482",
  },
  "runtime/windows-directory.ts": {
    lf: "d72ac8411b06667d68dcea81dde0ad8dec6292043d20d44b73c0d0f2ed882cb0",
    crlf: "8879fa8d10b030f6a12d9929eeeb9bef3e48b1065ed4d7bf49aa2b086077e606",
  },
};
export function startupTimingRecord(event, fields) {
  try { writeSync(2, JSON.stringify({ check: key, event, pid: process.pid, ...fields }) + "\n"); }
  catch { /* Diagnostic output must not change the fixture result. */ }
}

export function startupTimingTransform({ filename = "", source }) {
  const name = filename.replaceAll("\\", "/").split("/").slice(-2).join("/");
  if (!Object.hasOwn(sources, name)) return source;
  const { lf, crlf } = sources[name];
  const sha256 = createHash("sha256").update(source).digest("hex");
  if (sha256 !== lf && sha256 !== crlf) {
    startupTimingRecord("unmeasured-source", { name, sha256 });
    return source;
  }
  startupTimingRecord("source", { name, sha256 });
  const eol = sha256 === crlf ? "\r\n" : "\n";
  const phase = (statement, name, details = "") => {
    const line = statement.replaceAll("\n", eol);
    source = source.replace(line, [
      `${observer}.begin(${JSON.stringify(name)});`,
      line,
      `${observer}.end(${JSON.stringify(name)}${details});`,
    ].join(eol));
  };
  const time = (expression, name) => {
    source = source.replaceAll(expression, `${observer}.time(${JSON.stringify(name)}, () => ${expression})`);
  };
  if (name === "runtime-generation/generation.ts") {
    phase('const { ensureWindowsCodeDirectory, checkWindowsPrivateChild, openWindowsPrivateFile } = await import("pi-better-server/src/runtime/windows-directory.ts");\n  const { createWindowsGenerationLease, openWindowsGenerationLease, reclaimWindowsGenerations } = await import("./windows-lease.ts");', "retention-imports");
    phase('const before = await readWindowsInstalledTree(npm, checkWindowsPrivateChild, openWindowsPrivateFile, undefined, readChunk, build);', "tree-before", ", { bytes: before.bytes }");
    phase('checkWindowsPrivateChild(stage, true);\n      copyBuild(npm, stage, build);', "copy");
    phase('const snapshot = await readWindowsInstalledTree(npm, checkWindowsPrivateChild, openWindowsPrivateFile, stage, readChunk, build);', "tree-snapshot", ", { bytes: snapshot.bytes }");
    phase('const after = await readWindowsInstalledTree(npm, checkWindowsPrivateChild, openWindowsPrivateFile);', "tree-after", ", { bytes: after.bytes }");
    time('openFile(path)', "verified-file-open");
    time('fstatSync(fd, { bigint: true })', "descriptor-stat");
    time('lstatSync(path, { bigint: true })', "path-stat");
    time('hash.update(buffer.subarray(0, bytesRead))', "content-hash");
    time('closeSync(fd)', "data-fd-close");
    source = source.replace('await readBytes(fd, buffer, 0, length, null)',
      `await ${observer}.read(() => readBytes(fd, buffer, 0, length, null))`);
  } else if (name === "runtime/windows-directory.ts") {
    time('os.openPipe(win32.toNamespacedPath(path), 0x20080, 7, null, 3, 0x02200000, null)', "metadata-handle-open");
    time('os.openPipe(win32.toNamespacedPath(path), 0x20081, 7, null, 3, 0x02200000, null)', "data-handle-open");
    time('os.info(handle, 9 /* FileAttributeTagInfo */, info, info.length)', "handle-attributes");
    time('os.close(handle)', "handle-close");
    time('os.handleSecurity(handle, 1, 5, owner, null, dacl, null, descriptor)', "security-descriptor");
    time('sidString(owner.readBigUInt64LE())', "sid-conversion");
    time('sidString(ace + 8n)', "sid-conversion");
    time('checkObject(handle, path, false, directory)', "object-check");
    time('checkObject(handle, path, false, false)', "object-check");
    time('os.fileDescriptor(handle)', "descriptor-adoption");
  } else if (name === "runtime-generation/index.ts") {
    phase('const generation = process.platform === "win32" ? await retainWindowsInstalledGeneration(agent, installed) : retainInstalledGeneration(agent, installed);', "retention");
    phase('const { default: activate } = await import(pathToFileURL(join(generation.root, "extensions/runtime-generation/activate.ts")).href);', "retained-activate-import");
  } else {
    phase('const [{ default: startSubagents }, { default: startBackground }] = await Promise.all([load(subagents), load(background)]);', "retained-task-imports");
    phase('await startSubagents(pi, undefined, leaseFd);', "register-subagents");
    phase('await startBackground(pi, process.platform === "win32" ? undefined : { observeDirectTask: taskRecordWriter(agent) });', "register-background");
  }
  return source;
}

export function startStartupTiming() {
  const phases = new Map();
  let tree;
  const report = (event, entry, details) => {
    // Synchronous open and object-check buckets are inclusive. Async latencies overlap.
    const now = performance.now();
    const round = value => Math.round(value * 100) / 100;
    const operations = Object.fromEntries(Object.entries(entry.operations).map(([name, { calls, ms }]) => [name, { calls, ms: Math.round(ms * 100) / 100 }]));
    const reads = entry.reads;
    const asyncReads = entry.phase.startsWith("tree-") ? {
      issued: reads.issued, completed: reads.completed, failed: reads.failed, bytes: reads.bytes,
      inFlight: reads.inFlight, peakInFlight: reads.peakInFlight,
      sumCompletedMs: round(reads.sumCompletedMs),
      busyWallMs: round(reads.busyWallMs + (reads.inFlight ? now - reads.busySince : 0)),
    } : undefined;
    startupTimingRecord(event, { phase: entry.phase, elapsedMs: Math.round(now - entry.start), operations, asyncReads, ...details });
  };
  const progress = (entry, now) => {
    if (now < entry.nextReport) return;
    entry.nextReport = now + 5000;
    report("progress", entry);
  };
  const timing = {
    begin(phase) {
      const start = performance.now();
      const entry = { phase, start, operations: {}, nextReport: start + 5000,
        reads: { issued: 0, completed: 0, failed: 0, bytes: 0, inFlight: 0, peakInFlight: 0, sumCompletedMs: 0, busyWallMs: 0, busySince: 0 } };
      phases.set(phase, entry);
      if (phase.startsWith("tree-")) tree = entry;
      startupTimingRecord("begin", { phase });
    },
    end(phase, details) {
      const entry = phases.get(phase);
      if (entry === tree) tree = undefined;
      phases.delete(phase);
      report("end", entry, details);
    },
    time(name, fn) {
      const entry = tree;
      if (!entry) return fn();
      const started = performance.now();
      try { return fn(); }
      finally {
        const now = performance.now();
        const total = entry.operations[name] ??= { calls: 0, ms: 0 };
        total.calls++;
        total.ms += now - started;
        progress(entry, now);
      }
    },
    async read(fn) {
      const entry = tree;
      if (!entry) return fn();
      const started = performance.now();
      const reads = entry.reads;
      if (reads.inFlight++ === 0) reads.busySince = started;
      reads.issued++;
      reads.peakInFlight = Math.max(reads.peakInFlight, reads.inFlight);
      try {
        const result = await fn();
        reads.bytes += result.bytesRead;
        return result;
      } catch (error) {
        reads.failed++;
        throw error;
      } finally {
        const now = performance.now();
        reads.completed++;
        reads.sumCompletedMs += now - started;
        if (--reads.inFlight === 0) reads.busyWallMs += now - reads.busySince;
        progress(entry, now);
      }
    },
  };
  globalThis[Symbol.for(key)] = timing;
  return timing;
}

export function recordStartupInput(lockPath, elapsedMs, outcome) {
  // Read the installed lock after selection so these reads cannot warm the startup walk.
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    const packages = Object.entries(lock.packages).map(([path, { version, integrity }]) => ({
      path: path.startsWith("node_modules/") ? path : "unexpected-lock-key", version, integrity,
    }));
    startupTimingRecord("selection", { elapsedMs, outcome, node: process.version, arch: process.arch,
      osRelease: release(), availableParallelism: availableParallelism(), packages });
  } catch (error) {
    startupTimingRecord("selection", { elapsedMs, outcome, inputError: error.code ?? error.name });
  }
}

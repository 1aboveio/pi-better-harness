import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { availableParallelism, release } from "node:os";

const key = "pi-windows-startup-timing";
const observer = `globalThis[Symbol.for(${JSON.stringify(key)})]`;
// Pin the raw LF pack members and the CRLF members packed from the Windows checkout.
const sources = {
  "runtime-generation/generation.ts": {
    lf: "1aebcad9e14cf97472605c55e8e38065356e9c8a575768b148234e843621e762",
    crlf: "8bdd3fabb7e00cd9b282a7841d959ea3469f0044e62916d71fa12100d67a929f",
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
    lf: "23523e579b04069ea6a84bd17c17ece36c47d634a16f0750b5bd052a73439682",
    crlf: "8a5ea0c9e1c6215a407c9a15993f44013120e67835fac0eb65ea37c0cbcc62fe",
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
    phase('const { ensureWindowsCodeDirectory, checkWindowsPrivateChild } = await import("pi-better-server/src/runtime/windows-directory.ts");\n    const { createWindowsGenerationLease, reclaimWindowsGenerations } = await import("./windows-lease.ts");', "retention-imports");
    phase('const before = installedTree(npm, checkWindowsPrivateChild);', "tree-before", ", { bytes: before.bytes }");
    phase('cpSync(installed, join(published, "node_modules"), { recursive: true, force: false, errorOnExist: true });', "copy");
    phase('const snapshot = installedTree(npm, checkWindowsPrivateChild, published);', "tree-snapshot", ", { bytes: snapshot.bytes }");
    phase('const after = installedTree(npm, checkWindowsPrivateChild);', "tree-after", ", { bytes: after.bytes }");
    time('contentHash?.update(createHash("sha256").update(readFileSync(path)).digest())', "read-and-hash");
    time('readFileSync(path)', "content-read");
  } else if (name === "runtime/windows-directory.ts") {
    time('os.openPipe(win32.toNamespacedPath(path), 0x20080, 7, null, 3, 0x02200000, null)', "handle-open");
    time('os.info(handle, 9 /* FileAttributeTagInfo */, info, info.length)', "handle-attributes");
    time('os.close(handle)', "handle-close");
    time('os.handleSecurity(handle, 1, 5, owner, null, dacl, null, descriptor)', "security-descriptor");
    time('sidString(owner.readBigUInt64LE())', "sid-conversion");
    time('sidString(ace + 8n)', "sid-conversion");
    time('checkObject(handle, path, false, directory)', "object-check");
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
    // Object checks include attribute, descriptor and SID work. Read-and-hash includes the read.
    const operations = Object.fromEntries(Object.entries(entry.operations).map(([name, { calls, ms }]) => [name, { calls, ms: Math.round(ms * 100) / 100 }]));
    startupTimingRecord(event, { phase: entry.phase, elapsedMs: Math.round(performance.now() - entry.start), operations, ...details });
  };
  const timing = {
    begin(phase) {
      const start = performance.now();
      const entry = { phase, start, operations: {}, nextReport: start + 5000 };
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
      if (!tree) return fn();
      const started = performance.now();
      try { return fn(); }
      finally {
        const now = performance.now();
        const total = tree.operations[name] ??= { calls: 0, ms: 0 };
        total.calls++;
        total.ms += now - started;
        if (now >= tree.nextReport && name === "read-and-hash") {
          tree.nextReport = now + 5000;
          report("progress", tree);
        }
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

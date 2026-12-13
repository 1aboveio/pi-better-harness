import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";

// Expose each state of the worker's real release without changing ownership.
if (process.argv.includes("activation-worker")) {
  const ownerDir = join(process.env.PI_SERVER_DIR, "activation-owner");
  const gateDir = process.env.PI_FAKE_GATE_DIR;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  function hold(name) {
    fs.writeFileSync(join(gateDir, `${name}.started`), "1");
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(join(gateDir, `${name}.release`))) {
      if (Date.now() >= deadline) throw new Error(`Timed out at ${name}`);
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  const unlink = fs.unlinkSync;
  fs.unlinkSync = function(path) {
    if (dirname(String(path)) === ownerDir && basename(String(path)).startsWith("owner-")) hold("activation-live");
    return unlink.apply(this, arguments);
  };
  const rmdir = fs.rmdirSync;
  fs.rmdirSync = function(path) {
    if (path === ownerDir) hold("activation-ambiguous");
    return rmdir.apply(this, arguments);
  };
  syncBuiltinESMExports();
}

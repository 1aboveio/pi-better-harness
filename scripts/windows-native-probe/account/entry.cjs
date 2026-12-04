const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const [root, mode] = process.argv.slice(2);
const log = (...args) => appendFileSync(join(root, "run", mode + ".log"), args.join(" ") + "\n");
console.log = log;
log("dedicated runner entered", mode);
import("./runner.mjs").catch(error => { log(error.stack); process.exitCode = 1; });

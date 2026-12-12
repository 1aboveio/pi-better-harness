import { renameSync, writeFileSync } from "node:fs";

// A tmux pipe starts after login. Keep only the expected lines of this one
// collection. The pipe, including unmatched terminal output, is never logged.
const [, , token, destination, action] = process.argv;
const begin = `PI_SSH_BEGIN_${token}`;
const end = `PI_SSH_END_${token}`;
const fields = [
  /^[a-zA-Z0-9_.-]{1,253}$/,
  /^(?=.{1,128}$)[a-zA-Z0-9_.@\\-]+\$?$/,
];
if (action === "disk") {
  fields.push(/^Filesystem +1024-blocks +Used +Available +Capacity +Mounted on$/,
    /^[ -~]+ +\d+ +\d+ +-?\d+ +\d+% +\/$/);
}
let line = "";
let overflow = false;
let collected;
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  const segments = chunk.split("\n");
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (!overflow && line.length + segment.length <= 1024) line += segment;
    else { overflow = true; line = ""; }
    if (index === segments.length - 1) break;
    const value = overflow ? undefined : line.replace(/\r$/, "");
    line = "";
    overflow = false;
    if (collected === undefined) {
      if (value === begin) collected = [];
      continue;
    }
    if (collected.length === fields.length) {
      if (value !== end) process.exit(1);
      const [hostname, account, header, row] = collected;
      try {
        const temporary = `${destination}.tmp`;
        const disk = action === "disk" ? `${header}\n${row}` : undefined;
        writeFileSync(temporary, JSON.stringify({ hostname, account, disk }), { flag: "wx", mode: 0o600 });
        renameSync(temporary, destination);
      } catch {
        process.exit(1);
      }
      process.exit(0);
    }
    if (value === undefined || !fields[collected.length].test(value)) process.exit(1);
    collected.push(value);
  }
});

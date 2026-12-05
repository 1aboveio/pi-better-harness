import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { writeFileAtomically } from "./atomic-write.mjs";
import { connect } from "./winvm/cloud.mjs";
import { assertOwned, config, down, ttlMinutes, up } from "./winvm/session.mjs";
import { safePath, snapshot, sourceFiles } from "./winvm/source.mjs";
import { commandScript, psString } from "./winvm/tat.mjs";

const usage = `npm run winvm -- up [--ttl 2h] [--approve-cost AMOUNT]
npm run winvm -- status | files | down
npm run winvm -- sync [--packs DIRECTORY]
npm run winvm -- exec [--timeout SECONDS] 'PowerShell command'
npm run winvm -- pull workspace/relative/file

up prints the account and estimated charge. --approve-cost authorizes one allocation up to that CVM charge in the account's billing currency. See docs/winvm.md.`;

function redact(message) {
  let text = String(message).replace(/https?:\/\/[^\s'"]*\?[^\s'"]+/gi, "[signed URL]")
    .replace(/(?:q-signature|q-ak|x-cos-security-token)=[^&\s]+/gi, "[redacted]")
    .replace(/\b(?:AKID[A-Za-z0-9]{29,}|gh[pousr]_[A-Za-z0-9]{32,}|github_pat_[A-Za-z0-9_]{50,})\b/g, "[redacted]");
  for (const key of ["TENCENTCLOUD_SECRET_ID", "TENCENTCLOUD_SECRET_KEY", "TENCENTCLOUD_SESSION_TOKEN"]) {
    if (process.env[key]) text = text.replaceAll(process.env[key], "[redacted]");
  }
  return text;
}

async function remoteTransfer(cloud, s, args) {
  const program = readFileSync(new URL("./winvm/transfer.mjs", import.meta.url)).toString("base64");
  const payload = Buffer.from(JSON.stringify(args)).toString("base64");
  const file = psString("transfer-" + randomUUID() + ".mjs");
  const script = [
    `$runner = Join-Path (Get-Location) ${file}`,
    `[IO.File]::WriteAllBytes($runner, [Convert]::FromBase64String('${program}'))`,
    `try { node --disable-warning=ExperimentalWarning $runner '${payload}'; exit $LASTEXITCODE } finally { Remove-Item -LiteralPath $runner -Force }`,
  ].join("\n");
  return (await cloud.run(s, script, { cwd: "C:\\winvm-work", sensitive: true })).trim();
}

async function main([command, ...args]) {
  if (!command || ["help", "--help", "-h"].includes(command)) { console.log(usage); return; }
  if (!["up", "down", "sync", "exec", "pull", "files", "status"].includes(command)) throw new Error(usage);
  const options = command === "up" ? { ttl: { type: "string" }, "approve-cost": { type: "string" } } :
    command === "exec" ? { timeout: { type: "string" } } :
    command === "sync" ? { packs: { type: "string" } } : {};
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  if (positionals.length !== (["exec", "pull"].includes(command) ? 1 : 0)) throw new Error(usage);
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trimEnd();
  if (command === "files") { for (const file of sourceFiles(root)) console.log(file); return; }
  if (process.env.CI || process.env.GITHUB_ACTIONS) throw new Error("winvm cloud operations require a local operator.");
  const dir = join(root, ".winvm"), journal = join(dir, "session.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = createRequire(new URL("./winvm/package.json", import.meta.url))("proper-lockfile");
  const unlock = await lock.lock(dir, { stale: 60_000 });
  try {
    const s = existsSync(journal) ? JSON.parse(readFileSync(journal, "utf8")) : null;
    const save = data => data ? writeFileAtomically(journal, JSON.stringify(data, null, 2)) : rmSync(journal, { force: true });
    if (!s && command !== "up") {
      if (["status", "down"].includes(command)) { console.log("No local session."); return; }
      throw new Error("Create a session with winvm up first.");
    }
    if (s && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s.id)) throw new Error("Invalid session journal UUID.");
    const c = config(s?.config ?? JSON.parse(readFileSync(join(dir, "config.json"), "utf8")));
    const cloud = await connect(c);
    if (command === "up") {
      const session = await up(cloud, c, s, { minutes: ttlMinutes(values.ttl),
        budget: values["approve-cost"] === undefined ? undefined : Number(values["approve-cost"]) }, save, console.log);
      if (session) console.log(`${session.instance} ready in ${c.region} until ${session.expires}.`);
      return;
    }
    if (command === "down") { await down(cloud, s, save); console.log("Verified CVM, system disk and temporary object cleanup."); return; }
    const vm = await cloud.find(s);
    if (vm) assertOwned(vm, s);
    const timer = vm && await cloud.timer(s);
    if (command === "status") {
      console.log(JSON.stringify({ session: s.id, account: c.account, region: c.region, instance: vm?.InstanceId ?? s.instance,
        state: vm?.InstanceState ?? "absent", ready: Boolean(s.ready && vm?.InstanceState === "RUNNING" && timer && Date.parse(s.expires) > Date.now()), expires: s.expires,
        timer: timer ? { id: timer.ActionTimerId, action: timer.TimerAction, at: timer.ActionTime, status: timer.Status } : null }, null, 2));
      return;
    }
    if (vm?.InstanceState !== "RUNNING" || !timer || !s.ready || Date.parse(s.expires) <= Date.now()) throw new Error("Session is unavailable or lacks its verified expiry. Inspect status and run down.");
    if (command === "exec") {
      const seconds = Number(values.timeout ?? 300);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 1800) throw new Error("Timeout must be 1 through 1800 seconds.");
      const output = await cloud.run(s, commandScript(positionals[0]), { seconds });
      process.stdout.write(redact(output));
    } else if (command === "sync") {
      const { body, count, sha256 } = snapshot(root, values.packs);
      const key = randomUUID() + ".tar.gz";
      try {
        await cloud.upload(s, key, body);
        const actual = await remoteTransfer(cloud, s, { operation: "sync", url: await cloud.url(s, key, "GET"), hash: sha256 });
        if (actual !== sha256) throw new Error("Remote snapshot checksum did not match.");
        console.log(`Synced ${count} files. SHA-256 ${sha256}.`);
      } finally { await cloud.remove(s, key); }
    } else {
      const file = positionals[0];
      safePath(file);
      const evidence = join(dir, "evidence", s.id);
      mkdirSync(evidence, { recursive: true, mode: 0o700 });
      const temp = join(evidence, randomUUID());
      const dest = temp + "-" + basename(file);
      const key = randomUUID() + ".result";
      try {
        const remoteHash = await remoteTransfer(cloud, s, { operation: "pull", url: await cloud.url(s, key, "PUT"), file });
        await cloud.download(s, key, temp);
        if (createHash("sha256").update(readFileSync(temp)).digest("hex") !== remoteHash) throw new Error("Result checksum mismatch.");
        renameSync(temp, dest);
        console.log(`Saved ${dest} (SHA-256 ${remoteHash}).`);
      } finally { rmSync(temp, { force: true }); await cloud.remove(s, key); }
    }
  } finally { await unlock(); }
}

main(process.argv.slice(2)).catch(error => {
  const message = ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(error.code) ?
    "Install the opt-in SDK dependencies with npm ci --prefix scripts/winvm." : error.message;
  console.error(redact(message));
  process.exitCode = error.exitCode || 1;
});

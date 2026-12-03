// Runs under the Windows test user. All paths are below its dedicated work directory.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export async function transfer(work, { operation, url, hash, file }) {
  const source = join(work, "source");
  if (operation === "pull") {
    const target = resolve(source, file);
    if (!target.startsWith(source + sep) || realpathSync(target) !== target || !lstatSync(target).isFile()) throw new Error("Select a regular file inside the workspace.");
    if (lstatSync(target).size > 64 * 1024 * 1024) throw new Error("Result exceeds 64 MiB.");
    const body = readFileSync(target);
    const response = await fetch(url, { method: "PUT", body, redirect: "error" });
    if (!response.ok) throw new Error(`COS upload returned HTTP ${response.status}.`);
    return createHash("sha256").update(body).digest("hex");
  }
  const next = join(work, "next"), old = join(work, "previous"), archive = join(work, "snapshot.tar.gz");
  // Recover a process interrupted between the two directory renames.
  if (!existsSync(source) && existsSync(old)) renameSync(old, source);
  const deps = "node_modules";
  const recoverDeps = () => {
    if (existsSync(join(old, deps)) && !existsSync(join(source, deps))) renameSync(join(old, deps), join(source, deps));
  };
  recoverDeps();
  rmSync(old, { recursive: true, force: true });
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next);
  try {
    const response = await fetch(url, { redirect: "error" });
    if (!response.ok) throw new Error(`COS download returned HTTP ${response.status}.`);
    const body = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(body).digest("hex") !== hash) throw new Error("Source checksum mismatch.");
    writeFileSync(archive, body);
    execFileSync("tar", ["-xzf", archive, "-C", next]);
    renameSync(source, old);
    try { renameSync(next, source); }
    catch (error) { renameSync(old, source); throw error; }
    recoverDeps();
    rmSync(old, { recursive: true, force: true });
    return hash;
  } finally { rmSync(archive, { force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
  // An interrupted local CLI can leave a TAT invocation running on Windows.
  // SQLite releases this native lock even if the remote process is killed.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(process.cwd(), "transfer-lock.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    console.log(await transfer(process.cwd(), args));
  }
  catch (error) { console.error("winvm transfer: " + error.message.replace(/https?:\/\/\S+/gi, "[URL]")); process.exitCode = 1; }
  finally { db.close(); }
}

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const blockedDirectory = /^(?:node_modules|dist|coverage|build|secrets?|credentials?|\.git|\.pi|\.winvm|\.ssh|\.aws|\.config|\.tccli|\.gnupg|\.azure|\.kube|\.terraform|\.npm|\.cache|\.worktrees|\.work|\.scratch|\.tmp|\.resolve-issues|\.release-runs)$/i;
const blockedFile = /^(?:\.env(?:[.-].*)?|\.envrc(?:\..*)?|[^/]+\.env(?:\..*)?|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc|_netrc|\.pypirc|\.gitcredentials|\.git-credentials|kubeconfig)$|\.(?:pem|key|pfx|p12|kdbx|jks|tfstate|credential)$/i;
const credentialConfig = /(?:^\.?|[._-])(?:secrets?|credentials?|passwords?|tokens?|auth|service[-_]?account)(?:[._-].*)?$/i;
const configFile = /(?:\.(?:json|ya?ml|toml|ini|conf|xml|txt)|^[^.]+)$/i;
const sourceExtension = /(?:\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|txt|ps1|cmd|bat|sh|py|rs|go|html|css|svg|png|sql|snap)|^(?:Makefile|Dockerfile|LICENSE))$/i;
const secretContent = /(?:^|\n)-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:AKID[A-Za-z0-9]{29,}|gh[pousr]_[A-Za-z0-9]{32,}|github_pat_[A-Za-z0-9_]{50,})\b/m;

export function safePath(path) {
  const parts = path.split("/");
  if (parts.some(p => !p || /[. ]$|[\\:*?"<>|\x00-\x1f]/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) {
    throw new Error("Expected a Windows-compatible relative file path.");
  }
  return parts;
}

export function sourceFiles(root) {
  root = realpathSync(root);
  if (root === realpathSync(homedir())) throw new Error("Refusing to sync the home directory.");
  const seen = new Set();
  const files = [];
  for (const mode of ["--cached", "--others"]) {
    const names = execFileSync("git", ["ls-files", "-z", "--exclude-standard", mode], { cwd: root, maxBuffer: 32 * 1024 * 1024 }).toString().split("\0");
    for (const name of names) {
      if (!name || name.endsWith("/")) continue;
      const parts = name.split("/");
      const base = parts.at(-1);
      if (parts.some(p => blockedDirectory.test(p)) || blockedFile.test(base) ||
          (configFile.test(base) && credentialConfig.test(base))) continue;
      if (mode === "--others" && (!sourceExtension.test(parts.at(-1)) || parts.some(p => p.startsWith(".") && p !== ".github"))) continue;
      const absolute = join(root, name);
      const stat = lstatSync(absolute, { throwIfNoEntry: false });
      if (!stat?.isFile() || realpathSync(absolute) !== absolute) continue;
      safePath(name);
      const folded = name.normalize("NFC").toLowerCase();
      if (seen.has(folded)) throw new Error(`Ambiguous path on Windows: ${name}`);
      seen.add(folded);
      files.push(name);
    }
  }
  return files;
}

function candidateFiles(directory) {
  const names = readdirSync(directory).filter(name => name.endsWith(".tgz"));
  const packages = /^pi-better-(background-tasks|harness|server|subagents|goal|sandbox|ssh)-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\.tgz$/;
  const identities = names.map(name => packages.exec(name)?.[1]);
  if (identities.includes(undefined) || new Set(identities).size !== names.length ||
      !["harness", "server", "subagents", "background-tasks"].every(name => identities.includes(name))) {
    throw new Error("Expected one npm tarball each for Harness, Server, Subagents and Background Tasks, with optional Goal, Sandbox and SSH tarballs.");
  }
  return names.map(name => ({ from: join(directory, name), to: "runtime-packs/" + name }));
}

export function snapshot(root, packs) {
  const files = sourceFiles(root).map(name => ({ from: join(root, name), to: name }));
  if (packs) {
    if (files.some(({ to }) => /^runtime-packs(?:\/|$)/i.test(to))) throw new Error("runtime-packs is reserved for the candidate tarballs.");
    files.push(...candidateFiles(packs));
  }
  const credentials = ["TENCENTCLOUD_SECRET_ID", "TENCENTCLOUD_SECRET_KEY", "TENCENTCLOUD_SESSION_TOKEN"]
    .map(key => process.env[key]).filter(Boolean);
  const temp = mkdtempSync(join(tmpdir(), "pi-winvm-"));
  const stage = join(temp, "source");
  mkdirSync(stage);
  try {
    let size = 0;
    for (const { from, to } of files) {
      const fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes;
      try {
        const stat = fstatSync(fd);
        size += stat.size;
        if (!stat.isFile() || size > 128 * 1024 * 1024) throw new Error("Source exceeds the 128 MiB snapshot limit.");
        bytes = readFileSync(fd);
      } finally { closeSync(fd); }
      if (credentials.some(value => bytes.includes(value)) || secretContent.test(bytes.toString("latin1"))) throw new Error(`Possible credential in ${to}. Remove it before syncing.`);
      const dest = join(stage, to);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
    const archive = join(temp, "source.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", stage, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const body = readFileSync(archive);
    return { body, count: files.length, sha256: createHash("sha256").update(body).digest("hex") };
  } finally { rmSync(temp, { force: true, recursive: true }); }
}

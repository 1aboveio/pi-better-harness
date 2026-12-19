import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const destination = fileURLToPath(new URL("../packages/pi-better-harness/lib/codex-models/", import.meta.url));
const stable = /^rust-v\d+\.\d+\.\d+$/;
const digest = text => createHash("sha256").update(text).digest("hex");

function sections(text) {
  const result = new Map();
  let heading = "Introduction";
  for (const line of text.split("\n")) {
    const match = /^#+\s+(.+)/.exec(line);
    if (match) heading = match[1];
    result.set(heading, (result.get(heading) ?? "") + line + "\n");
  }
  return result;
}

export function changeReport(dir, { previous, tag, changes }) {
  const summary = [
    `Compared with ${previous ?? "an empty catalog"}, [${tag}](https://github.com/openai/codex/releases/tag/${tag}) changes ${changes.length} model entries.`,
    "", "| Model | Change | Net characters | Affected sections |", "|---|---|---:|---|",
  ];
  const patches = [];
  const safe = value => value.replace(/[^\p{L}\p{N} ._/-]/gu, " ").slice(0, 100);
  for (const { slug, before, after } of changes) {
    const file = sha => sha ? join("texts", sha + ".md") : "/dev/null";
    const text = sha => sha ? readFileSync(join(dir, file(sha)), "utf8") : "";
    const oldText = text(before), newText = text(after);
    const delta = [...newText].length - [...oldText].length;
    const diff = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", file(before), file(after)],
      { cwd: dir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (diff.status !== 1) throw diff.error ?? Error(`Cannot compare ${slug}: ${diff.stderr}`);
    patches.push(`Model: ${slug}\n${diff.stdout}`);
    const a = sections(oldText), b = sections(newText);
    const topics = [...new Set([...a.keys(), ...b.keys()])].filter(name => a.get(name) !== b.get(name));
    const label = !before ? "Added" : !after ? "Removed" : "Updated";
    const names = topics.slice(0, 4).map(safe).join(", ") + (topics.length > 4 ? ", ..." : "");
    summary.push(`| \`${safe(slug)}\` | ${label} | ${delta > 0 ? "+" : ""}${delta} | ${names || "-"} |`);
  }
  summary.push("", "Review changes to tools and permissions against Pi before adopting these templates.");
  return { summary: summary.join("\n") + "\n", patch: patches.join("\n") };
}

export function installCatalog(dir, tag, commit, catalog) {
  if (!stable.test(tag) || !/^[a-f0-9]{40}$/.test(commit)) throw Error("Invalid stable release identity");
  const models = Object.create(null);
  const texts = new Map();
  for (const { slug, model_messages } of catalog.models) {
    if (typeof slug !== "string" || !slug || Object.hasOwn(models, slug)) throw Error("Invalid or duplicate model slug");
    const text = model_messages?.instructions_template;
    if (typeof text !== "string") throw Error(`Missing instructions_template for ${slug}`);
    models[slug] = digest(text);
    texts.set(models[slug], text);
  }
  if (!texts.size) throw Error("Empty upstream catalog");
  const path = join(dir, "catalog.json");
  const catalogIndex = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { releases: {} };
  const release = { commit, models };
  const pinned = catalogIndex.releases[tag];
  if (pinned && (pinned.commit !== commit || !isDeepStrictEqual(pinned.models, { ...models }))) {
    throw Error(`Previously pinned release changed: ${tag}`);
  }
  const previous = catalogIndex.active;
  const base = previous ? catalogIndex.releases[previous].models : {};
  const changes = [...new Set([...Object.keys(base), ...Object.keys(models)])].sort().map(slug => ({
    slug, before: Object.hasOwn(base, slug) ? base[slug] : undefined, after: models[slug],
  })).filter(({ before, after }) => before !== after);
  mkdirSync(join(dir, "texts"), { recursive: true });
  for (const [sha, text] of texts) {
    const file = join(dir, "texts", sha + ".md");
    if (existsSync(file)) {
      if (readFileSync(file, "utf8") !== text) throw Error(`Corrupt stored template: ${sha}`);
    } else {
      writeFileSync(file, text, { flag: "wx" });
    }
  }
  if (!changes.length) return;
  catalogIndex.releases[tag] = release;
  catalogIndex.active = tag;
  const serialized = JSON.stringify(catalogIndex, null, 2) + "\n";
  const temp = path + "." + randomUUID();
  writeFileSync(temp, serialized, { flag: "wx" });
  renameSync(temp, path);
  return { previous, tag, changes, key: digest(JSON.stringify([previous, changes])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const api = (path, raw = false) => {
    const result = execFileSync("gh", ["api", "--hostname", "github.com", ...(raw ? ["-H", "Accept: application/vnd.github.raw+json"] : []),
      "repos/openai/codex/" + path], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return raw ? result : JSON.parse(result);
  };
  const release = api("releases/latest");
  if (release.draft || release.prerelease || !stable.test(release.tag_name)) throw Error("Expected an official stable release");
  const commit = api("commits/" + release.tag_name).sha;
  const catalog = JSON.parse(api("contents/codex-rs/models-manager/models.json?ref=" + commit, true));
  const update = installCatalog(destination, release.tag_name, commit, catalog);
  console.log(`openai/codex ${release.tag_name} (${commit}), ${catalog.models.length} models`);
  if (!update) console.log("No template or model list changes.");
  else if (process.env.GITHUB_OUTPUT) {
    const { summary, patch } = changeReport(destination, update);
    writeFileSync(join(process.env.RUNNER_TEMP, "codex-summary.md"), summary);
    writeFileSync(join(process.env.RUNNER_TEMP, "codex-instructions.diff"), patch);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    appendFileSync(process.env.GITHUB_OUTPUT, `key=${update.key}\ntag=${update.tag}\n`);
  }
}

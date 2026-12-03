import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const destination = fileURLToPath(new URL("../packages/pi-better-harness/lib/codex-models/", import.meta.url));
const stable = /^rust-v\d+\.\d+\.\d+$/;
const digest = text => createHash("sha256").update(text).digest("hex");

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
  if (catalogIndex.releases[tag] && JSON.stringify(catalogIndex.releases[tag]) !== JSON.stringify(release)) {
    throw Error(`Previously pinned release changed: ${tag}`);
  }
  mkdirSync(join(dir, "texts"), { recursive: true });
  for (const [sha, text] of texts) {
    const file = join(dir, "texts", sha + ".md");
    if (existsSync(file)) {
      if (readFileSync(file, "utf8") !== text) throw Error(`Corrupt stored template: ${sha}`);
    } else {
      writeFileSync(file, text, { flag: "wx" });
    }
  }
  catalogIndex.releases[tag] = release;
  catalogIndex.active = tag;
  const serialized = JSON.stringify(catalogIndex, null, 2) + "\n";
  if (existsSync(path) && readFileSync(path, "utf8") === serialized) return;
  const temp = path + "." + randomUUID();
  writeFileSync(temp, serialized, { flag: "wx" });
  renameSync(temp, path);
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
  installCatalog(destination, release.tag_name, commit, catalog);
  console.log(`openai/codex ${release.tag_name} (${commit}), ${catalog.models.length} models`);
}

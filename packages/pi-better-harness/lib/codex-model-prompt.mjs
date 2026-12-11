import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readHarnessDefaults } from "./install-settings.mjs";

const section = "model_instructions";
const scopeSection = "model_instructions_pi_scope";
const astraScope = [
  "Use the model instructions for collaboration and writing.",
  "For tools and user interaction, follow the current Pi session's tool, permission, and approval rules.",
  "Follow Pi's background-task and completion-notification guidance for waits.",
  "Do not sleep or poll in the foreground while waiting for results, even if the Codex template suggests doing so.",
].join("\n");
const pinType = "pi-better-harness:official-codex-release";
export const codexSectionEntry = "pi-better-harness:official-codex-section";
const root = new URL("./codex-models/", import.meta.url);
const texts = new Map();
let catalog;

function index() {
  return catalog ??= JSON.parse(readFileSync(new URL("catalog.json", root), "utf8"));
}

function template(sha) {
  if (texts.has(sha)) return texts.get(sha);
  const text = readFileSync(new URL("texts/" + sha + ".md", root), "utf8");
  if (createHash("sha256").update(text).digest("hex") !== sha) throw Error("Invalid official Codex template digest");
  texts.set(sha, text);
  return text;
}

export function codexTemplateCatalog() {
  const { active, releases } = index();
  return { active, releases: Object.entries(releases).reverse().map(([tag, release]) => ({
    tag, models: Object.keys(release.models),
  })) };
}

export function readCodexTemplate(tag, model) {
  const { releases } = index();
  if (typeof tag !== "string" || !Object.hasOwn(releases, tag)) throw Error("Unknown Codex release");
  const release = releases[tag];
  if (typeof model !== "string" || !Object.hasOwn(release.models, model)) throw Error("Unknown Codex model");
  const sha256 = release.models[model];
  return { tag, model, commit: release.commit, sha256, text: template(sha256) };
}

// One registration per session. The release pin survives reloads of the package
// on disk, compaction and forks; an explicit Pi resource reload adopts updates.
export default function registerCodexModelPrompt(pi, enabled = () => readHarnessDefaults().openaiModelInstructionTemplate === true) {
  let tag;
  let loaded = null;
  let pendingSection;
  let recordedSection;
  function restore(ctx) {
    const entry = ctx.sessionManager?.getBranch?.().findLast(e => e.type === "custom" && e.customType === pinType);
    tag = entry?.data?.tag;
    loaded = null;
    recordedSection = undefined;
  }
  pi.on("session_start", (event, ctx) => {
    restore(ctx);
    if (event.reason === "reload") {
      catalog = undefined;
      if (tag && tag !== index().active) {
        tag = index().active;
        pi.appendEntry(pinType, { tag });
      }
    }
  });
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    loaded = null;
    pendingSection = undefined;
    const sections = event.systemPromptOptions?.sections;
    if (sections) {
      delete sections[section];
      delete sections[scopeSection];
    }
    const model = ctx.model;
    if (model?.provider !== "openai" && model?.provider !== "openai-codex") return;
    if (!enabled()) return;
    const snapshot = index();
    const release = snapshot.releases[tag ?? snapshot.active];
    if (!release) throw Error("Missing pinned official Codex release: " + tag);
    if (!Object.hasOwn(release.models, model.id)) return;
    const sha256 = release.models[model.id];
    const text = template(sha256);
    if (!tag) {
      tag = snapshot.active;
      pi.appendEntry(pinType, { tag });
    }
    if (!text || event.systemPromptOptions?.forceSystemPrompt) return;
    loaded = { model: model.provider + "/" + model.id, tag, commit: release.commit, sha256 };
    const scope = model.id === "gpt-6.3-astra" ? astraScope : "";
    if (sections) {
      sections[section] = text;
      if (scope) sections[scopeSection] = scope;
      pendingSection = { options: event.systemPromptOptions, text, source: loaded };
    } else {
      // Pi releases predating named sections assemble each run from its base.
      const instructions = `\n\n<${section}>\n${text}\n</${section}>`;
      const piScope = scope ? `\n\n<${scopeSection}>\n${scope}\n</${scopeSection}>` : "";
      return { systemPrompt: event.systemPrompt + instructions + piScope };
    }
  });
  pi.on("agent_start", () => {
    const selected = pendingSection;
    pendingSection = undefined;
    if (!selected || selected.options.forceSystemPrompt !== undefined || selected.options.sections[section] !== selected.text) {
      recordedSection = undefined;
      return;
    }
    const { tag, model, sha256 } = selected.source;
    const key = `${tag}/${model}/${sha256}`;
    if (recordedSection === key) return;
    pi.appendEntry(codexSectionEntry, { tag, model, sha256 });
    recordedSection = key;
  });
  return ({ includeText = false } = {}) => includeText && loaded
    ? { ...loaded, text: template(loaded.sha256) }
    : loaded;
}

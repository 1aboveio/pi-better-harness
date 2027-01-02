/**
 * Decide which CI lanes a change has to prove.
 *
 * The workflow keeps every job and the four required check names, so a skipped
 * lane would leave a required context unreported and block the pull request.
 * Instead each lane asks this script whether its area changed and exits early
 * when it did not. The mapping below is the only place that decides which paths
 * belong to which area.
 *
 * Two rules keep the selection from under-proving:
 * - A shared file (lockfile, root config, this workflow) selects every area.
 * - A changed path that no area claims selects every area, so a new top-level
 *   file or config cannot silently skip the lanes that would have tested it.
 *
 * Usage: node scripts/ci-changed-areas.mjs
 *   Reads GITHUB_BASE_REF, diffs it against HEAD, writes `area=true|false`
 *   lines to GITHUB_OUTPUT. Every area is true when the base ref is unknown or
 *   the diff cannot be computed.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { posix } from "node:path";

export const AREA_NAMES = ["workspace", "sandbox", "windows", "server", "extensions", "resources", "ssh"];

/** A change here can invalidate any lane's assumptions. */
const SHARED = [
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "agent-catalog.yaml",
  ".github/workflows/ci.yml",
  "scripts/ci-changed-areas.mjs",
  // Every lane that installs or isolates a registry shares these.
  "scripts/isolate-registry.mjs",
  "scripts/test-ci-workspaces.mjs",
  // A workspace manifest change can reach any lane that imports that package.
  "packages/*/package.json",
];

/** Paths whose change exercises a lane. Glob `**` spans directories. */
const AREA_PATTERNS = {
  workspace: ["packages/**", "scripts/**", "bin/**", ".pi/prompts/**", ".pi/extensions/**"],
  ssh: [
    "packages/pi-better-ssh/**",
    "packages/ssh-core/**",
    "packages/pi-better-harness/extensions/ssh/**",
    "packages/pi-better-server/test/support/installed-embedded-ssh.mjs",
    "packages/pi-better-server/test/support/installed-embedded-tui.mjs",
    "scripts/sync-shared-ssh-core.mjs",
  ],
  sandbox: [
    "packages/sandbox-core/**",
    "packages/task-sandbox/**",
    "packages/pi-better-sandbox/**",
    "packages/sandbox-diagnostics/**",
    "packages/pi-better-subagents/**",
    "packages/pi-better-background-tasks/**",
    "docs/adr/0027-sandbox-tools-and-permissions.md",
    "scripts/sandbox-permissions.tui.e2e.test.mjs",
    "packages/pi-better-server/test/foreground-catalog-launch.test.ts",
    "packages/pi-better-server/test/support/foreground-catalog-sdk.mjs",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
    "packages/pi-better-server/test/support/subagent-launch-sdk.mjs",
    "packages/pi-better-server/test/support/supervision-*.ts",
    "packages/pi-better-server/test/support/native-message-framing.mjs",
    "packages/pi-better-server/test/runtime-subagent-park*.ts",
    "packages/pi-better-server/test/runtime-subagent-supervis*.test.ts",
    "packages/pi-better-server/test/daemon-owner.test.ts",
    "packages/pi-better-server/test/runtime-cancellation.test.ts",
    "packages/pi-better-server/test/runtime-lifecycle.test.ts",
    "packages/pi-better-server/test/runtime-result-supervision.test.ts",
    "packages/pi-better-server/src/runtime/domain/subagents/**",
    "packages/pi-better-server/src/runtime/domain/sandbox-policy/**",
    "scripts/require-sandbox-backend.mjs",
    "scripts/run-sandbox-golden.mjs",
    "scripts/sandbox-compatibility.golden.mjs",
    "scripts/sync-shared-sandbox-core.mjs",
    "scripts/sync-task-sandbox.mjs",
    "scripts/harness-session.e2e.test.mjs",
    "docs/tests/sandbox-compatibility.smoke.manifest.json",
  ],
  windows: [
    "scripts/pack-compact-background-tasks.mjs",
    "scripts/npm-pack-result.mjs",
    "packages/harness-settings/runtime-*.ts",
    "packages/pi-better-harness/extensions/settings/runtime-modes.ts",
    "packages/pi-better-harness/bin/pi-better-doctor.mjs",
    "packages/pi-better-harness/lib/runtime-doctor.mjs",
    "packages/pi-better-harness/extensions/runtime-doctor/**",
    "packages/pi-better-harness/test/runtime-doctor-cli.test.ts",
    "packages/pi-better-server/test/runtime-doctor.test.ts",
    "scripts/fixtures/windows-doctor-policy.*",
    "scripts/fixtures/windows-product-*.ps1",
    "scripts/fixtures/windows-product-account.cs",
    "scripts/fixtures/windows-corporate-*",
    "scripts/fixtures/windows-public-tools.mjs",
    "scripts/fixtures/direct-background-tools.mjs",
    "scripts/fixtures/windows-auto-subagents.mjs",
    "scripts/fixtures/windows-runtime-generation.mjs",
    "scripts/fixtures/build-windows-installed-packs.ps1",
    "scripts/windows-runtime-generation-install.test.mjs",
    "scripts/fixtures/startup-runtime-profile.mjs",
    "scripts/smoke-direct-subagents.mjs",
    "scripts/verify-windows-product.mjs",
    "scripts/verify-windows-runtime-user.ps1",
    "packages/pi-better-server/test/installed-embedded.acceptance.mjs",
    "packages/pi-better-server/test/installed-embedded-stages.test.ts",
    "packages/pi-better-server/test/support/installed-embedded-stages.mjs",
    "packages/pi-better-server/test/support/installed-embedded-stages.d.mts",
    "packages/pi-better-goal/src/permission-hold.ts",
    "packages/pi-better-goal/package.json",
    "packages/pi-better-server/test/support/installed-embedded-reload.ts",
    "packages/pi-better-server/test/fixtures/agent/extensions/fake.ts",
    "packages/pi-better-server/test/support/subagent-offline-model.ts",
    "packages/pi-better-harness/extensions/subagents/**",
    "packages/pi-better-harness/extensions/runtime-generation/**",
    "scripts/sync-runtime-domain.mjs",
    "packages/pi-better-background-tasks/**",
    "packages/operation-coordinator/**",
    "packages/pi-better-subagents/**",
    "packages/pi-better-sandbox/**",
    "packages/pi-better-harness/extensions/sandbox/**",
    "packages/sandbox-core/**",
    "packages/task-sandbox/**",
    "packages/pi-better-server/scripts/private-runtime/**",
    "packages/pi-better-server/src/runtime/**",
    "packages/pi-better-server/src/startup/**",
    "packages/pi-better-server/src/cli.ts",
    "packages/pi-better-server/test/windows-runtime-directory.test.ts",
    "packages/pi-better-server/test/windows-extension-source.test.ts",
    "packages/pi-better-server/test/support/windows-fixture-acl.ts",
    "packages/pi-better-server/test/startup-install.test.ts",
    "packages/pi-better-server/test/node-options.test.ts",
    "packages/pi-better-server/src/client.ts",
    "packages/pi-better-server/src/daemon-owner.ts",
    "packages/pi-better-server/src/paths.ts",
    "packages/pi-better-server/src/server.ts",
    "packages/pi-better-harness/extensions/background-tasks/**",
    "packages/pi-better-harness/extensions/supervisor/**",
    "scripts/sync-operation-coordinator.mjs",
    "scripts/sync-runtime-client.mjs",
    "scripts/sync-runtime-client.test.mjs",
    "scripts/runtime-sync-lock.mjs",
    "scripts/runtime-publication.mjs",
    "scripts/runtime-generation.mjs",
    "scripts/atomic-write.mjs",
    "scripts/sync-shared-sandbox-core.mjs",
    "scripts/sync-task-sandbox.mjs",
    "scripts/sync-shared-ssh-core.mjs",
    "packages/ssh-core/**",
    "packages/pi-better-ssh/**",
  ],
  server: [
    "packages/pi-better-server/**",
    "packages/pi-better-harness/extensions/subagents/**",
    "packages/pi-better-harness/extensions/runtime-generation/**",
    "packages/pi-better-background-tasks/**",
    "scripts/runtime-publication.mjs",
    "scripts/runtime-generation.mjs",
    "scripts/runtime-sync-lock.mjs",
    "scripts/sync-runtime-client.mjs",
    "scripts/sync-runtime-domain.mjs",
    "scripts/sync-shared-log-utils.mjs",
    "packages/pi-better-subagents/**",
    "packages/operation-coordinator/**",
    "packages/stall-detector/**",
    "packages/failure-observations/**",
    "packages/render-scheduler/**",
    "packages/pi-better-goal/**",
    "packages/harness-settings/**",
    "packages/navigator/**",
    "packages/pi-better-plan/**",
    "packages/pi-better-model-router/**",
  ],
  extensions: [
    "packages/pi-better-ui/**",
    "packages/pi-better-harness/extensions/runtime-doctor/**",
    ".github/workflows/sync-codex-model-prompts.yml",
    "packages/pi-better-harness/lib/codex-models/**",
    "packages/pi-better-harness/lib/codex-model-prompt.mjs",
    "packages/pi-better-harness/extensions/codex-model-prompt/**",
    "scripts/sync-codex-model-prompts.mjs",
    "packages/pi-better-harness/extensions/recap/**",
    "packages/pi-better-harness/extensions/settings/**",
    "scripts/session-recap.tui.e2e.test.mjs",
    "packages/pi-better-background-tasks/**",
    "packages/navigator/**",
    "packages/ssh-core/**",
    "packages/pi-better-ssh/**",
  ],
  resources: [
    "packages/pi-better-harness/test/runtime-doctor-cli.test.ts",
    "packages/pi-better-harness/bin/pi-better-doctor.mjs",
    "packages/pi-better-harness/lib/runtime-doctor.mjs",
    "packages/pi-better-server/src/runtime/doctor*.ts",
    "packages/pi-better-server/test/runtime-doctor.test.ts",
    "packages/harness-settings/runtime-*.ts",
    "packages/pi-better-server/src/**",
    "packages/pi-better-server/scripts/**",
    "packages/pi-better-server/test/support/**",
    "packages/pi-better-server/test/runtime-standalone.test.ts",
    "packages/pi-better-server/test/runtime-assignment-slow-socket.test.ts",
    "packages/pi-better-background-tasks/**",
    "packages/pi-better-subagents/**",
    "packages/pi-better-goal/**",
    "packages/pi-better-sandbox/**",
    "packages/callback-batcher/**",
    "packages/failure-observations/**",
    "packages/harness-settings/**",
    "packages/log-utils/**",
    "packages/navigator/**",
    "packages/operation-coordinator/**",
    "packages/render-scheduler/**",
    "packages/sandbox-core/**",
    "packages/sandbox-diagnostics/**",
    "packages/ssh-core/**",
    "packages/stall-detector/**",
    "packages/task-sandbox/**",
    "scripts/sync-**",
    "scripts/runtime-sync-lock.mjs",
    "scripts/runtime-publication.mjs",
    "scripts/runtime-generation.mjs",
  ],
};

/** Paths that cannot change what any lane runs: prose, images and local state. */
const NOT_CODE = [
  /^docs\//,
  /^\.pi\//,
  /\.md$/,
  /^LICENSE$/,
  /^\.gitignore$/,
  /^\.pi-del-probe-\d+$/,
];

/** A path named literally by an area stays code even when it sits under prose. */
const EXPLICIT_CODE = new Set(
  Object.values(AREA_PATTERNS)
    .flat()
    .filter((pattern) => !pattern.includes("*")),
);

function isPromptInput(file) {
  return /(?:^|\/)(?:prompts|prompt-templates)\//.test(file) ||
    /(?:^|\/)(?:AGENTS(?:\.override)?|CLAUDE|SYSTEM|APPEND_SYSTEM)\.md$/i.test(file) ||
    file.startsWith("packages/pi-better-harness/extensions/harness-instructions/modules/") ||
    file.startsWith("packages/pi-better-harness/lib/codex-models/");
}

function isCode(file) {
  // The catalog loads these Markdown files as agent definitions.
  if (file.startsWith("packages/pi-better-subagents/roles/")) return true;
  if (isPromptInput(file) || file.startsWith(".pi/extensions/")) return true;
  if (file.startsWith("packages/pi-better-ui/skills/") || file.startsWith("packages/pi-better-ui/test/fixtures/domain/")) return true;
  return EXPLICIT_CODE.has(file) || !NOT_CODE.some((pattern) => pattern.test(file));
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000");
  return new RegExp(`^${escaped.replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`);
}

const SHARED_MATCHERS = SHARED.map(globToRegExp);
const AREA_MATCHERS = Object.fromEntries(
  AREA_NAMES.map((name) => [name, AREA_PATTERNS[name].map(globToRegExp)]),
);

function allAreas(value) {
  return Object.fromEntries(AREA_NAMES.map((name) => [name, value]));
}

/**
 * Map changed repository-relative paths onto the areas CI must prove.
 *
 * Pure so the mapping can be tested without a git checkout.
 */
export function selectAreas(changedFiles) {
  const areas = allAreas(false);
  const code = changedFiles
    .map((file) => file.trim())
    .filter((file) => file.length > 0)
    .filter(isCode);

  if (code.length === 0) {
    return areas;
  }
  for (const file of code) {
    if (SHARED_MATCHERS.some((pattern) => pattern.test(file))) {
      return allAreas(true);
    }
    const matched = AREA_NAMES.filter((name) =>
      AREA_MATCHERS[name].some((pattern) => pattern.test(file)),
    );
    if (matched.length === 0) {
      return allAreas(true);
    }
    for (const name of matched) {
      areas[name] = true;
    }
  }
  return areas;
}

/** Changed paths and modes between the pull request base and HEAD, or null when unknown. */
function readChanges(env = process.env) {
  const base = env.GITHUB_BASE_REF || env.CI_BASE_REF;
  if (!base) {
    return null;
  }
  try {
    let range = `origin/${base}...HEAD`;
    if (env.CI_PR_BASE_SHA || env.CI_PR_HEAD_SHA) {
      const parents = execFileSync("git", ["show", "-s", "--format=%P", "HEAD"], { encoding: "utf8" }).trim();
      if (parents !== `${env.CI_PR_BASE_SHA} ${env.CI_PR_HEAD_SHA}`) return null;
      range = "HEAD^1..HEAD";
    }
    const output = execFileSync("git", ["diff", "--no-renames", "--raw", "-z", range], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const records = output.split("\0");
    if (records.pop() !== "" || records.length % 2) throw new Error("Incomplete Git diff");
    const changes = [];
    for (let i = 0; i < records.length; i += 2) {
      const modes = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ [ADMT]$/.exec(records[i]);
      if (!modes || !records[i + 1]) throw new Error("Unrecognized Git diff entry");
      changes.push({ path: records[i + 1], oldMode: modes[1], newMode: modes[2] });
    }
    return changes;
  } catch (error) {
    console.error(`Could not diff against origin/${base}: ${error.message}`);
    return null;
  }
}

const prose = /^(?:README\.md|CONTRIBUTING\.md|docs\/(?!tests\/)[\w./-]+\.md)$/;

function mayLoadProseAsPrompt(changed) {
  // CI grants the skip before installing Pi. Prove from Git objects that the
  // repository has no prompt source that can reach a prose path. Settings
  // overrides and package filters can change which paths are enabled. Treat
  // an unresolved configuration as code instead of reimplementing Pi here.
  const jsonByBlob = new Map();
  try {
    for (const revision of ["HEAD^1", "HEAD^2", "HEAD"]) {
      const records = execFileSync("git", ["ls-tree", "-r", "-z", revision], { encoding: "utf8" }).split("\0");
      if (records.pop() !== "") throw new Error("Incomplete Git tree");
      const entries = records.map(record => {
        const entry = /^(\d{6}) (?:blob|commit) ([a-f0-9]+)\t([\s\S]+)$/.exec(record);
        if (!entry) throw new Error("Unrecognized Git tree entry");
        return { mode: entry[1], blob: entry[2], path: entry[3] };
      });
      const aliases = entries.filter(({ mode }) => mode === "120000" || mode === "160000").map(({ path }) => path);
      if (aliases.some(path => path === ".pi" || isPromptInput(`${path}/`))) return true;
      // Even an alias outside a conventional location can be reached through
      // another resource, such as a linked skill directory or package input.
      for (const { path, mode, blob } of entries) {
        if (mode !== "120000") continue;
        const link = execFileSync("git", ["cat-file", "blob", blob], { encoding: "utf8" });
        if (!link || /[\\:\r\n\0]|^\//.test(link)) return true;
        const target = posix.join(posix.dirname(path), link);
        if (target === "." || target === ".." || target.startsWith("../") ||
            aliases.some(alias => alias === target || alias.startsWith(`${target}/`) || target.startsWith(`${alias}/`)) ||
            changed.some(file => file === target || file.startsWith(`${target}/`))) return true;
      }
      for (const { path, mode, blob } of entries) {
        const settings = path === ".pi/settings.json";
        if (!settings && posix.basename(path) !== "package.json") continue;
        if (!/^100/.test(mode)) return true;
        if (!jsonByBlob.has(blob)) {
          const source = execFileSync("git", ["cat-file", "blob", blob], { encoding: "utf8" });
          jsonByBlob.set(blob, JSON.parse(source.replace(/^\uFEFF/, "")));
        }
        const data = jsonByBlob.get(blob);
        if (settings) {
          if ([data.prompts, data.packages].some(list => list !== undefined && (!Array.isArray(list) || list.length))) return true;
          continue;
        }
        const prompts = data.pi?.prompts;
        if (prompts === undefined) continue;
        if (!Array.isArray(prompts)) return true;
        for (const declaration of prompts) {
          // A plain package path confined to a conventional prompt directory
          // can only expose paths already classified as code.
          if (typeof declaration !== "string" || /^[!+~\/-]|[\\:*?\[\]{}]/.test(declaration)) return true;
          const target = posix.join(posix.dirname(path), declaration);
          if (target === ".." || target.startsWith("../") || !isPromptInput(`${target}/`) ||
              aliases.some(alias => alias === target || alias.startsWith(`${target}/`) || target.startsWith(`${alias}/`))) return true;
        }
      }
    }
    return false;
  } catch (error) {
    console.error(`Could not exclude prompt inputs: ${error.message}`);
    return true;
  }
}

function selectRuntimeLifecycle(changes, promptRisk) {
  // Require affirmative evidence from the exact PR tree. Unknown paths, an
  // empty diff, and documentation fixtures all exercise the common suite.
  const plainFile = /^(?:000000|100644)$/;
  return !promptRisk && changes?.length && changes.every(({ path, oldMode, newMode }) =>
    plainFile.test(oldMode) && plainFile.test(newMode) && prose.test(path) && !isCode(path)) ? "docs-only" : "run";
}

function main() {
  const changes = readChanges();
  const changed = changes?.map(change => change.path) ?? null;
  const exactPR = process.env.GITHUB_EVENT_NAME === "pull_request" && process.env.CI_PR_BASE_SHA && process.env.CI_PR_HEAD_SHA;
  const promptRisk = exactPR && changed?.some(path => prose.test(path) && !isCode(path)) && mayLoadProseAsPrompt(changed);
  const areas = changed === null || promptRisk ? allAreas(true) : selectAreas(changed);
  if (changed === null) {
    console.log("No usable base ref: every area is in scope.");
  } else {
    console.log(`${changed.filter((file) => file.trim()).length} changed path(s):`);
    for (const name of AREA_NAMES) {
      console.log(`  ${name}=${areas[name]}`);
    }
  }
  const outputPath = process.env.GITHUB_OUTPUT;
  const lifecycle = exactPR ? selectRuntimeLifecycle(changes, promptRisk) : "run";
  const lines = [...AREA_NAMES.map((name) => `${name}=${areas[name]}`), `runtime_lifecycle=${lifecycle}`].join("\n");
  if (outputPath) {
    appendFileSync(outputPath, `${lines}\n`);
  } else {
    console.log(lines);
  }
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  main();
}

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createConsoleExperiments } from "../lib/console-experiments.mjs";
import { behavior, discoverySession, localDiscoveryModel } from "./fixtures/discovery.mjs";

test("natural-language native Pi review saves a scoped dataset only after the operator accepts", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "native-case-curation-")));
  t.after(() => rm(root, {recursive:true, force:true}));
  const agentDir = join(root, "agent"), cwd = join(root, "work"), foreign = join(root, "other");
  await Promise.all([mkdir(agentDir), mkdir(cwd), mkdir(foreign)]);
  const seed = await discoverySession(agentDir, {workspace:cwd, retainedInputs:true});
  const outOfScope = await discoverySession(agentDir, {workspace:foreign, issue:"#61"});
  const before = await readFile(seed.manager.getSessionFile(), "utf8");
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  });
  const console = await createConsoleExperiments(agentDir);
  t.after(() => console.close());
  const collections = () => console.dispatch({op:"collections"});
  const tool = (operation, input = {}) => ({name:"review_native_cases", arguments:JSON.stringify({operation, input})});
  const instruction = `${behavior} in this workspace. Inspect the case, propose a development split and show me the draft before saving.`;
  let step = 0, draftId, version;
  const {runtime, requests} = await localDiscoveryModel(t, agentDir, async body => {
    const last = body.messages.at(-1).content;
    const content = typeof last === "string" ? last : last.map(item => item.text).join("");
    switch (++step) {
      case 1:
        assert.equal(content, instruction);
        return tool("start", {definition:{behavior}, filters:{workspace:foreign}});
      case 2: return tool("page", {id:JSON.parse(content).id});
      case 3: {
        const page = JSON.parse(content);
        if (page.status === "running") { step--; return tool("page", {id:page.id}); }
        assert.deepEqual(page.candidates.map(row => row.reference.source.sessionId), [seed.manager.getSessionId()]);
        return tool("inspect", {reference:page.candidates[0].reference, filters:{}});
      }
      case 4:
        return tool("review", {name:"Verification behavior", reviewer:"Fixture operator", cases:[{reference:JSON.parse(content).reference,
          filters:{}, label:"positive", intervention:"unknown", split:"train", expected:"Deliver when required checks pass."}]});
      case 5:
        draftId = JSON.parse(content).id;
        assert.ok(draftId);
        assert.deepEqual(await collections(), []);
        return "The reviewed draft is ready for your decision.";
      case 6:
      case 8: return tool("save", {id:draftId, confirmed:true});
      case 7:
        assert.deepEqual(JSON.parse(content), {saved:false});
        assert.deepEqual(await collections(), []);
        return "I left the draft unsaved.";
      case 9:
        assert.equal(JSON.parse(content).saved, true);
        version = JSON.parse(content).version;
        return "I saved the confirmed dataset version.";
      default: throw Error(`Unexpected fixture request ${step}`);
    }
  });
  const settings = SettingsManager.inMemory({retry:{enabled:false}, compaction:{enabled:false}});
  settings.setProjectTrusted?.(true);
  const loader = new DefaultResourceLoader({cwd, agentDir, settingsManager:settings, noExtensions:true, noSkills:true, noContextFiles:true,
    additionalExtensionPaths:[fileURLToPath(new URL("../extensions/case-discovery/index.ts", import.meta.url))]});
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  assert.equal(loader.getExtensions().extensions.length, 1);
  const {session} = await createAgentSession({cwd, agentDir, settingsManager:settings, resourceLoader:loader, modelRuntime:runtime,
    sessionManager:SessionManager.inMemory(cwd), model:runtime.getModel("fixture", "local"), tools:["review_native_cases"]});
  t.after(() => session.dispose());
  const dialogs = [];
  const errors = [];
  let confirmed = false;
  await session.bindExtensions({onError:error => errors.push(error), uiContext:{
    async editor(title, contents) { dialogs.push({title, contents}); return contents; },
    async confirm(title) { dialogs.push({title}); return confirmed; },
  }});
  await session.prompt(instruction);
  assert.equal(session.getLastAssistantText(), "The reviewed draft is ready for your decision.", JSON.stringify({step, errors, messages:session.messages}));
  await session.prompt("Save the reviewed version. I will answer the confirmation dialog.");
  assert.equal(session.getLastAssistantText(), "I left the draft unsaved.");
  confirmed = true;
  await session.prompt("Try saving that reviewed draft again. I will confirm it this time.");
  assert.equal(session.getLastAssistantText(), "I saved the confirmed dataset version.");
  assert.match(dialogs[0].contents, /scorer-only[\s\S]*SCORER_ONLY/);
  assert.match(dialogs[1].contents, new RegExp(`Replay ${seed.first.result} at`));
  assert.doesNotMatch(JSON.stringify(requests), new RegExp(`SCORER_ONLY|All 6 checks|${outOfScope.manager.getSessionId()}`));
  assert.equal(await readFile(seed.manager.getSessionFile(), "utf8"), before);
  const reopened = await console.dispatch({op:"collection", version});
  assert.equal(reopened.dataset.cases[0].source.entryId, seed.first.result);
  assert.equal(reopened.dataset.cases[0].source.cutoff, new Date(seed.manager.getEntry(seed.first.result).timestamp).toISOString());
});

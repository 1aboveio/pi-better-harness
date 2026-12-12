import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { makeEnv, spawnDaemon } from "../../pi-better-server/test/helpers.ts";
import registerPromptTools from "../lib/prompt-tools.mjs";
import { createSettingsRegistry } from "../extensions/settings/registry.ts";
import { chooseHarnessSetting } from "../extensions/settings/page.ts";

test("Agents and Prompts open the local editors and save scoped model and effort as personal defaults", async t => {
  const env = makeEnv();
  Object.assign(process.env, env.vars, {BROWSER:"none", PI_HARNESS_WEB_UI:"0"});
  const events = new EventEmitter(), hooks = new EventEmitter();
  const pi = {events:{ emit:(...args) => events.emit(...args), on(name, fn) {
    events.on(name, fn);
    return () => events.off(name, fn);
  } }, on:(...args) => hooks.on(...args), registerCommand() {}};
  const registry = createSettingsRegistry(pi);
  registerPromptTools(pi);
  const shutdown = () => Promise.all(hooks.listeners("session_shutdown").map(fn => fn()));
  t.after(shutdown);
  registry.refresh();
  assert.deepEqual(registry.list().map(x => x.id), []);
  process.env.PI_HARNESS_WEB_UI = "1";
  registry.refresh();
  const links = registry.list();
  const urls = [];
  let menu;
  const theme = {fg:(_key, text) => text, bold:text => text, inverse:text => text};
  const ctx = {getSystemPrompt:() => "", cwd:env.cwd, scopedModels:[{model:{provider:"local", id:"reviewer"}}],
    modelRegistry:{getAvailable:() => [{provider:"other", id:"model"}]}, ui:{
      custom:build => new Promise(resolve => { menu = build({}, theme, {}, resolve); }),
      notify:line => urls.push(new URL(line))
    }};
  async function enter(tabKey, label) {
    const selection = chooseHarnessSetting(ctx, links, "link:catalog-web");
    if (tabKey) menu.handleInput(tabKey);
    assert.match(menu.render(100).join("\n"), new RegExp("> " + label + "\\s+Browser"));
    menu.handleInput("\r");
    const id = await selection;
    await links.find(link => "link:" + link.id === id).open(ctx);
    return urls.at(-1);
  }
  const prompt = await enter("\x1b[C", "Manage prompts");
  assert.equal(prompt.pathname, "/prompts/edit");
  assert.match(await (await fetch(prompt)).text(), /Prompt manager/);
  const api = async (action, fields) => {
    const response = await fetch(prompt.origin + "/api", {method:"POST",
      headers:{origin:prompt.origin, authorization:"Bearer " + prompt.hash.slice(1), "content-type":"application/json"},
      body:JSON.stringify({action, ...fields})});
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    return result.result;
  };
  assert.ok(!links.some(link => link.id === "prompt-manager"));
  assert.deepEqual((await api("codex_template_catalog")).connection, {connected:false});
  await Promise.all([api("set_prompt_connection", {enabled:true}), api("set_prompt_connection", {enabled:true})]);
  const connected = await api("codex_template_catalog");
  assert.deepEqual(connected.connection, {connected:true});
  assert.equal(connected.sessions.length, 1);
  await api("set_prompt_connection", {enabled:false});
  assert.deepEqual((await api("codex_template_catalog")).sessions, []);
  await assert.rejects(api("save_personal_defaults", {}), /Open the agent editor/);
  const agents = await enter(undefined, "Edit agent defaults");
  assert.equal(agents.pathname, "/catalog");
  assert.equal(agents.origin, prompt.origin);
  const inventory = () => api("host_inventory", {inventory:"catalog"});
  assert.equal((await inventory()).needsServer, true);
  const {child} = await spawnDaemon(env);
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const {editor, rows} = await inventory();
  assert.deepEqual(editor.models, ["local/reviewer"]);
  const standaloneRoute = await fetch(agents.origin + "/api/role-defaults", {
    headers: {authorization: "Bearer " + agents.hash.slice(1)},
  });
  assert.equal(standaloneRoute.status, 403);
  const id = "role.reviewer";
  assert.ok(rows.some(row => row.id === id));
  const save = (preferences, revision = editor.revision) => api("save_personal_defaults", {id, revision, preferences});
  await assert.rejects(save({skills:[]}), /Invalid personal/);
  await assert.rejects(save({model:"other/model"}), /Invalid personal/);
  await save({model:"local/reviewer", effort:"high"});
  await assert.rejects(save({effort:"low"}), /catalog-conflict/);
  const updated = await inventory();
  assert.deepEqual(updated.rows.find(row => row.id === id).savedSettings, {model:"local/reviewer", effort:"high"});
  await save({effort:null}, updated.editor.revision);
  const config = JSON.parse(await readFile(join(env.agentDir, "agents", "settings.json"), "utf8"));
  assert.deepEqual(config.defaults[id], {model:"local/reviewer", effort:null});
  await shutdown();
  await assert.rejects(fetch(agents));
});

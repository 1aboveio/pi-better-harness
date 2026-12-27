import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { makeEnv, spawnDaemon } from "../../pi-better-server/test/helpers.ts";
import { saveAgentSessionDefaults } from "../../pi-better-subagents/agent-session-settings.ts";
import { loadCatalog } from "../../pi-better-subagents/catalog-store.ts";
import { startPromptWeb } from "../lib/prompt-web.mjs";

test("standalone role defaults share user catalog preferences with Pi and Supervisor Settings", {timeout: 45_000}, async t => {
  const flag = "PI_BETTER_HARNESS_ENABLE_SUPERVISOR";
  const previous = process.env[flag];
  process.env[flag] = "1";
  t.after(() => { if (previous === undefined) delete process.env[flag]; else process.env[flag] = previous; });
  process.env.PI_HARNESS_WEB_UI = "1";
  const { agentDir, cwd, ...env } = makeEnv();
  const model = "fixture-role/choice";
  const reviewer = "role.reviewer";
  const supervisor = "role.supervisor";
  const customRole = "role.custom";
  const rolesDir = join(agentDir, "agents", "roles");
  const customPath = join(rolesDir, `${customRole}.md`);
  const settingsPath = join(agentDir, "agents", "settings.json");
  const customDefinition = `---
schema: pi-agent/v1
kind: role
id: ${customRole}
name: Custom
description: A personal role.
defaults:
  model: original/default
  effort: low
---
Personal instructions.
`;
  mkdirSync(rolesDir, {recursive: true});
  writeFileSync(customPath, customDefinition);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({providers: {"fixture-role": {
    baseUrl: "http://127.0.0.1:1", api: "openai-completions", apiKey: "fixture-token", models: [{id: "choice"}],
  }}}));
  const location = {userRoot: agentDir, cwd, projectTrusted: false};
  const saveFromPi = (id, preferences) => {
    const result = saveAgentSessionDefaults(loadCatalog(location), id, {[id]: preferences}, location);
    assert.ok(result.ok, JSON.stringify(result.diagnostics));
  };
  saveFromPi(reviewer, {effort: "high"});

  const {child} = await spawnDaemon({agentDir, cwd, ...env});
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  const web = await startPromptWeb(agentDir);
  t.after(() => web.close());
  const origin = new URL(web.url).origin;
  const path = "/api/role-defaults";
  const authorization = `Bearer ${web.token}`;
  const send = (method, route, body, headers = {origin, authorization}) => fetch(origin + route, {
    method, headers: {...(body === undefined ? {} : {"content-type": "application/json"}), ...headers},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = async response => {
    const data = await response.json();
    assert.equal(response.status, 200, data.error);
    return data.result;
  };
  const read = async () => result(await send("GET", path, undefined, {authorization}));
  const write = (id, revision, preferences) => send("PUT", path, {id, revision, preferences});
  const legacy = async (action, fields) => result(await send("POST", "/api", {action, ...fields}));
  const row = (view, id) => view.roles.find(entry => entry.id === id);
  const persisted = () => JSON.parse(readFileSync(settingsPath, "utf8")).defaults;

  assert.equal((await send("GET", path, undefined, {})).status, 403);
  assert.equal((await send("GET", path, undefined, {authorization, origin: "http://example.invalid"})).status, 403);
  assert.equal((await send("PUT", path, {}, {authorization})).status, 403);
  assert.equal((await send("PUT", path, {}, {origin})).status, 403);
  const first = await read();
  assert.deepEqual(first.roles.map(entry => entry.id), [...loadCatalog(location).roles.keys()]);
  assert.ok(first.editor.models.includes(model));
  assert.equal(row(first, customRole).fields.model.value, "original/default");
  assert.equal(row(first, reviewer).fields.effort.value, "high");

  assert.equal((await write("agent.custom", first.editor.revision, {model})).status, 400);
  assert.equal((await write("role.unknown", first.editor.revision, {model})).status, 400);
  assert.equal((await write(reviewer, first.editor.revision, {model: "unavailable/model"})).status, 400);
  assert.equal((await write(reviewer, first.editor.revision, {model, effort: "low"})).status, 400);
  assert.deepEqual(persisted(), {[reviewer]: {effort: "high"}});

  assert.equal(await result(await write(reviewer, first.editor.revision, {model})), true);
  const stale = await write(supervisor, first.editor.revision, {model});
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /catalog-conflict/);
  assert.deepEqual(loadCatalog(location).savedSettings[reviewer], {model, effort: "high"});
  const second = await read();
  assert.equal(row(second, reviewer).fields.model.value, model);
  assert.equal(await result(await write(customRole, second.editor.revision, {model: null})), true);
  const third = await read();
  assert.equal(row(third, customRole).fields.model.value, null);
  assert.deepEqual(persisted()[customRole], {model: null});
  assert.equal(readFileSync(customPath, "utf8"), customDefinition);

  saveFromPi(supervisor, {bundled: true, effort: "low"});
  const beforeSupervisor = await read();
  assert.equal(await result(await write(supervisor, beforeSupervisor.editor.revision, {model})), true);
  const {catalog} = await legacy("supervisor_settings", {op: "read"});
  assert.equal(catalog.row.fields.model.value, model);
  assert.equal(catalog.row.fields.effort.value, "low");
  assert.equal(catalog.modelAvailable, true);
  assert.deepEqual(persisted()[supervisor], {bundled: true, model, effort: "low"});
  assert.equal(await legacy("supervisor_catalog", {op: "preferences", revision: catalog.editor.revision, preferences: {model: null}}), true);
  const afterLegacy = await read();
  assert.equal(row(afterLegacy, supervisor).fields.model.value, null);
  assert.deepEqual(persisted()[supervisor], {bundled: true, model: null, effort: "low"});
});

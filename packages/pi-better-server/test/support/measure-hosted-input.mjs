import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { arch, cpus, hostname, release, totalmem } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../../src/client.ts';
import { sourceProvenance } from '../../scripts/source-provenance.mjs';
import { waitFor } from '../helpers.ts';
import { hostedNativeTarget } from './hosted-native-target.mjs';
import { durablePhases, durableToolDelta, runDurableKv } from './hosted-durable-kv.mjs';
import { assertPrefix, requestDigests } from '../../../../scripts/performance/kv-prefix.mjs';

const workspace = fileURLToPath(new URL('../../../..', import.meta.url));
const [enginePath, modelPath, scale = '1', mode, goalControl, ...extra] = process.argv.slice(2);
const goalWorkload = mode === 'goal';
const durableWorkload = mode === 'durable';
// The pinned stories260K vocabulary has 512 tokens. Leave several visible one-byte pieces
// available to the model at each turn. llama.cpp accepts false as a hard exclusion alongside tools.
const goalVisiblePieces = new Set([411, 418, 431, 444, 445, 447, 451, 457, 475, 477, 483]);
const goalLogitBias = goalWorkload || durableWorkload ? Array.from({ length: 512 }, (_, id) => [id, false])
  .filter(([id]) => !goalVisiblePieces.has(id)) : undefined;
const control = goalWorkload || durableWorkload ? goalControl : mode;
assert.ok(enginePath && modelPath && ['1', '16'].includes(scale) && [undefined, 'no-cache', 'prefix-drift'].includes(control) &&
  (goalWorkload || durableWorkload || goalControl === undefined) && (!durableWorkload || scale === '1') && extra.length === 0,
  'Usage: node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs LLAMA_SERVER STORIES260K_GGUF [1|16] [goal|durable] [no-cache|prefix-drift]');
assert.ok(['darwin', 'linux'].includes(process.platform), 'This fixture uses Unix sockets and ps');
const sha = data => createHash('sha256').update(data).digest('hex');
const digest = value => sha(JSON.stringify(value));
const model = resolve(modelPath), engine = resolve(enginePath);
const modelSha = sha(readFileSync(model));
assert.equal(modelSha, '270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d', 'Expected the verified stories260K.gguf');
const engineSha = sha(readFileSync(engine));
if (durableWorkload) {
  assert.equal(engineSha, '906854725021c9ac908ac7c5e0b53774c7583aded216f5f4f870602592f0b8e2', 'Expected the calibrated local Ollama llama-server build');
  assert.ok(process.env.PI_SERVER_TEST_BASE && process.env.PI_HOSTED_KV_REQUESTS && process.env.NODE_PATH,
    'Durable requires private PI_SERVER_TEST_BASE, PI_HOSTED_KV_REQUESTS and the optional SDK NODE_PATH');
}

const context = 32768, modelId = 'hosted-fixture', provider = 'hosted-local';
const modelRef = { provider, modelId };
const phases = goalWorkload ? ['cold', 'ordinary', 'goal-start', 'background-wake', 'paused', 'resumed', 'reconnected']
  : durableWorkload ? durablePhases.map(phase => phase.id) : ['cold', 'ordinary', 'restarted'];
const goalExtension = new URL('./hosted-prefix-goal.mjs', import.meta.url);
const targetPath = process.env.PI_HOSTED_NATIVE_TARGET;
const targetRevision = process.env.PI_HOSTED_NATIVE_REVISION;
assert.equal(Boolean(targetPath), Boolean(targetRevision), 'Set both PI_HOSTED_NATIVE_TARGET and PI_HOSTED_NATIVE_REVISION');
const target = targetPath ? hostedNativeTarget(workspace, targetPath, targetRevision) : undefined;
assert.ok(!durableWorkload || !target, 'Durable requires this source daemon');
const runtimeRoot = target?.root ?? workspace;
const rows = [], turns = [];
const report = {
  workload: goalWorkload ? 'hosted-goal-prefix/2' : durableWorkload ? 'hosted-durable-kv/1' : 'hosted-input/1',
  host: target ? 'source-archive-daemon' : 'source-daemon', executor: durableWorkload ? 'pi-durable' : 'native', target,
  trial: { id: randomUUID(), startedAt: Date.now(), runner: sha(hostname()) },
  unrelatedSessions: Number(scale), cacheEnabled: control !== 'no-cache', control: control ?? null, phases,
  measurement: 'incomplete',
  tooling: { driverSha256: sha(readFileSync(new URL(import.meta.url))),
    nodeSha256: sha(readFileSync(process.execPath)),
    ...(goalWorkload && { extensionSha256: sha(readFileSync(goalExtension)) }),
    ...(durableWorkload && { durableSdk: '1.12.0', workloadSha256: sha(readFileSync(new URL('./hosted-durable-kv.mjs', import.meta.url))) }),
    sdk: target?.sdk ?? JSON.parse(readFileSync(join(workspace, 'node_modules/@earendil-works/pi-coding-agent/package.json'))).version },
  source: sourceProvenance(workspace), lockSha256: sha(readFileSync(join(workspace, 'package-lock.json'))),
  machine: { platform: process.platform, arch: arch(), release: release(), node: process.version,
    cpu: cpus()[0]?.model, cpus: cpus().length, memoryBytes: totalmem() },
  inference: { modelSha256: modelSha, executableSha256: engineSha,
    ...(goalLogitBias && { generation: { allowedTokenIds: [...goalVisiblePieces], logitBiasSha256: digest(goalLogitBias) } }) },
  requests: rows, turns, starts: { daemon: 0, engine: 0 },
};
if (durableWorkload) report.eligibility = { planned: durablePhases, configurationChanges: 0, compactions: 0,
  toolDispatch: 'fixture-directed tool delta after real engine text; engine usage forwarded unchanged' };

// The socket needs a short path and Pi includes the workspace path in the provider prompt.
// Reserve the same private directory for each serial trial and refuse stale or concurrent state.
const base = realpathSync(process.env.PI_SERVER_TEST_BASE ?? '/tmp');
const requestsFile = durableWorkload && resolve(process.env.PI_HOSTED_KV_REQUESTS);
if (requestsFile) {
  const evidenceDir = realpathSync(dirname(requestsFile));
  assert.ok(evidenceDir.startsWith(base + sep) || evidenceDir === base,
    'Durable request evidence must be inside the private test base');
  writeFileSync(requestsFile, '', { mode: 0o600, flag: 'wx' });
}
const root = join(base, durableWorkload ? 'pbs-durable-kv-v1' : 'pbs-hosted-v1');
mkdirSync(root, { mode: 0o700 });
const agent = join(root, 'agent'), serverDir = join(root, 'srv'), cwd = join(root, 'workspace');
const proxyKey = randomUUID(), engineKey = randomUUID();
const environment = { PATH: process.env.PATH, HOME: root, TMPDIR: root, TMP: root, TEMP: root };
const children = [], clients = new Set(), listeners = [];
const watchdog = new AbortController();
const stopOnSignal = () => watchdog.abort(new Error('Fixture interrupted'));
process.on('SIGINT', stopOnSignal);
process.on('SIGTERM', stopOnSignal);
const timer = setTimeout(() => watchdog.abort(new Error('90-second fixture deadline exceeded')), 90_000);

function within(promise, label, ms = 25_000) {
  const signal = AbortSignal.any([watchdog.signal, AbortSignal.timeout(ms)]);
  return new Promise((done, fail) => {
    const aborted = () => fail(new Error(`${label}: ${signal.reason.message}`));
    promise.then(done, fail).finally(() => signal.removeEventListener('abort', aborted));
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
  });
}

function start(kind, executable, args, env, readyPattern) {
  const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let tail = '';
  const exited = new Promise(done => {
    child.once('exit', (code, signal) => done({ code, signal }));
    child.once('error', error => done({ error: error.message }));
  });
  const ready = new Promise((done, fail) => {
    child.stderr.setEncoding('utf8').on('data', chunk => {
      tail = (tail + chunk).slice(-3000);
      if (readyPattern.test(tail)) done();
    });
    exited.then(value => fail(new Error(`${kind} exited during startup ${JSON.stringify(value)}\n${tail}`)));
  });
  const entry = { kind, child, exited, ready, stderr: () => tail };
  children.push(entry);
  report.starts[kind]++;
  return entry;
}

async function stop(entry) {
  if (entry.stopped) return entry.result;
  entry.child.kill('SIGTERM');
  const kill = setTimeout(() => entry.child.kill('SIGKILL'), 5_000);
  try {
    entry.result = await entry.exited;
    entry.stopped = true;
    return entry.result;
  } finally { clearTimeout(kill); }
}

const listen = async listener => {
  listeners.push(listener);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return listener.address().port;
};
const close = listener => new Promise((done, fail) => {
  listener.close(error => error ? fail(error) : done());
  listener.closeAllConnections?.();
});
const text = content => typeof content === 'string' ? content : content?.filter(part => part.type === 'text').map(part => part.text).join('');
const fixtureText = ' The small ship went to the island. Then the team ran the tests and read the logs.\n';
const messages = [fixtureText.repeat(goalWorkload ? 410 : durableWorkload ? 460 : 500), 'Hosted fixture ordinary steer.', 'Hosted fixture prompt after restart.'];

async function run() {
  mkdirSync(agent);
  mkdirSync(cwd);
  const reservation = createServer();
  const enginePort = await listen(reservation);
  await close(reservation);
  const engineUrl = `http://127.0.0.1:${enginePort}`;
  const engineArgs = ['--alias', modelId, '--ctx-size', String(context), '--override-kv', `llama.context_length=int:${context}`,
    '--parallel', '1', '--n-gpu-layers', '0', '--device', 'none', '--threads', '4', '--threads-batch', '4', '--threads-http', '2',
    '--cache-ram', '0', '--no-context-shift', '--chat-template', 'chatml', '--temp', '0', '--seed', '1', '--no-webui',
    control === 'no-cache' ? '--no-cache-prompt' : '--cache-prompt'];
  report.inference.args = engineArgs;
  const runner = start('engine', engine, ['--model', model, '--host', '127.0.0.1', '--port', String(enginePort), ...engineArgs],
    { ...environment, LLAMA_API_KEY: engineKey }, /listening on http:\/\/127\.0\.0\.1:/);
  await within(runner.ready, 'inference startup', 12_000);
  const headers = { authorization: `Bearer ${engineKey}`, 'content-type': 'application/json' };
  const engineFetch = (path, options) => fetch(engineUrl + path, {
    headers, signal: AbortSignal.any([watchdog.signal, AbortSignal.timeout(20_000)]), ...options,
  });
  const assertEngine = async phase => {
    assert.equal(runner.child.exitCode, null, 'the inference process exited');
    assert.equal(runner.child.signalCode, null, 'the inference process was interrupted');
    const slots = await engineFetch('/slots');
    assert.equal(slots.status, 200, 'inference slots endpoint');
    const ids = (await slots.json()).map(({ id, n_ctx }) => ({ id, context: n_ctx }));
    assert.deepEqual(ids, [{ id: 0, context }]);
    if (durableWorkload) (report.inference.slotObservations ??= []).push({ phase, enginePid: runner.child.pid, slots: ids });
    return ids;
  };
  report.inference.slots = await assertEngine('startup');

  const actualRequests = [];
  const proxy = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${proxyKey}`) {
      res.writeHead(404).end();
      return;
    }
    const started = performance.now(), row = { ordinal: rows.length + 1, phase: phases[rows.length], cold: rows.length === 0 };
    rows.push(row);
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const wire = JSON.parse(Buffer.concat(chunks));
      const { messages: input, tools, ...settings } = wire;
      row.settingsSha256 = digest(settings);
      row.tools = tools.map(tool => ({ name: tool.function.name, sha256: digest(tool) }));
      row.prefix = input.map(message => ({ role: message.role, sha256: digest(message) }));
      row.userInputs = input.filter(message => message.role === 'user').map(message => sha(text(message.content)));
      if (durableWorkload) {
        assert.ok(row.phase && wire.stream && wire.stream_options?.include_usage && req.headers['x-session-affinity'], 'missing planned request, SSE usage or provider affinity');
        assert.equal(wire.model, modelId, 'unexpected hosted provider model');
        assert.equal(wire.max_tokens, 1, 'unexpected hosted provider token budget');
        assert.ok(['ask', 'gate'].every(name => row.tools.some(tool => tool.name === name)), 'fixture tools are absent');
        assert.ok(['system', 'developer'].includes(input[0].role) && text(input[0].content).includes('This is a synthetic Durable hosted-session fixture.'),
          'expected the original Durable system instructions');
        assert.ok(input.slice(1).every(message => ['user', 'assistant', 'tool'].includes(message.role)), 'unexpected instructions appended to history');
        row.hostedRequestSha256 = digest(wire);
        row.toolReturns = input.filter(message => message.role === 'tool').map(message => ({ callId: message.tool_call_id, sha256: sha(text(message.content)) }));
      }
      if (goalWorkload) {
        const newMessages = input.slice(rows[row.ordinal - 2]?.prefix?.length ?? 0);
        row.goalGuidance = newMessages.flatMap(message => {
          const content = text(message.content);
          if (content?.startsWith('Pi Better Goal is paused')) return ['paused'];
          if (content?.startsWith('Pi Better Goal is active.') || content?.startsWith('Pi Better Goal active objective:')) return ['active'];
          return [];
        });
      }
      if (control === 'prefix-drift' && row.ordinal === 2) {
        // Rewrite the tail of the long, already cached user message, after >95% of the input.
        const earlier = input.find(message => message.role === 'user');
        const earlierText = text(earlier.content);
        row.originalPrefix = row.prefix;
        if (typeof earlier.content === 'string') earlier.content += ' Drift.';
        else earlier.content[0].text += ' Drift.';
        row.prefix = input.map(message => ({ role: message.role, sha256: digest(message) }));
        if (durableWorkload) row.userInputs[0] = sha(earlierText + ' Drift.');
      }
      const body = { ...settings, messages: input, tools, timings_per_token: true, ...(goalLogitBias && { logit_bias: goalLogitBias }) };
      if (durableWorkload) {
        const affinitySha256 = sha(req.headers['x-session-affinity']);
        const capture = { body, headers: { 'x-session-affinity': affinitySha256 } };
        row.actualRequest = requestDigests(capture);
        actualRequests.push(capture);
        appendFileSync(requestsFile, `${JSON.stringify({ ordinal: row.ordinal, phase: row.phase, affinitySha256, body })}\n`);
      }
      const response = await engineFetch(req.url, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.status, 200, `inference HTTP ${response.status}`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let buffered = '', generated = '', done = false;
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffered += chunk;
        const lines = buffered.split('\n');
        buffered = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          if (line === 'data: [DONE]') {
            done = true;
            if (durableWorkload) res.write('data: [DONE]\n\n');
            continue;
          }
          const event = JSON.parse(line.slice(6));
          assert.notEqual(event.truncated, true, 'inference reported a truncated prompt');
          const delta = event.choices?.[0]?.delta?.content;
          if (delta) {
            row.providerFirstTokenMs ??= performance.now() - started;
            generated += delta;
          }
          if (event.usage) {
            const { cache_n: cached, prompt_n: evaluated, prompt_ms: prefillMs } = event.timings;
            const { prompt_tokens: total, completion_tokens: output } = event.usage;
            row.usage = { cached, evaluated, total, output, prefillMs, reuse: cached / total };
            if (durableWorkload) {
              assert.ok(event.system_fingerprint, 'inference fingerprint is missing');
              assert.equal(event.system_fingerprint, report.inference.fingerprint ?? event.system_fingerprint, 'inference fingerprint changed');
            }
            report.inference.fingerprint = event.system_fingerprint;
            assert.equal(cached, event.usage.prompt_tokens_details.cached_tokens, 'inference cache counters disagree');
          }
          if (durableWorkload) {
            const frames = durableToolDelta(row.phase, event);
            if (frames) {
              assert.equal(row.fixtureToolFrame, undefined, 'duplicate tool dispatch in one request');
              row.fixtureToolFrame = frames[0].choices[0].delta.tool_calls[0];
              for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
            } else res.write(`${line}\n\n`);
          }
        }
        if (!durableWorkload) res.write(chunk);
      }
      assert.ok(done && !buffered, 'incomplete inference SSE');
      row.generatedSha256 = sha(generated);
      res.end();
    } catch (error) {
      row.error = error.message;
      if (!res.headersSent) res.writeHead(502).end('Hosted fixture inference failed');
      else res.destroy();
    }
  });
  proxy.requestTimeout = 20_000;
  proxy.headersTimeout = 5_000;
  const port = await listen(proxy);
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { [provider]: {
    api: 'openai-completions', apiKey: proxyKey, baseUrl: `http://127.0.0.1:${port}/v1`,
    models: [{ id: modelId, name: modelId, contextWindow: context, maxTokens: 1,
      compat: { maxTokensField: 'max_tokens', supportsUsageInStreaming: true,
        ...(durableWorkload && { sendSessionAffinityHeaders: true }) } }],
  } } }), { mode: 0o600 });
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: provider, defaultModel: modelId,
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: { enabled: false } }));
  writeFileSync(join(agent, 'SYSTEM.md'), `This is a synthetic ${durableWorkload ? 'Durable' : 'native'} hosted-session fixture. Reply briefly.\n`);
  if (goalWorkload) {
    mkdirSync(join(agent, 'extensions'));
    writeFileSync(join(agent, 'extensions', 'hosted-prefix.ts'), `
      import fixture from ${JSON.stringify(fileURLToPath(goalExtension))};
      import background from ${JSON.stringify(join(runtimeRoot, 'packages/pi-better-background-tasks/src/index.ts'))};
      import goal from ${JSON.stringify(join(runtimeRoot, 'packages/pi-better-goal/src/index.ts'))};
      export default pi => fixture(pi, background, goal);
    `);
  }
  if (durableWorkload) {
    mkdirSync(join(agent, 'extensions'));
    writeFileSync(join(agent, 'extensions', 'hosted-kv-tools.ts'), `export { registerFixtureTools as default } from ${
      JSON.stringify(fileURLToPath(new URL('../fixtures/agent/extensions/fake.ts', import.meta.url)))};\n`);
  }

  let daemon;
  const startDaemon = async () => {
    const at = performance.now();
    daemon = start('daemon', process.execPath, [target?.daemon ?? fileURLToPath(new URL('./owned-daemon.ts', import.meta.url))],
      { ...environment, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: serverDir, PI_BETTER_SERVER_ENABLE_REMOTE: '1',
        ...(durableWorkload && { NODE_PATH: process.env.NODE_PATH, PI_SERVER_TEST_BASE: base,
          ...(process.env.PI_HOSTED_KV_SOCKET_PRELOAD && { NODE_OPTIONS: `--import=${process.env.PI_HOSTED_KV_SOCKET_PRELOAD}` }),
          PI_FAKE_GATE_DIR: cwd, PI_FAKE_LOG: join(cwd, 'hosted-kv'), PI_FAKE_INPUT_LEDGER: '1' }) }, /\[owned-daemon\] listening on/);
    await within(daemon.ready, 'daemon startup', 15_000);
    (report.daemonStartupMs ??= []).push(performance.now() - at);
  };
  const connect = async () => {
    const client = await DaemonClient.connect(join(serverDir, 'pi-server.sock'), { signal: AbortSignal.timeout(5_000) });
    clients.add(client);
    return client;
  };
  const rpc = (client, command) => within(client.call(command), command.type);
  if (durableWorkload) {
    const crashDaemon = async () => {
      assert.ok(daemon.child.kill('SIGKILL'), 'failed to kill the first daemon');
      const result = await within(daemon.exited, 'crashed daemon exit');
      daemon.stopped = true;
      daemon.result = result;
      assert.deepEqual(result, { code: null, signal: 'SIGKILL' });
      daemon.expectedExit = { code: null, signal: 'SIGKILL' };
    };
    await runDurableKv({ startDaemon, crashDaemon, connect, rpc, within, rows, report, cwd, serverDir, modelRef,
      firstPrompt: messages[0], sha, assertEngine });
    assert.deepEqual(report.starts, { daemon: 2, engine: 1 });
    for (const [index, row] of rows.entries()) {
      if (!index) continue;
      // Evaluate every request before failing so the report identifies exactly which invariant broke.
      try {
        assertPrefix(actualRequests[index - 1], actualRequests[index], row.phase);
        row.actualPrefixStable = true;
      } catch (error) { row.actualPrefixError = error.message; }
    }
    return validateRequests();
  }
  const create = async client => (await rpc(client, { type: 'create_session', cwd, model: modelRef })).sessionId;
  const getHistory = async (client, sessionId) => (await rpc(client, { type: 'get_messages', sessionId })).data.messages;
  const resources = () => Object.fromEntries(Object.entries({ daemon, engine: runner }).map(([kind, entry]) => {
    const [cpuTime, rssKiB] = execFileSync('ps', ['-p', String(entry.child.pid), '-o', 'time=,rss='],
      { encoding: 'utf8', timeout: 2000 }).trim().split(/\s+/);
    return [kind, { cpuTime, rssKiB: Number(rssKiB) }];
  }));

  await startDaemon();
  let owner = await connect();
  const sessionId = await create(owner);
  const peers = [], peerEvents = [];
  for (let i = 0; i < Number(scale); i++) {
    const client = await connect();
    client.onEvent(({ event }) => peerEvents.push(event.type));
    peers.push({ client, id: await create(client) });
  }
  peerEvents.length = 0;
  assert.equal(rows.length, 0, 'peer setup issued an inference request');

  const measureTurn = async (phase, trigger) => {
    const index = rows.length;
    assert.equal(phase, phases[index], 'unexpected workload phase');
    const observation = { phase, before: resources(), events: {} };
    turns.push(observation);
    const at = performance.now();
    let generated = '';
    const unsubscribe = owner.onEvent(frame => {
      if (frame.sessionId !== sessionId) return;
      const { event } = frame;
      observation.events[event.type] = (observation.events[event.type] ?? 0) + 1;
      if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta' && event.assistantMessageEvent.delta) {
        observation.clientFirstTokenMs ??= performance.now() - at;
        generated += event.assistantMessageEvent.delta;
      }
      if (event.type === 'agent_settled') observation.settledMs = performance.now() - at;
    });
    try {
      const command = await trigger(observation, at);
      await within(waitFor('owner agent_settled', () => observation.settledMs !== undefined), 'turn completion');
      observation.after = resources();
      const history = await getHistory(owner, sessionId);
      const assistant = history.at(-1);
      assert.ok(rows[index] && !rows[index].error, rows[index]?.error ?? 'no provider request');
      assert.equal(rows.length, index + 1, 'exactly one provider request per submitted turn');
      if (!goalWorkload) {
        assert.deepEqual(rows[index].userInputs, messages.slice(0, index + 1).map(sha), 'provider received each synthetic input once and in order');
        assert.deepEqual(history.filter(message => message.role === 'user').map(message => sha(text(message.content))), rows[index].userInputs);
      }
      assert.equal(assistant.role, 'assistant');
      assert.ok(text(assistant.content) && Number.isFinite(observation.clientFirstTokenMs), 'no generated text reached the client');
      if (goalWorkload) assert.match(text(assistant.content), /^[A-Za-z0-9]$/, 'Goal fixture must generate one visible ASCII character');
      observation.assistantSha256 = sha(text(assistant.content));
      assert.equal(sha(generated), observation.assistantSha256, 'client output differs from hosted history');
      assert.equal(rows[index].generatedSha256, observation.assistantSha256, 'provider output differs from hosted history');
      if (command && observation.receipt.data?.disposition === 'started') {
        const evidence = await within(owner.getHostedInputReceipt(sessionId, command.messageId), 'hosted input evidence');
        assert.equal(evidence.messageId, command.messageId);
        for (const field of ['received', 'handedToPi', 'history', 'modelRequest']) assert.equal(evidence[field].status, 'confirmed', field);
        observation.inputEvidence = evidence;
      }
      observation.historyRoles = history.map(message => message.role);
      for (const field of ['input', 'cacheRead', 'cacheWrite', 'output']) assert.ok(Number.isSafeInteger(assistant.usage[field]), `missing persisted ${field}`);
      observation.usage = { input: assistant.usage.input, cacheRead: assistant.usage.cacheRead,
        cacheWrite: assistant.usage.cacheWrite, output: assistant.usage.output };
      return { command, receipt: observation.receipt, history };
    } finally { unsubscribe(); }
  };
  const prompt = (phase, message, type = 'prompt', disposition = 'started') => measureTurn(phase, async (observation, at) => {
    const command = { type, sessionId, messageId: `hosted-fixture-${phases.indexOf(phase)}`, message };
    Object.assign(observation, { type, messageId: command.messageId });
    const reply = await rpc(owner, command);
    observation.replyMs = performance.now() - at;
    observation.receipt = { success: reply.success, data: reply.data ?? null };
    assert.equal(reply.data?.disposition, disposition, `${phase} input disposition`);
    return command;
  });
  const entries = async () => (await rpc(owner, { type: 'get_entries', sessionId })).data.entries;
  const verifyGoalState = async (phase, expected) => {
    const latest = (await entries()).findLast(entry => entry.customType === 'pi-better-goal' && entry.data?.kind === 'set');
    const status = latest?.data.goal.status;
    (report.goalStates ??= {})[phase] = status;
    assert.equal(status, expected, `${phase} Goal status`);
  };
  const slash = async message => (await rpc(owner, { type: 'prompt', sessionId, message })).data?.disposition;
  if (goalWorkload) assert.equal(await slash('/goal settings auto-continue off'), 'handled');

  await prompt('cold', messages[0]);
  const ordinary = await prompt('ordinary', messages[1], 'steer');
  report.peerEvents = peerEvents;
  report.peerMessageCounts = await Promise.all(peers.map(async ({ client, id }) => (await getHistory(client, id)).length));
  assert.deepEqual(peerEvents, [], 'unrelated hosted subscribers received events');
  assert.deepEqual(report.peerMessageCounts, peers.map(() => 0), 'unrelated hosted transcript changed');
  const retry = async () => {
    const at = performance.now();
    const reply = await rpc(owner, { ...ordinary.command, retryOnly: true });
    const receipt = { success: reply.success, data: reply.data ?? null };
    (report.retries ??= []).push({ receipt, replyMs: performance.now() - at, requests: rows.length });
    assert.deepEqual(receipt, ordinary.receipt);
    assert.equal(rows.length, 2, 'retry reached the provider');
    assert.deepEqual(await getHistory(owner, sessionId), ordinary.history, 'retry changed hosted history');
  };
  owner.close();
  owner = await connect();
  await rpc(owner, { type: 'subscribe', sessionId });
  await retry();

  if (goalWorkload) {
    await prompt('goal-start', '/goal Inspect the offline Background result', 'prompt', 'handled');
    await verifyGoalState('goal-start', 'active');
    assert.equal(await slash('/hosted_prefix_background'), 'handled');
    const admissionPath = join(cwd, 'background-admission.json');
    await waitFor('Background tool returned admission', () => existsSync(admissionPath), 8_000);
    const admission = JSON.parse(readFileSync(admissionPath));
    report.background = { admission: admission.details, error: admission.error, content: admission.content };
    assert.ok(admission.details?.id && !admission.isError, 'Background launch did not admit a real job');
    assert.equal(admission.details.executionMode, 'managed', 'expected hosted Background execution through the daemon');
    await waitFor('Background job executed', () => existsSync(join(cwd, 'background-started')), 8_000);
    const beforeCompletion = rows.length;
    await measureTurn('background-wake', async () => writeFileSync(join(cwd, 'background-release'), '1'));
    const completions = (await entries()).filter(entry => entry.customType === 'background-completion-batch' && entry.type === 'custom_message');
    assert.equal(completions.length, 1, 'one persisted Background completion wake');
    assert.ok(text(completions[0].content)?.includes(admission.details.id), 'wake identifies the admitted task');
    assert.ok(rows[beforeCompletion].userInputs.includes(sha(text(completions[0].content))), 'provider did not receive the actual Background completion');
    report.background = { taskId: admission.details.id, executionMode: admission.details.executionMode,
      wakeSha256: sha(text(completions[0].content)), completionCount: completions.length };

    assert.equal(await slash('/goal pause'), 'handled');
    await verifyGoalState('pause-command', 'paused');
    await prompt('paused', 'Hosted fixture question while the Goal is paused.');
    await verifyGoalState('paused', 'paused');
    assert.ok(rows.at(-1).goalGuidance.includes('paused'), 'new paused guidance missing from the actual request');
    await prompt('resumed', '/goal resume', 'prompt', 'handled');
    await verifyGoalState('resumed', 'active');
    owner.close();
    owner = await connect();
    await rpc(owner, { type: 'subscribe', sessionId });
    await prompt('reconnected', 'Hosted fixture question after reconnect.');
    await verifyGoalState('reconnected', 'active');
    assert.ok(rows.at(-1).goalGuidance.includes('active'), 'new active guidance missing after resume');
    assert.deepEqual(peerEvents, [], 'Goal or Background work notified an unrelated hosted session');
    assert.deepEqual(await Promise.all(peers.map(async ({ client, id }) => (await getHistory(client, id)).length)),
      peers.map(() => 0), 'Goal or Background work changed a peer transcript');
  } else {
    owner.close();
    for (const { client } of peers) client.close();
    const restart = performance.now();
    assert.deepEqual(await stop(daemon), { code: 0, signal: null }, 'first daemon did not shut down gracefully');
    await startDaemon();
    owner = await connect();
    await rpc(owner, { type: 'open_session', sessionId });
    await rpc(owner, { type: 'subscribe', sessionId });
    report.restartAndAttachMs = performance.now() - restart;
    await retry();
    await prompt('restarted', messages[2]);
  }
  validateRequests();
}

function validateRequests() {
  assert.equal(rows.length, phases.length, 'unexpected additional provider request');
  for (const [i, row] of rows.entries()) {
    const { usage } = row;
    assert.ok(usage && !row.error, row.error ?? `${row.phase}: missing engine usage`);
    assert.ok(report.inference.fingerprint, 'missing inference engine fingerprint');
    assert.ok(Number.isFinite(row.providerFirstTokenMs) && Number.isFinite(usage.prefillMs) && usage.prefillMs >= 0, 'missing inference timing');
    assert.ok(Number.isSafeInteger(usage.cached) && usage.cached >= 0 && Number.isSafeInteger(usage.evaluated) && usage.evaluated > 0);
    assert.equal(usage.cached + usage.evaluated, usage.total);
    assert.ok(usage.total >= 19_000 && usage.total <= 22_000 && usage.total + usage.output < context, `${row.phase} input outside declared token window (actual ${usage.total})`);
    assert.equal(usage.output, 1);
    assert.equal(turns[i].usage.cacheRead, usage.cached);
    assert.equal(turns[i].usage.input + turns[i].usage.cacheWrite, usage.evaluated);
    if (durableWorkload) assert.equal(turns[i].usage.output, usage.output);
    if (i === 0) {
      row.checks = { coldCacheEmpty: usage.cached === 0 };
    } else {
      const previous = rows[i - 1];
      row.checks = {
        prefixStable: row.prefix.length > previous.prefix.length &&
          digest(row.prefix.slice(0, previous.prefix.length)) === digest(previous.prefix),
        settingsStable: row.settingsSha256 === previous.settingsSha256,
        toolsStable: digest(row.tools) === digest(previous.tools),
        aboveReuseTarget: usage.reuse > 0.95,
      };
    }
  }
  report.measurement = 'fail';
  assert.ok(rows[0].checks.coldCacheEmpty, 'fresh slot was not cold');
  for (const row of rows.slice(1)) {
    const { checks, usage } = row;
    if (durableWorkload && control === 'no-cache') assert.equal(usage.cached, 0, `${row.phase}: no-cache control returned cached tokens`);
    if (control === 'prefix-drift' && row.ordinal === 2) {
      assert.ok(checks.aboveReuseTarget, 'prefix drift control did not retain high reuse');
    }
    if (durableWorkload) assert.ok(row.actualPrefixStable, row.actualPrefixError ?? `${row.phase}: missing actual request comparison`);
    assert.ok(checks.prefixStable, `${row.phase} rewrote the provider prefix`);
    assert.ok(checks.settingsStable, `${row.phase} request settings changed`);
    assert.ok(checks.toolsStable, `${row.phase} ordered tool definitions changed`);
    assert.ok(checks.aboveReuseTarget, `${row.phase} reused ${usage.cached}/${usage.total} input tokens (requires >95%)`);
  }
  report.measurement = 'pass';
}

try {
  await run();
  report.outcome = 'pass';
} catch (error) {
  report.outcome = 'fail';
  report.failure = error.stack;
  process.exitCode = 1;
} finally {
  const cleanup = task => Promise.resolve().then(task).catch(error => {
    (report.cleanupErrors ??= []).push(error.message);
    report.outcome = 'fail';
    process.exitCode = 1;
  });
  for (const client of clients) client.close();
  await Promise.all(listeners.filter(listener => listener.listening).map(listener => cleanup(() => close(listener))));
  await Promise.all(children.map(entry => cleanup(async () => {
    const result = await stop(entry);
    assert.deepEqual(result, entry.expectedExit ?? { code: 0, signal: null }, `${entry.kind} cleanup (${entry.child.pid})\n${entry.stderr()}`);
  })));
  await cleanup(() => rmSync(root, { recursive: true }));
  clearTimeout(timer);
  process.off('SIGINT', stopOnSignal);
  process.off('SIGTERM', stopOnSignal);
  report.trial.endedAt = Date.now();
  console.log(JSON.stringify(report, null, 2));
}

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { arch, cpus, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../../src/client.ts';
import { sourceProvenance } from '../../scripts/source-provenance.mjs';
import { waitFor } from '../helpers.ts';

const workspace = fileURLToPath(new URL('../../../..', import.meta.url));
const [enginePath, modelPath, scale = '1', control] = process.argv.slice(2);
assert.ok(enginePath && modelPath && ['1', '16'].includes(scale) && [undefined, 'no-cache'].includes(control),
  'Usage: node --import tsx packages/pi-better-server/test/support/measure-hosted-input.mjs LLAMA_SERVER STORIES260K_GGUF [1|16] [no-cache]');
assert.ok(['darwin', 'linux'].includes(process.platform), 'This fixture uses Unix sockets and ps');
const sha = data => createHash('sha256').update(data).digest('hex');
const digest = value => sha(JSON.stringify(value));
const model = resolve(modelPath), engine = resolve(enginePath);
const modelSha = sha(readFileSync(model));
assert.equal(modelSha, '270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d', 'Expected the verified stories260K.gguf');

const context = 32768, modelId = 'hosted-fixture', provider = 'hosted-local';
const modelRef = { provider, modelId };
const rows = [], turns = [];
const report = {
  workload: 'hosted-input/1', host: 'source-daemon', executor: 'native', unrelatedSessions: Number(scale), cacheEnabled: !control,
  source: sourceProvenance(workspace), lockSha256: sha(readFileSync(join(workspace, 'package-lock.json'))),
  machine: { platform: process.platform, arch: arch(), release: release(), node: process.version,
    cpu: cpus()[0]?.model, cpus: cpus().length, memoryBytes: totalmem() },
  inference: { modelSha256: modelSha, executableSha256: sha(readFileSync(engine)) },
  requests: rows, turns, starts: { daemon: 0, engine: 0 },
};

// The socket needs a short path and Pi includes the workspace path in the provider prompt.
// Reserve the same private directory for each serial trial and refuse stale or concurrent state.
const root = join(realpathSync(process.env.PI_SERVER_TEST_BASE ?? '/tmp'), 'pbs-hosted-v1');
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
  const entry = { child, exited, ready };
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
const messages = [fixtureText.repeat(500), 'Hosted fixture ordinary steer.', 'Hosted fixture prompt after restart.'];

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
    control ? '--no-cache-prompt' : '--cache-prompt'];
  report.inference.args = engineArgs;
  const runner = start('engine', engine, ['--model', model, '--host', '127.0.0.1', '--port', String(enginePort), ...engineArgs],
    { ...environment, LLAMA_API_KEY: engineKey }, /listening on http:\/\/127\.0\.0\.1:/);
  await within(runner.ready, 'inference startup', 12_000);
  const headers = { authorization: `Bearer ${engineKey}`, 'content-type': 'application/json' };
  const engineFetch = (path, options) => fetch(engineUrl + path, {
    headers, signal: AbortSignal.any([watchdog.signal, AbortSignal.timeout(20_000)]), ...options,
  });
  const slots = await engineFetch('/slots');
  assert.equal(slots.status, 200, 'inference slots endpoint');
  report.inference.slots = (await slots.json()).map(({ id, n_ctx }) => ({ id, context: n_ctx }));
  assert.deepEqual(report.inference.slots, [{ id: 0, context }]);

  const proxy = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${proxyKey}`) {
      res.writeHead(404).end();
      return;
    }
    const started = performance.now(), row = { ordinal: rows.length + 1 };
    rows.push(row);
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages: input, tools, ...settings } = JSON.parse(Buffer.concat(chunks));
      row.settingsSha256 = digest(settings);
      row.tools = tools.map(tool => ({ name: tool.function.name, sha256: digest(tool) }));
      row.prefix = input.map(message => ({ role: message.role, sha256: digest(message) }));
      row.userInputs = input.filter(message => message.role === 'user').map(message => sha(text(message.content)));
      const response = await engineFetch(req.url, { method: 'POST',
        body: JSON.stringify({ ...settings, messages: input, tools, timings_per_token: true }) });
      assert.equal(response.status, 200, `inference HTTP ${response.status}`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let buffered = '', generated = '', done = false;
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        buffered += chunk;
        const lines = buffered.split('\n');
        buffered = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          if (line === 'data: [DONE]') { done = true; continue; }
          const event = JSON.parse(line.slice(6));
          const delta = event.choices?.[0]?.delta?.content;
          if (delta) {
            row.providerFirstTokenMs ??= performance.now() - started;
            generated += delta;
          }
          if (event.usage) {
            const { cache_n: cached, prompt_n: evaluated, prompt_ms: prefillMs } = event.timings;
            const { prompt_tokens: total, completion_tokens: output } = event.usage;
            row.usage = { cached, evaluated, total, output, prefillMs, reuse: cached / total };
            report.inference.fingerprint = event.system_fingerprint;
            assert.equal(cached, event.usage.prompt_tokens_details.cached_tokens, 'inference cache counters disagree');
          }
        }
        res.write(chunk);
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
      compat: { maxTokensField: 'max_tokens', supportsUsageInStreaming: true } }],
  } } }), { mode: 0o600 });
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: provider, defaultModel: modelId,
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: { enabled: false } }));
  writeFileSync(join(agent, 'SYSTEM.md'), 'This is a synthetic native hosted-session fixture. Reply briefly.\n');

  let daemon;
  const startDaemon = async () => {
    const at = performance.now();
    daemon = start('daemon', process.execPath, [fileURLToPath(new URL('./owned-daemon.ts', import.meta.url))],
      { ...environment, PI_CODING_AGENT_DIR: agent, PI_SERVER_DIR: serverDir, PI_BETTER_SERVER_ENABLE_REMOTE: '1' }, /\[owned-daemon\] listening on/);
    await within(daemon.ready, 'daemon startup', 15_000);
    (report.daemonStartupMs ??= []).push(performance.now() - at);
  };
  const connect = async () => {
    const client = await DaemonClient.connect(join(serverDir, 'pi-server.sock'), { signal: AbortSignal.timeout(5_000) });
    clients.add(client);
    return client;
  };
  const rpc = (client, command) => within(client.call(command), command.type);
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

  const turn = async (index, type) => {
    const command = { type, sessionId, messageId: `hosted-fixture-${index}`, message: messages[index] };
    const observation = { messageId: command.messageId, type, before: resources(), events: {} };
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
      const reply = await rpc(owner, command);
      observation.replyMs = performance.now() - at;
      observation.receipt = { success: reply.success, data: reply.data ?? null };
      assert.equal(reply.data?.disposition, 'started', 'fresh hosted input did not start a turn');
      await within(waitFor('owner agent_settled', () => observation.settledMs !== undefined), 'turn completion');
      observation.after = resources();
      const history = await getHistory(owner, sessionId);
      const assistant = history.at(-1);
      assert.ok(rows[index] && !rows[index].error, rows[index]?.error ?? 'no provider request');
      assert.equal(rows.length, index + 1, 'exactly one provider request per submitted turn');
      assert.deepEqual(rows[index].userInputs, messages.slice(0, index + 1).map(sha), 'provider received each synthetic input once and in order');
      assert.deepEqual(history.filter(message => message.role === 'user').map(message => sha(text(message.content))), rows[index].userInputs);
      assert.equal(assistant.role, 'assistant');
      assert.ok(text(assistant.content) && Number.isFinite(observation.clientFirstTokenMs), 'no generated text reached the client');
      observation.assistantSha256 = sha(text(assistant.content));
      assert.equal(sha(generated), observation.assistantSha256, 'client output differs from hosted history');
      assert.equal(rows[index].generatedSha256, observation.assistantSha256, 'provider output differs from hosted history');
      observation.historyRoles = history.map(message => message.role);
      for (const field of ['input', 'cacheRead', 'cacheWrite', 'output']) assert.ok(Number.isSafeInteger(assistant.usage[field]), `missing persisted ${field}`);
      observation.usage = { input: assistant.usage.input, cacheRead: assistant.usage.cacheRead,
        cacheWrite: assistant.usage.cacheWrite, output: assistant.usage.output };
      return { command, receipt: observation.receipt, history };
    } finally { unsubscribe(); }
  };

  await turn(0, 'prompt');
  const ordinary = await turn(1, 'steer');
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
  await turn(2, 'prompt');

  for (const [i, row] of rows.entries()) {
    const { usage } = row;
    assert.ok(report.inference.fingerprint, 'missing inference engine fingerprint');
    assert.ok(Number.isFinite(row.providerFirstTokenMs) && Number.isFinite(usage.prefillMs), 'missing inference timing');
    assert.ok(Number.isSafeInteger(usage.cached) && usage.cached >= 0 && Number.isSafeInteger(usage.evaluated) && usage.evaluated > 0);
    assert.equal(usage.cached + usage.evaluated, usage.total);
    assert.ok(usage.total >= 19_000 && usage.total <= 22_000 && usage.total + usage.output < context, 'fixture input outside declared token window');
    assert.equal(usage.output, 1);
    assert.equal(turns[i].usage.cacheRead, usage.cached);
    assert.equal(turns[i].usage.input + turns[i].usage.cacheWrite, usage.evaluated);
    if (i === 0) assert.equal(usage.cached, 0, 'fresh slot was not cold');
    else {
      const previous = rows[i - 1];
      assert.deepEqual(row.prefix.slice(0, previous.prefix.length), previous.prefix, `request ${row.ordinal} rewrote the provider prefix`);
      assert.equal(row.settingsSha256, previous.settingsSha256, 'request settings changed');
      assert.deepEqual(row.tools, previous.tools, 'ordered tool definitions changed');
      assert.ok(usage.reuse > 0.95, `request ${row.ordinal} reused ${usage.cached}/${usage.total} input tokens (requires >95%)`);
    }
  }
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
    assert.deepEqual(result, { code: 0, signal: null }, `child ${entry.child.pid} cleanup`);
  })));
  await cleanup(() => rmSync(root, { recursive: true }));
  clearTimeout(timer);
  process.off('SIGINT', stopOnSignal);
  process.off('SIGTERM', stopOnSignal);
  console.log(JSON.stringify(report, null, 2));
}

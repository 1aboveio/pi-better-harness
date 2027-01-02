import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { loadDurableSdk } from '../src/hosted-executor-selection.ts';

const route = { provider: 'probe', modelId: 'fixed' };
const model = { id: route.modelId, provider: route.provider, api: 'openai-completions', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const returnedText = 'observed tool return';
const returnValue = { output: [{ type: 'text', text: returnedText }], isError: false };
const memoKey = 'probe.returned';
const abortWhileRunning = mode => mode === 'late-return' || mode === 'crash-after-host-capture';

async function open(path, mode) {
  const { sdk, openStorage, context: ctx } = await loadDurableSdk();
  const seen = [];
  const started = Promise.withResolvers();
  const log = value => appendFileSync(path + '.effects', `${value}\n`);
  const returns = new Map();
  const HostReturnDoc = sdk.defineDoc({ kind: 'probe.host-return', version: 1, scope: 'conversation', initial: () => ({}) });
  const registry = sdk.createRegistry();
  registry.install(sdk.defineExtension({ name: 'return-probe', hooks: [sdk.hook(sdk.ToolTask, {
    async afterTool(_call, result, api, context) {
      if (result.diagnostics?.some(item => item.code === 'aborted')) {
        const saved = await api.snapshot(HostReturnDoc, api.conversationId, context);
        const returned = await api.memo(memoKey, context) ?? saved?.[String(api.taskId)] ?? returns.get(api.taskId);
        if (returned) return { ...result, details: { returned } };
      } else if (mode === 'crash-after-return') {
        // The ordinary afterTool hook receives the real return, before its terminal commit.
        assert.deepEqual(result.output, returnValue.output);
        process.kill(process.pid, 'SIGKILL');
      }
    },
  }), sdk.hook(sdk.GenerationTask, {
    beforeRequest({ messages }) {
      return { messages: messages.map(message => {
        const returned = message.role === 'toolResult' ? message.details?.returned : undefined;
        if (!returned) return message;
        const { details: _evidence, ...toolResult } = message;
        return { ...toolResult, content: returned.output, isError: returned.isError };
      }) };
    },
  })], tools: [sdk.defineTool({ name: 'effect', description: 'Record one local test effect', parameters: { type: 'object', properties: {} },
    async execute(_args, api, context) {
      log('effect');
      if (mode === 'crash-before-return') process.kill(process.pid, 'SIGKILL');
      if (abortWhileRunning(mode)) {
        await new Promise(resolve => {
          context.abortSignal.addEventListener('abort', resolve, { once: true });
          started.resolve(api.taskId);
        });
      }
      const returned = structuredClone(returnValue);
      log('returned');
      if (mode === 'crash-after-host-capture') {
        await root.commit(async tx => {
          const saved = await tx.doc(HostReturnDoc, api.conversationId);
          saved[String(api.taskId)] = returned;
        }, ctx);
        log('host-capture-committed');
        process.kill(process.pid, 'SIGKILL');
      }
      returns.set(api.taskId, returned);
      try {
        await api.memo(memoKey, returned, context);
        log('memo-committed');
      } catch (error) {
        if (mode !== 'late-return') throw error;
        log(`memo-refused: ${error.message}`);
      }
      return returned;
    },
  })] }));
  const harness = await sdk.Harness.open(await openStorage(path), { registry,
    settings: { retry: { enabled: false, maxRetries: 0 }, compaction: { enabled: false }, afterFailedRun: 'withdraw' },
    models: {
      getAuth: async () => undefined,
      getModel: () => model,
      streamSimple(_model, context) {
        log('provider');
        seen.push(context.messages);
        const next = context.messages.at(-1)?.content === 'fresh input';
        const reason = next ? 'stop' : 'toolUse';
        const content = next ? [{ type: 'text', text: 'fresh answer' }]
          : [{ type: 'toolCall', id: 'effect-1', name: 'effect', arguments: {} }];
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'done', reason, message: { role: 'assistant', model: model.id, provider: model.provider,
          api: model.api, usage, content, timestamp: Date.now(), stopReason: reason } });
        return stream;
      },
    },
  }, ctx);
  const root = await harness.root(ctx, { agent: { model: route } });
  return { harness, root, ctx, sdk, started: started.promise, seen };
}

async function check(t, path, mode) {
  const { harness, root, ctx, sdk, started } = await open(path, mode);
  const log = () => readFileSync(path + '.effects', 'utf8').trim().split('\n');
  const didReturn = mode !== 'crash-before-return';
  let settled;
  let canonical;
  let entries;
  try {
    if (mode === 'late-return') {
      await root.submit({ type: 'input', content: 'start effect' }, ctx);
      await started;
    }
    const tool = (await harness.inspect(ctx)).tasks.find(({ record }) => record.kind === 'pi.tool')?.record;
    const active = (await harness.snapshot(sdk.LiveDoc, root.id, ctx)).run;
    assert.ok(tool && active, 'find the original committed tool and generation');
    assert.equal(await harness.abortTask(active.taskId, ctx), 'marked');
    await root.waitForIdle(ctx);
    settled = await harness.getTask(tool.id, ctx);
    assert.equal(settled.state.outcome.status, 'aborted');
    const history = await root.context(ctx);
    canonical = history.entries.find(entry => entry.id === settled.state.outcome.result.entryId);
    assert.ok(canonical, 'the abort outcome points to a real stored tool entry');
    const [message] = canonical.model;
    assert.equal(message.isError, true);
    assert.match(message.content[0].text, /Tool effect was aborted/);
    assert.equal(history.messages.filter(item => item.role === 'assistant').length, 1, 'there is only the actual tool-calling provider response');
    assert.deepEqual(message.details?.returned, didReturn ? returnValue : undefined);
    entries = log();
    assert.deepEqual(entries.slice(0, 2), ['provider', 'effect']);
    assert.equal(entries.filter(value => value === 'provider').length, 1);
    assert.equal(entries.filter(value => value === 'effect').length, 1);
    assert.equal(entries.includes('returned'), didReturn);
    if (mode === 'late-return') {
      assert.match(entries.at(-1), /^memo-refused: /);
      t.diagnostic(entries.at(-1));
    } else assert.equal(entries.includes('memo-committed'), mode === 'crash-after-return');
    assert.equal(entries.includes('host-capture-committed'), mode === 'crash-after-host-capture');

  } finally { await harness.close(ctx); }

  const reopened = await open(path, 'reopen');
  try {
    assert.deepEqual(await reopened.harness.getTask(settled.id, reopened.ctx), settled);
    const history = await reopened.root.context(reopened.ctx);
    assert.deepEqual(history.entries.find(entry => entry.id === canonical.id), canonical);
    assert.deepEqual(log(), entries, 'reopen ran the original tool or model');
    const next = await reopened.root.submit({ type: 'input', content: 'fresh input' }, reopened.ctx);
    assert.equal((await next.wait(reopened.ctx)).status, 'done');
    const [projected] = reopened.seen.at(-1).filter(message => message.role === 'toolResult');
    const [message] = canonical.model;
    assert.equal(projected.toolCallId, message.toolCallId);
    assert.deepEqual(projected.content, didReturn ? returnValue.output : message.content);
    assert.equal(projected.isError, !didReturn);
    assert.deepEqual(log(), [...entries, 'provider']);
    t.diagnostic(`${mode}: tool task aborted, return evidence ${didReturn ? 'retained' : 'absent'}, one effect and two provider requests including fresh input`);
  } finally { await reopened.harness.close(reopened.ctx); }
}

const [childMode, childPath] = process.argv.slice(2);
if (childPath) {
  const { harness, root, ctx, sdk, started } = await open(childPath, childMode);
  const submitted = await root.submit({ type: 'input', content: 'start effect' }, ctx);
  if (abortWhileRunning(childMode)) {
    await started;
    const { run } = await harness.snapshot(sdk.LiveDoc, root.id, ctx);
    await harness.abortTask(run.taskId, ctx);
  }
  assert.fail(await submitted.wait(ctx));
} else {
  for (const mode of ['late-return', 'crash-before-return', 'crash-after-return', 'crash-after-host-capture']) {
    test(`SDK result authority: ${mode}`, { timeout: 15_000 }, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'durable-tool-authority-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const path = join(dir, 'checkpoint.sqlite');
      if (mode !== 'late-return') {
        const child = fork(fileURLToPath(import.meta.url), [mode, path], { execArgv: ['--import', 'tsx'] });
        t.after(() => child.kill('SIGKILL'));
        assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
      }
      await check(t, path, mode);
    });
  }
}

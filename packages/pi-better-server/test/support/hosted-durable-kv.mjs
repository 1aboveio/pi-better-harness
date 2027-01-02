import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { waitFor } from '../helpers.ts';

const approvalQuestion = 'Pause for the hosted KV witness';
const answer = 'resume approved';
const followUp = 'Continue after the approved tool.';
const withdrawn = 'This withdrawn input must never reach the model.';
const phases = [
  { id: 'cold', eligibility: 'cold' },
  { id: 'tool-request', message: 'Request a tool approval.', tool: { name: 'ask', args: { question: approvalQuestion } } },
  { id: 'tool-return' },
  { id: 'follow-up', message: followUp },
  { id: 'cancel-request', message: 'Request a cancellable tool.', tool: { name: 'gate', args: { name: 'cancelled' } } },
  { id: 'checkpoint-request', message: 'Start a tool and checkpoint its execution.', tool: { name: 'gate', args: { name: 'crashed' } } },
  { id: 'after-restart', message: 'Continue explicitly with the restored conversation.' },
];
export const durablePhases = phases.map(({ id, eligibility = 'warm' }) => ({ id, eligibility }));

// The pinned language model generates text on all turns. At these declared boundaries
// add a tool-call delta after the real output. Forward the engine's usage unchanged.
export function durableToolDelta(phase, event) {
  const tool = phases.find(item => item.id === phase)?.tool;
  const choice = event.choices?.[0];
  if (!tool || !choice?.finish_reason) return;
  assert.ok(['stop', 'length'].includes(choice.finish_reason) && event.choices.length === 1, `${phase}: unexpected engine finish frame`);
  const delta = { id: event.id, object: event.object, created: event.created, model: event.model };
  return [
    { ...delta, choices: [{ ...choice, finish_reason: null, delta: { tool_calls: [{ index: 0, id: `call_${phase.replaceAll('-', '_')}`,
      type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } }] },
    { ...event, choices: [{ ...choice, finish_reason: 'tool_calls' }] },
  ];
}

export async function runDurableKv({ startDaemon, crashDaemon, connect, rpc, within, rows, report, cwd, serverDir, modelRef, firstPrompt, sha, assertEngine }) {
  await startDaemon();
  let owner = await connect();
  assert.equal(owner.server.piVersion, '1.0.0');
  const created = await rpc(owner, { type: 'create_session', executor: 'pi-durable', cwd, model: modelRef, thinkingLevel: 'off' });
  const sessionId = created.sessionId;
  assert.ok(sessionId && created.data.sessionId === sessionId);
  assert.equal(created.data.executor, 'pi-durable');
  const path = join(serverDir, 'durable', `${sessionId}.sqlite`);
  const checkpointFile = statSync(path);
  const events = [];
  const track = client => client.onEvent(frame => { if (frame.sessionId === sessionId) events.push(frame.event); });
  track(owner);
  const call = (type, extra) => rpc(owner, { type, sessionId, ...extra });
  const state = async () => (await call('get_state')).data;
  const history = async () => (await call('get_messages')).data.messages;
  const receipt = id => within(owner.getHostedInputReceipt(sessionId, id), `input receipt ${id}`);
  const start = async (index, message = phases[index].message) => {
    const command = { type: 'prompt', messageId: phases[index].id, message };
    assert.equal(rows.length, index, `${command.messageId}: unexpected provider request before submission`);
    assert.equal((await call(command.type, command)).data.disposition, 'started');
    return command;
  };
  const effects = () => {
    const file = join(cwd, 'hosted-kv.tools');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
  };
  const mark = (phase, facts) => (report.checkpoints ??= []).push({ phase, requests: rows.length, effects: effects(), ...facts });
  const settled = () => events.filter(event => event.type === 'agent_settled').length;
  const waitSettled = previous => within(waitFor('public agent_settled', () => settled() > previous), 'hosted turn settlement');
  const confirmed = async id => {
    const evidence = await receipt(id);
    for (const stage of ['received', 'handedToPi', 'history', 'modelRequest']) assert.equal(evidence[stage].status, 'confirmed', `${id}/${stage}`);
    return evidence;
  };
  const taskBy = (filter) => {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 1_000 });
    try { return filter(db); }
    finally { db.close(); }
  };

  let boundary = settled();
  assert.equal((await state()).autoCompactionEnabled, false);
  await start(0, firstPrompt);
  await waitSettled(boundary);
  await confirmed('cold');
  assert.deepEqual(effects(), []);

  await call('acquire_control');
  boundary = settled();
  await start(1);
  const dialog = await within(waitFor('host is waiting for a tool answer', async () => (await state()).needsInput.find(item => item.title === approvalQuestion)), 'paused tool');
  const paused = await state();
  assert.ok(paused.isStreaming && paused.runId && dialog.method === 'input');
  assert.equal((await call('follow_up', { messageId: 'follow-up', message: followUp })).data.disposition, 'queued');
  assert.equal(rows.length, 2);
  assert.equal(settled(), boundary);
  assert.deepEqual((await receipt('follow-up')).history, { status: 'unknown' });
  mark('paused-for-tool-input', { pendingDialog: dialog.method, queuedFollowUp: true });

  const beforeDisconnect = (await call('client_snapshot')).data;
  owner.close();
  owner = await connect();
  track(owner);
  const subscribed = await call('subscribe', { sinceSeq: beforeDisconnect.lastSeq, generation: beforeDisconnect.generation });
  assert.equal(subscribed.data.truncated, false);
  await within(waitFor('old controller is released', async () => !(await state()).hasController), 'controller release');
  const controller = await call('acquire_control');
  assert.deepEqual(controller.data.needsInput, [dialog]);
  assert.equal((await state()).runId, paused.runId);
  assert.deepEqual((await call('client_snapshot')).data.state.followUp, [followUp]);
  assert.equal(rows.length, 2, 'reconnect caused an inference request');
  await assertEngine('reconnected');
  mark('reconnected-while-paused', { sameRun: true, sameDialog: true });
  await call('extension_ui_response', { requestId: dialog.id, value: answer });
  await waitSettled(boundary);
  const afterApproval = await history();
  const toolResults = afterApproval.filter(message => message.role === 'toolResult' && message.toolName === 'ask');
  assert.equal(toolResults.length, 1);
  const [toolResult] = toolResults;
  assert.equal(toolResult.content[0].text, `answer:${answer}`);
  assert.equal(toolResult.isError, false);
  assert.equal(events.filter(event => event.type === 'tool_execution_start' && event.toolName === 'ask').length, 1);
  assert.equal(rows.length, 4, 'one tool-return request and one queued follow-up request');
  assert.ok(rows[2].toolReturns.some(item => item.callId === toolResult.toolCallId && item.sha256 === sha(`answer:${answer}`)),
    'the tool response was missing from the request after resume');
  assert.equal(rows[3].userInputs.at(-1), sha(followUp));
  await confirmed('tool-request');
  await confirmed('follow-up');
  mark('tool-input-resumed', { toolResults: toolResults.length, followUpIncluded: true });

  boundary = settled();
  await start(4);
  await within(waitFor('cancellable tool effect', () => existsSync(join(cwd, 'cancelled.started'))), 'cancellable tool');
  assert.equal((await call('follow_up', { messageId: 'withdrawn', message: withdrawn })).data.disposition, 'queued');
  const cancellation = { action: 'abort_and_dequeue', operationId: 'cancel-tool', expectedRunId: (await state()).runId };
  const cancelled = (await call('cancel_run', cancellation)).data;
  assert.equal(cancelled.status, 'terminated');
  assert.deepEqual(cancelled.queue, { steering: [], followUp: [withdrawn] });
  await waitSettled(boundary);
  assert.equal(rows.length, 5, 'cancellation started a provider request');
  assert.ok(existsSync(join(cwd, 'cancelled.finished')));
  assert.deepEqual(effects(), ['cancelled']);
  mark('cancelled-original-run', { cancellationStatus: cancelled.status, withdrawn: cancelled.queue.followUp.length });

  await start(5);
  await within(waitFor('uncertain tool effect', () => existsSync(join(cwd, 'crashed.started'))), 'tool before SIGKILL');
  const task = taskBy(db => db.prepare("SELECT id, status FROM tasks WHERE kind = 'pi.tool' AND status = 'running'").get());
  assert.ok(task, 'the SDK must have a committed live tool task before SIGKILL');
  const beforeRestart = await history();
  const checkpointReceipt = await confirmed('checkpoint-request');
  assert.deepEqual(effects(), ['cancelled', 'crashed']);
  assert.equal(rows.length, 6);
  assert.equal(existsSync(join(cwd, 'crashed.finished')), false);
  mark('before-checkpoint-recovery', { toolTask: task.id, status: task.status });
  await crashDaemon();
  owner.close();

  await assertEngine('daemon-stopped');
  await startDaemon();
  owner = await connect();
  track(owner);
  const reopened = await call('open_session');
  assert.equal(reopened.data.executor, 'pi-durable');
  assert.equal(reopened.data.sessionId, sessionId);
  const restoredFile = statSync(path);
  assert.deepEqual([restoredFile.dev, restoredFile.ino], [checkpointFile.dev, checkpointFile.ino]);
  await call('subscribe');
  assert.equal((await state()).autoCompactionEnabled, false);
  const restored = await history();
  assert.deepEqual(restored.slice(0, beforeRestart.length), beforeRestart, 'reopen rewrote committed history');
  assert.equal(taskBy(db => db.prepare('SELECT status FROM tasks WHERE id = ?').get(task.id))?.status, 'terminal');
  assert.deepEqual(await receipt('checkpoint-request'), checkpointReceipt);
  assert.deepEqual((await call('cancel_run', { ...cancellation, retryOnly: true })).data, cancelled);
  assert.equal(rows.length, 6, 'checkpoint recovery replayed a provider request');
  assert.deepEqual(effects(), ['cancelled', 'crashed'], 'checkpoint recovery replayed a tool');
  assert.equal(existsSync(join(cwd, 'crashed.finished')), false);
  await assertEngine('checkpoint-reopened');
  mark('after-checkpoint-recovery', { toolTask: task.id, status: 'terminal', sameCheckpointFile: true, sameSession: true });

  boundary = settled();
  await start(6);
  await waitSettled(boundary);
  await confirmed('after-restart');
  const finalHistory = await history();
  assert.deepEqual(effects(), ['cancelled', 'crashed']);
  assert.deepEqual((await receipt('withdrawn')).modelRequest, { status: 'unknown' });
  const originalInputs = [];
  for (const [index, phase] of phases.entries()) {
    const text = index === 0 ? firstPrompt : phase.message;
    if (text) originalInputs.push(sha(text));
    const actual = rows[index].userInputs;
    // The negative control changes the cached tail on the second request only.
    if (report.control === 'prefix-drift' && index === 1) {
      assert.deepEqual(actual, [sha(`${firstPrompt} Drift.`), ...originalInputs.slice(1)]);
    } else assert.deepEqual(actual, originalInputs, `${phase.id}: provider history replayed or lost input`);
    assert.equal(rows[index].fixtureToolFrame?.function.name, phase.tool?.name, `${phase.id}: unexpected tool dispatch`);
  }
  assert.deepEqual(finalHistory.filter(message => message.role === 'user').map(message => sha(message.content[0].text)), originalInputs);
  const assistants = finalHistory.filter(message => message.role === 'assistant' && ['stop', 'length', 'toolUse'].includes(message.stopReason));
  assert.equal(assistants.length, phases.length, 'missing or extra model results in hosted history');
  for (const [index, message] of assistants.entries()) {
    const generated = message.content.filter(part => part.type === 'text').map(part => part.text).join('');
    assert.match(generated, /^[A-Za-z0-9]$/, `${phases[index].id}: missing real output`);
    assert.equal(sha(generated), rows[index].generatedSha256, `${phases[index].id}: real output changed in history`);
    const { input, cacheRead, cacheWrite, output } = message.usage;
    report.turns.push({ phase: phases[index].id, usage: { input, cacheRead, cacheWrite, output } });
  }
  await assertEngine('final');
  report.effects = { askResults: toolResults.length, gateInvocations: effects(), withdrawnRequests: 0 };
}

import './probe.mjs';
const { HostSourceWatches } = await import('../../src/runtime/source-watch.ts');
const { WorkQueryExecutor } = await import('../../src/runtime/query-executor.ts');

// Keep benchmark-only timestamps in the daemon. Do not log or send IPC in
// the timed window. A repair can publish without a matching native hint.
const watchedRun = 'sa_resource_active_0';
const watchTargets = new Map();
const watchHints = [], socketWrites = [];
function record(rows, fields) {
  if (rows.length === 64) rows.shift();
  rows.push({ ...fields, ns: process.hrtime.bigint().toString() });
}
const handleWatch = HostSourceWatches.prototype.handle;
HostSourceWatches.prototype.handle = function (generation, message, send) {
  const key = `${generation}:${message.id}`;
  if (message.type === 'source-watch-subscribe' && typeof message.path === 'string') {
    const name = message.path.split('/').at(-1);
    if (name === watchedRun || name === 'runs') watchTargets.set(key, name);
  }
  const target = watchTargets.get(key);
  if (message.type === 'source-watch-unsubscribe') watchTargets.delete(key);
  return handleWatch.call(this, generation, message, target ? frame => {
    if (frame.type === 'source-watch-event' && frame.names.some(name =>
      name === undefined || name === (target === watchedRun ? 'meta.json' : watchedRun))) {
      record(watchHints, { target, names: frame.names });
    }
    send(frame);
  } : send);
};
const socketEvent = WorkQueryExecutor.prototype.event;
WorkQueryExecutor.prototype.event = function (connection, line) {
  const marker = /publication-[0-9a-f-]{36}/.exec(line)?.[0];
  if (marker) record(socketWrites, { marker, connection });
  return socketEvent.call(this, connection, line);
};

const { startSourceRuntime } = await import('../../test/support/source-runtime.ts');
const daemon = await startSourceRuntime({ serverDir: process.env.PI_SERVER_DIR, sessionIdleMs: 0, daemonIdleMs: 0 });
process.send?.({ type: 'ready', socket: daemon.socketPath });
process.on('message', message => {
  if (message === 'stop') void daemon.stop().then(() => process.exit(0));
  else if (message.type === 'publication-phases') process.send?.({ type: message.type, id: message.id, watchHints, socketWrites });
});

import './probe.mjs';
const { startSourceRuntime } = await import('../../test/support/source-runtime.ts');
const daemon = await startSourceRuntime({ serverDir: process.env.PI_SERVER_DIR, sessionIdleMs: 0, daemonIdleMs: 0 });
process.send?.({ type: 'ready', socket: daemon.socketPath });
process.on('message', message => {
  if (message === 'stop') void daemon.stop().then(() => process.exit(0));
});

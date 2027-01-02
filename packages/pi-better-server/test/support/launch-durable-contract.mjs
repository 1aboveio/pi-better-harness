import { SessionRegistry } from '../../src/registry.ts';
export { startDaemon as start } from '../../src/server.ts';

// The shared cases omit selection so the same RPC scenarios can exercise either executor.
const create = SessionRegistry.prototype.create;
SessionRegistry.prototype.create = function (request) {
  return create.call(this, { ...request, executor: 'pi-durable' });
};

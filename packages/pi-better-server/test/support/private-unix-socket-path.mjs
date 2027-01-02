import { registerHooks } from 'node:module';
import { Server, Socket } from 'node:net';
import { isAbsolute, relative, sep } from 'node:path';

const base = process.env.PI_SERVER_TEST_BASE;

// macOS limits the address passed to bind/connect. Use a relative spelling of
// the same socket under the private test base and keep the host's length check.
export function shortenPrivateSocket(path) {
  return typeof path === 'string' && base && isAbsolute(path) && path.startsWith(base + sep) &&
    path.endsWith('/pi-server.sock') && Buffer.byteLength(path) > 103 ? relative(process.cwd(), path) : path;
}

registerHooks({ load(url, context, nextLoad) {
  const result = nextLoad(url, context);
  if (!url.includes('/pi-better-server/src/') || !/\/(?:work-client|shared-work-client)\.mjs$/.test(url)) return result;
  const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
  const statement = 'const path = posix.join(serverDir, "pi-server.sock");';
  if (!source.includes(statement)) return result;
  return { ...result, source: `import { shortenPrivateSocket } from ${JSON.stringify(import.meta.url)};\n` + source.replace(statement,
    'const path = shortenPrivateSocket(posix.join(serverDir, "pi-server.sock"));') };
} });

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  args[0] = shortenPrivateSocket(args[0]);
  return Reflect.apply(listen, this, args);
};

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options?.path) options.path = shortenPrivateSocket(options.path);
  else args[0] = shortenPrivateSocket(args[0]);
  return Reflect.apply(connect, this, args);
};

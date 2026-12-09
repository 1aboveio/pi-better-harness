import { Duplex } from "node:stream";
import { checkHello, type HelloIdentity } from "../handshake.ts";
import { WorkClient } from "./work-client.mjs";
import type { WorkQueryExecutor } from "./query-executor.ts";

/** Hosted reads use the same bounded executor and client sequencing without a socket. */
export function createLocalWorkClient(executor: WorkQueryExecutor | (() => Promise<WorkQueryExecutor>), agentDir: string, embedded?: {
  instanceId: string;
  capabilities: HelloIdentity["capabilities"];
  dispatch(command: Record<string, unknown>): Promise<unknown> | undefined;
  close?(): void;
}): WorkClient {
  let connection: ReturnType<WorkQueryExecutor["connect"]> | undefined;
  let connectedExecutor: WorkQueryExecutor | undefined;
  let greeted = false;
  const transport = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const command = JSON.parse(String(chunk));
      if (command.type === "hello") {
        const result = checkHello(command, { agentDir, instanceId: typeof executor === "function" ? embedded?.instanceId : executor.instanceId, capabilities: embedded?.capabilities });
        greeted = result.ok;
        this.push(JSON.stringify({ id: command.id, type: "response", success: result.ok, ...result }) + "\n");
      } else {
        const request = Promise.resolve().then(async () => {
          if (this.destroyed) throw new Error("runtime-unavailable: client disconnected");
          if (embedded && !greeted) throw new Error("Embedded task commands require hello");
          const dispatched = embedded?.dispatch(command);
          if (dispatched) return dispatched.then(data => ({ json: JSON.stringify(data) }));
          const current = typeof executor === "function" ? await executor() : executor;
          if (this.destroyed) throw new Error("runtime-unavailable: client disconnected");
          if (connectedExecutor !== current) {
            connection?.close();
            connection = current.connect(events);
            connectedExecutor = current;
          }
          return connection!.handle(command);
        });
        void request.then(
          result => { if (!this.destroyed) this.push(`{"id":${JSON.stringify(command.id)},"success":true,"data":${result.json}}\n`); },
          error => { if (!this.destroyed) this.push(JSON.stringify({ id: command.id, success: false, error: String(error) }) + "\n"); },
        );
      }
      done();
    },
    destroy(error, done) { connection?.close(); embedded?.close?.(); done(error); },
  });
  // The worker's event output feeds the readable side; client requests use the writable side.
  const events = new Duplex({
    read() {},
    write(chunk, _encoding, done) { if (!transport.destroyed) transport.push(chunk); done(); },
  });
  if (typeof executor !== "function") {
    connection = executor.connect(events);
    connectedExecutor = executor;
  }
  transport.once("close", () => events.destroy());
  return new WorkClient(transport, agentDir, ["runtime-background-state-v1"]);
}

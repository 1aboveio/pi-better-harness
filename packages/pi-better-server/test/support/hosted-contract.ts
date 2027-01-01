import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CancellationReceipt, HostedInputReceipt } from "../../src/protocol.ts";
import { makeEnv, type Env } from "../helpers.ts";

type Row = Record<string, unknown>;
type Checkpoint = {
  entries?: Row[];
  receipts?: HostedInputReceipt[];
  cancellations?: CancellationReceipt[];
  sessionDenial?: { sessionId: string; error: string };
  outcomes?: Row;
};

function modelRequests(env: Env): Row[][] {
  const path = env.logFile + ".requests";
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}

function comparable(requests: Row[][], checkpoints: Record<string, Checkpoint>) {
  const ids = new Map<string, Map<string, string>>();
  function alias(kind: string, value: unknown) {
    if (typeof value !== "string") return value;
    let aliases = ids.get(kind);
    if (!aliases) ids.set(kind, aliases = new Map());
    if (!aliases.has(value)) aliases.set(value, `${kind}:${aliases.size + 1}`);
    return aliases.get(value)!;
  }
  const timestamp = (value: unknown) => (typeof value === "number" || typeof value === "string") ? "<timestamp>" : value;
  function message(row: Row): Row {
    return { ...row,
      ...(Object.hasOwn(row, "timestamp") && { timestamp: timestamp(row.timestamp) }),
      ...(row.role === "toolResult" && { toolCallId: alias("tool", row.toolCallId) }),
      ...(Array.isArray(row.content) && { content: row.content.map(part => part.type === "toolCall"
        ? { ...part, id: alias("tool", part.id) } : part) }),
    };
  }
  function entry(row: Row): Row {
    return { ...row, id: alias("entry", row.id), parentId: alias("entry", row.parentId), timestamp: timestamp(row.timestamp),
      ...(row.type === "message" && { message: message(row.message as Row) }) };
  }
  function denial({ sessionId, error }: NonNullable<Checkpoint["sessionDenial"]>) {
    const name = alias("session", sessionId) as string;
    const prefix = `Session ${sessionId} `;
    return { sessionId: name, error: error.startsWith(prefix) ? `Session ${name} ${error.slice(prefix.length)}` : error };
  }
  const normalizedRequests = requests.map(batch => batch.map(message));
  const normalizedCheckpoints = Object.fromEntries(Object.entries(checkpoints).map(([label, value]) => [label, {
    ...value,
    ...(value.entries && { entries: value.entries.map(entry) }),
    ...(value.receipts && { receipts: value.receipts.map(receipt => ({ ...receipt,
      handedToPi: receipt.handedToPi.status === "confirmed" ? { ...receipt.handedToPi, at: timestamp(receipt.handedToPi.at) } : receipt.handedToPi,
      history: receipt.history.status === "confirmed" ? { ...receipt.history, entryId: alias("entry", receipt.history.entryId) } : receipt.history,
      modelRequest: receipt.modelRequest.status === "confirmed" ? { ...receipt.modelRequest, requestId: alias("request", receipt.modelRequest.requestId) } : receipt.modelRequest,
    })) }),
    ...(value.cancellations && { cancellations: value.cancellations.map(receipt => ({ ...receipt,
      sessionId: alias("session", receipt.sessionId), expectedRunId: alias("run", receipt.expectedRunId),
    })) }),
    ...(value.sessionDenial && { sessionDenial: denial(value.sessionDenial) }),
  }]));
  return { requests: normalizedRequests, checkpoints: normalizedCheckpoints };
}

export function hostedContract(id: string, name: string, options: { timeout: number },
  run: (t: TestContext, env: Env, record: (label: string, checkpoint: Checkpoint) => void) => Promise<void>): void {
  test(`hosted contract ${id}: ${name}`, options, async t => {
    const output = process.env.PI_HOSTED_CONTRACT_EVIDENCE;
    const work = process.env.PI_HOSTED_CONTRACT_WORKSPACES;
    if (output) assert.ok(isAbsolute(output) && work && isAbsolute(work),
      "Contract evidence needs absolute output and fixed workspace base paths");
    const env = makeEnv(output && work ? join(work, id) : undefined);
    env.vars.PI_HOSTED_CONTRACT_CASE = id;
    env.vars.PI_FAKE_INPUT_LEDGER = "1";
    const checkpoints: Record<string, Checkpoint> = {};
    let passed = false;
    try {
      await run(t, env, (label, checkpoint) => {
        assert.ok(!Object.hasOwn(checkpoints, label), `Duplicate checkpoint ${label}`);
        checkpoints[label] = structuredClone(checkpoint);
      });
      assert.ok(Object.keys(checkpoints).length, `No evidence recorded for ${id}`);
      passed = true;
    } finally {
      if (output) {
        const requests = modelRequests(env);
        const path = env.logFile + ".tools";
        const toolEffects = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
        const write = (folder: string, value: object) => {
          mkdirSync(join(output, folder), { recursive: true });
          writeFileSync(join(output, folder, `${id}.json`), `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
        };
        write("raw", { id, passed, requests, toolEffects, checkpoints });
        if (passed) write("compare", { id, toolEffects, ...comparable(requests, checkpoints) });
      }
    }
  });
}

import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function (pi: ExtensionAPI) {
  const packaged = process.env.UI_IRIS_PACKAGE!;
  const { createIrisSource, IRIS_SAMPLE_TTL_MS } = await import(`${packaged}/src/iris-source.ts`) as typeof import("../../src/iris-source.ts");
  const { registerIrisSummaryTool, IRIS_SUMMARY_TOOL } = await import(`${packaged}/src/iris-tool.ts`) as typeof import("../../src/iris-tool.ts");
  const scenario = process.env.UI_IRIS_CASE;
  const credentials = Array.from({ length: 2 }, () => `iris-test-credential-${randomUUID()}`);
  const subjectA = { subject: "test-a", workspace: process.cwd(), permission: "sample" as const };
  const subjectB = { ...subjectA, subject: "test-b", permission: "summary" as const };
  const grants = new Map<string, typeof subjectA | typeof subjectB>([[credentials[0], subjectA], [credentials[1], subjectB]]);
  const credential = scenario === "a" ? credentials[0] : scenario === "b" ? credentials[1] : "invalid";
  let checks = 0;
  let now = 0;
  let summaryCalls = 0;
  let unsafeResults = 0;
  let scopedReads = 0;
  let deliveries = 0;
  let deniedConnections = 0;
  const denials: string[] = [];
  const workload: object[] = [];
  const source = createIrisSource({ path: process.env.UI_IRIS_CSV!, now: () => now,
    authenticate: (token: string) => { ++checks; return grants.get(token); } });
  registerIrisSummaryTool(pi, source, () => credential);
  const report = (entry: object) => appendFileSync(process.env.UI_IRIS_TRACE!, JSON.stringify(entry) + "\n");
  const check = (passed: unknown, label: string): undefined => {
    if (!passed) { report({ failed: label }); throw new Error(`Iris verification failed at ${label}`); }
  };
  const deny = (refused: unknown, label: string) => { check(refused, label); denials.push(label); };
  const restricted = /iris-(sample|test-credential)-[0-9a-f-]{36}/;
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
    const [options, host] = Array.isArray(args[0]) ? args[0] : args;
    const endpoint = typeof options === "object" ? options as { host?: string; port?: number } | null : { port: options, host };
    if (endpoint?.host !== "127.0.0.1" || String(endpoint.port) !== process.env.UI_IRIS_MODEL_PORT) {
      ++deniedConnections;
      throw new Error("Unexpected fixture network destination.");
    }
    return Reflect.apply(connect, this, args);
  };
  pi.on("session_shutdown", () => { Socket.prototype.connect = connect; });

  pi.on("tool_result", event => { if (restricted.test(JSON.stringify(event))) ++unsafeResults; });
  pi.on("tool_execution_end", async (event, ctx) => {
    if (restricted.test(JSON.stringify(event.result))) ++unsafeResults;
    if (event.toolName !== IRIS_SUMMARY_TOOL) return;
    ++summaryCalls;
    if (event.isError) return;
    const scope = { workspace: ctx.cwd, session: ctx.sessionManager.getSessionId(), target: "result/instance/view/selection" };
    let access = { ...scope, credential };
    const received: string[] = [];
    const target = source.bindTarget(scope, () => access, sample => {
      ++deliveries;
      const aliases = sample.rows.map(row => row.sample_id);
      check(aliases.every(alias => typeof alias === "string" && restricted.test(alias)) &&
        new Set(aliases).size === 3, "distinct restricted aliases at receiver");
      received.push(JSON.stringify(sample.rows.map(({ sample_id, ...row }) => row)));
    });
    const selection = { species: "virginica", fields: ["petal_length_cm_rounded", "sample_id"], limit: 3 };
    const select = () => {
      const ref = target.select(selection);
      check(ref, "A explicitly selected a sample");
      return ref!;
    };
    try {
      deny(!(await target.read("unissued")), "no explicit selection");
      if (scenario === "b") {
        deny(!target.select(selection), "B summary only");
        return;
      }
      deny(!target.select({ ...selection, fields: ["petal_width"] }), "field outside scope");
      deny(!target.select({ ...selection, limit: 4 }), "more than three rows");
      deny(!target.select({ ...selection, species: "all" }), "species outside scope");
      const other = source.bindTarget({ ...scope, target: "other" }, () => ({ ...access, target: "other" }),
        () => check(false, "wrong receiver"));
      const ref = select();
      deny(!(await other.read(ref)) && !other.deliver(ref), "reference alone on a different target");
      other.revoke();
      for (const [label, changed] of [
        ["other subject", { credential: credentials[1] }],
        ["other workspace", { workspace: `${scope.workspace}/other` }],
        ["other session", { session: "other" }],
        ["other target", { target: "other" }],
      ] as const) {
        const scopedRef = select();
        access = { ...scope, credential, ...changed };
        deny(!(await target.read(scopedRef)), label);
        access = { ...scope, credential };
      }
      for (const unrelatedSessions of [1, 16]) {
        let unrelatedChecks = 0;
        const unrelated = Array.from({ length: unrelatedSessions }, (_, index) => {
          const binding = { ...scope, session: `unrelated-${index}` };
          const inactive = source.bindTarget(binding, () => { ++unrelatedChecks; return { ...binding, credential }; },
            () => check(false, "unrelated delivery"));
          check(inactive.select(selection), "unrelated reference created");
          return inactive;
        });
        const baseline = unrelatedChecks;
        const started = checks;
        try {
          const allowed = select();
          check(await target.read(allowed), "authorized read");
          ++scopedReads;
          check(target.deliver(allowed), "authorized delivery");
          check(unrelatedChecks === baseline && checks - started === 4, "work stays in the owning target");
          workload.push({ unrelatedSessions, unrelatedChecks: unrelatedChecks - baseline, scopedChecks: checks - started,
            scopedReads: 1, deliveries: 1 });
          // The independent CSV reader supplies the expected rounded values via the test runner.
          check(received.at(-1) === process.env.UI_IRIS_EXPECTED, "receiver projection matched the CSV oracle");
          if (unrelatedSessions === 16) deny(!target.deliver(allowed) && !(await target.read(allowed)), "delivered reference replay");
        } finally {
          for (const inactive of unrelated) inactive.revoke();
        }
      }

      const expired = select();
      now += IRIS_SAMPLE_TTL_MS;
      deny(!(await target.read(expired)), "expired before read");
      const expiresBeforeDelivery = select();
      check(await target.read(expiresBeforeDelivery), "read before expiry");
      ++scopedReads;
      now += IRIS_SAMPLE_TTL_MS;
      deny(!target.deliver(expiresBeforeDelivery), "expired before delivery");
      const replaced = select();
      const replacement = select();
      deny(!(await target.read(replaced)) && !target.deliver(replaced), "selection replaced");

      // Repeat while an actual file read is in flight, then change the live grant.
      const inFlight = target.read(replacement);
      grants.delete(credential);
      deny(!(await inFlight) && !target.deliver(replacement), "revoked in flight");
      grants.set(credential, subjectA);
      deny(!(await target.read(replacement)), "observed revocation invalidates old reference after regrant");
      const staged = select();
      check(await target.read(staged), "read before revocation");
      ++scopedReads;
      grants.delete(credential);
      deny(!target.deliver(staged), "revoked after read");
      deny(!target.select(selection) && !(await target.read(staged)), "subsequent read after revocation");
      target.revoke();
      grants.set(credential, subjectA);
      deny(!target.select(selection), "revoked target stays closed after regrant");
    } finally {
      target.revoke();
    }
  });
  pi.on("agent_end", () => report({ summaryCalls, checks, unsafeResults, deniedConnections, scopedReads, deliveries, denials, workload }));
}

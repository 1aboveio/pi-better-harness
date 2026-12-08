// Generated fixed launch domain from packages/pi-better-subagents/managed-launch-bootstrap.mjs. Do not edit directly.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { processStartToken } from "./process-identity.mjs";
import { launchDigest } from "./launch-digest.mjs";
/** Runs before the Pi CLI or any worker extension can execute task code. */
export function verifyManagedBootstrap(env = process.env) {
    if (!env.PI_MANAGED_SUBAGENT)
        return;
    const proof = JSON.parse(env.PI_MANAGED_SUBAGENT);
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    const db = new DatabaseSync(proof.path);
    db.exec("PRAGMA busy_timeout=5000");
    db.exec("BEGIN IMMEDIATE");
    try {
        const meta = new Map(db.prepare(`SELECT key,value FROM schema_meta WHERE key IN
            ('schema_version','coordination_layout','coordination_protocol_min','operation_record_version')`).all().map(({ key, value }) => [key, value]));
        const compatible = meta.size === 1 || (meta.get("coordination_layout") === "1"
            && meta.get("coordination_protocol_min") === "1" && meta.get("operation_record_version") === "1");
        if (meta.get("schema_version") !== "4" || !compatible) {
            throw new Error("coordination-compatibility: managed worker requires the compatible schema-4 coordinator layout");
        }
        const epoch = db.prepare("SELECT epoch FROM subagent_management WHERE singleton=1").get()?.epoch;
        const row = db.prepare("SELECT * FROM subagent_launch_intents WHERE owner=? AND request_key=?").get(proof.owner, proof.key);
        if (!row || epoch !== proof.epoch || row.epoch !== epoch)
            throw new Error("Managed launch epoch/token is no longer admitted");
        if (row.state !== "accepted" && row.state !== "returned")
            throw new Error("coordination-compatibility: unknown managed launch intent state");
        let attempts;
        try {
            attempts = JSON.parse(row.attempts);
        }
        catch { /* Report the same durable-format refusal. */ }
        if (!Array.isArray(attempts) || attempts.some(value => !value || typeof value.id !== "string" || !value.id
            || (value.state !== "prepared" && value.state !== "spawned"))) {
            throw new Error("coordination-compatibility: unknown managed launch attempt record");
        }
        const attempt = attempts.find(value => value.id === proof.id);
        if (!attempt || attempt.token !== proof.token)
            throw new Error("Managed launch epoch/token is no longer admitted");
        const lease = JSON.parse(readFileSync(attempt.leasePath, "utf8"));
        if (lease.token !== attempt.lease || lease.sessionId !== attempt.sessionId || lease.attemptId !== attempt.id)
            throw new Error("Managed launch writer lease changed");
        if (launchDigest(JSON.parse(readFileSync(attempt.preflightPath, "utf8"))) !== attempt.preflightDigest)
            throw new Error("Managed launch preflight changed");
        if (attempt.policyPath && launchDigest(JSON.parse(readFileSync(attempt.policyPath, "utf8"))) !== attempt.policyDigest)
            throw new Error("Managed launch captured permissions changed");
        if (attempt.bootstrapped || (attempt.pid && attempt.pid !== process.pid))
            throw new Error("Managed launch token already has a writer");
        attempt.bootstrapped = true;
        attempt.writerPid = process.pid;
        attempt.writerStartTime = processStartToken(process.pid);
        if (!attempt.writerStartTime)
            throw new Error("Managed launch cannot prove writer process identity");
        db.prepare("UPDATE subagent_launch_intents SET attempts=? WHERE owner=? AND request_key=?").run(JSON.stringify(attempts), proof.owner, proof.key);
        db.exec("COMMIT");
    }
    catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
    finally {
        db.close();
    }
}
verifyManagedBootstrap();

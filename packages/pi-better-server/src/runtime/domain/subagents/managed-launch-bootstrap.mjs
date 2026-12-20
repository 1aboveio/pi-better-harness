// Generated fixed launch domain from packages/pi-better-subagents/managed-launch-bootstrap.mjs. Do not edit directly.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { processStartToken, sharedProcessStartToken } from "./process-identity.mjs";
import { launchDigest } from "./launch-digest.mjs";
import { basename, isAbsolute } from "node:path";
import { assertRuntimeGenerationLease } from "./runtime-generation-lease.mjs";
import { ownWindowsWorkerTree, windowsExecutionOwnerStatus } from "./shared-windows-native.mjs";
/** Runs before the Pi CLI or any worker extension can execute task code. */
export function verifyManagedBootstrap(env = process.env) {
    if (!env.PI_MANAGED_SUBAGENT)
        return;
    const proof = JSON.parse(env.PI_MANAGED_SUBAGENT);
    const windowsShared = proof.shared === 1 && process.platform === "win32";
    if (proof.shared === 1 && (proof.generationLease || windowsShared))
        assertRuntimeGenerationLease(4);
    if (windowsShared) {
        if (!process.connected)
            throw new Error("Shared Subagent has no Windows foreground ownership channel");
        process.once("disconnect", () => process.exit(1));
        process.channel?.unref();
        ownWindowsWorkerTree();
    }
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    const db = new DatabaseSync(proof.path);
    // This connection writes only the launch journal, after checking the exact epoch and lease.
    db.function?.("background_retention_writer_v1", () => 1);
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
        if (proof.shared !== undefined) {
            // Both shared layouts use the same launch journal and writer proof.
            if (proof.shared !== 1 || meta.size !== 4 || !db.prepare("SELECT 1 FROM schema_meta WHERE key='shared_background_layout' AND value IN ('1','2')").get()
                || basename(proof.path) === "operation-coordinator.sqlite")
                throw new Error("coordination-compatibility: shared Subagent worker requires private shared layout");
            const row = db.prepare(`SELECT a.data,i.writer FROM shared_subagent_attempts_v1 a
                JOIN shared_subagent_intents_v1 i USING(owner,key) JOIN shared_subagent_slots_v1 s ON s.slot=a.slot AND s.id=a.id
                WHERE a.id=? AND a.owner=? AND a.key=? AND a.outcome IS NULL`).get(proof.id, proof.owner, proof.key);
            if (!row)
                throw new Error("Shared Subagent attempt is no longer admitted");
            const writer = JSON.parse(row.writer);
            const attempt = JSON.parse(row.data);
            const writerVerified = windowsShared
                ? windowsExecutionOwnerStatus(writer.pid, writer.start) === "verified"
                : Boolean(writer.start && sharedProcessStartToken(writer.pid) === writer.start);
            if (!writerVerified || attempt.token !== proof.token || (windowsShared && writer.pid !== process.ppid)) {
                throw new Error("Shared Subagent owner or launch token changed");
            }
            if (attempt.sdkMain !== undefined && (typeof attempt.sdkMain !== "string" || !isAbsolute(attempt.sdkMain))) {
                throw new Error("Invalid admitted Pi SDK entry");
            }
            validateWriter(attempt);
            attempt.sharedWriterStart = sharedProcessStartToken(process.pid);
            if (!attempt.sharedWriterStart)
                throw new Error("Shared Subagent worker identity is unavailable");
            db.prepare("UPDATE shared_subagent_attempts_v1 SET data=? WHERE id=?").run(JSON.stringify(attempt), proof.id);
            db.exec("COMMIT");
            return attempt.sdkMain;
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
        validateWriter(attempt);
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
function validateWriter(attempt) {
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
}
export const admittedSdkMain = verifyManagedBootstrap();

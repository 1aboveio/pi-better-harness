// Generated canonical coordinator. Do not edit directly.
import { createHash, randomBytes } from "node:crypto";
import { assertManagedLaunchRecoveryRecords, RECORD_STATES } from "./compatibility.mjs";
import { StoreError } from "./errors.mjs";
import { chargeSubagentDelegation, remainingSubagentStarts } from "./subagent-delegation.mjs";
function decodeAttempts(raw) {
    let attempts;
    try {
        attempts = JSON.parse(raw);
    }
    catch { /* Report the same durable-format refusal. */ }
    if (!Array.isArray(attempts) || attempts.some(attempt => !attempt || typeof attempt.id !== "string" || !attempt.id
        || !RECORD_STATES.launchAttempt.includes(attempt.state))) {
        throw new StoreError("coordination-compatibility", "Unknown managed launch attempt record. The intent is left in place.");
    }
    return attempts;
}
function checkedIntent(row) {
    const intent = row;
    if (!RECORD_STATES.launchIntent.includes(intent.state)) {
        throw new StoreError("coordination-compatibility", "Unknown managed launch intent state. The intent is left in place.");
    }
    decodeAttempts(intent.attempts);
    return intent;
}
/** Fixed launch journal on the coordinator's existing connection and transaction. */
export class SubagentLaunchJournal {
    context;
    alive;
    constructor(context, alive) {
        this.context = context;
        this.alive = alive;
    }
    get db() { this.alive(); return this.context.db; }
    transaction(run) { this.alive(); return this.context.transaction(run); }
    epoch(instance) {
        return this.transaction(() => {
            const previous = this.db.prepare("SELECT * FROM subagent_management WHERE singleton=1").get();
            if (previous?.instance === instance)
                return Number(previous.epoch);
            const epoch = (Number(previous?.epoch ?? 0)) + 1;
            this.db.prepare("INSERT OR REPLACE INTO subagent_management VALUES (1, ?, ?)").run(instance, epoch);
            return epoch;
        });
    }
    recoverEpoch(instance, verify) {
        return this.transaction(() => {
            assertManagedLaunchRecoveryRecords(this.context);
            const previous = this.db.prepare("SELECT instance, epoch FROM subagent_management WHERE singleton=1").get();
            const epoch = previous?.instance === instance ? previous.epoch : (previous?.epoch ?? 0) + 1;
            const verified = verify(previous, epoch, this.pendingIntents());
            if (previous?.instance !== instance) {
                this.db.prepare("INSERT INTO subagent_recovery_admission VALUES (?, ?)").run(epoch, instance);
                this.db.prepare("INSERT OR REPLACE INTO subagent_management VALUES (1, ?, ?)").run(instance, epoch);
                this.db.prepare("DELETE FROM subagent_recovery_admission WHERE epoch=?").run(epoch);
            }
            return { epoch, verified };
        });
    }
    current(epoch) {
        if (this.db.prepare("SELECT epoch FROM subagent_management WHERE singleton=1").get()?.epoch !== epoch)
            throw new Error("stale-runtime-epoch");
    }
    chargeDelegation(epoch, delegation, id, continuation) {
        return this.transaction(() => {
            this.current(epoch);
            return chargeSubagentDelegation(this.context, delegation, id, continuation);
        });
    }
    remainingDelegationStarts(root) {
        this.alive();
        return remainingSubagentStarts(this.context, root);
    }
    read(owner, key) {
        const row = this.db.prepare("SELECT * FROM subagent_launch_intents WHERE owner=? AND request_key=?").get(owner, key);
        return row && checkedIntent(row);
    }
    attempt(id) {
        const row = this.db.prepare(`SELECT intent.* FROM subagent_launch_intents intent,
            json_each(intent.attempts) attempt WHERE attempt.type='object' AND json_extract(attempt.value, '$.id')=? LIMIT 1`).get(id);
        return row && decodeAttempts(checkedIntent(row).attempts).find(attempt => attempt.id === id);
    }
    unresolvedAttempts() {
        return this.pendingIntents().flatMap(intent => decodeAttempts(intent.attempts));
    }
    pendingIntents() {
        return this.db.prepare("SELECT * FROM subagent_launch_intents WHERE state='accepted'").all().map(checkedIntent);
    }
    progressKey(owner, key) { return `launch-progress:${createHash('sha256').update(JSON.stringify([owner, key])).digest('hex')}`; }
    progress(owner, key) {
        const row = this.db.prepare('SELECT value FROM coordinator_state WHERE key=?').get(this.progressKey(owner, key));
        return row ? JSON.parse(String(row.value)) : undefined;
    }
    noteProgress(owner, key) {
        const previous = this.progress(owner, key), now = Date.now();
        this.db.prepare('INSERT OR REPLACE INTO coordinator_state (key,value) VALUES (?,?)').run(this.progressKey(owner, key), JSON.stringify({ acceptedAt: previous?.acceptedAt ?? now, lastProgressAt: now }));
    }
    lifecycleReasons(owner, key) {
        const exact = owner !== undefined && key !== undefined ? this.read(owner, key) : undefined;
        const intents = owner !== undefined ? exact?.state === 'accepted' ? [exact] : [] : this.pendingIntents();
        return intents.map(intent => ({ kind: 'task', id: this.progressKey(intent.owner, intent.request_key),
            owner: intent.owner, management: { epoch: intent.epoch }, acceptedAt: this.progress(intent.owner, intent.request_key)?.acceptedAt ?? null,
            lastProgressAt: this.progress(intent.owner, intent.request_key)?.lastProgressAt ?? null, executionDeadline: null, nextDeadline: null,
            attempts: JSON.parse(intent.attempts).map(attempt => ({ id: attempt.id, sessionId: attempt.sessionId,
                state: attempt.state, writer: { pid: attempt.writerPid ?? attempt.pid, start: attempt.writerStartTime ?? attempt.pidStartTime } })),
            recovery: 'drain-accepted-launch-until-journal-return-or-authoritative-handoff' }));
    }
    finishRecovery(owner, key, epoch, result) {
        this.transaction(() => {
            this.current(epoch);
            const intent = this.read(owner, key);
            if (!intent || intent.state !== "accepted" || intent.epoch >= epoch)
                return;
            this.db.prepare("UPDATE subagent_launch_intents SET state='returned', result=? WHERE owner=? AND request_key=? AND state='accepted' AND epoch<?")
                .run(JSON.stringify(result), owner, key, epoch);
        });
    }
    accept(owner, key, digest, epoch) {
        return this.transaction(() => {
            this.current(epoch);
            const prior = this.read(owner, key);
            if (prior) {
                if (prior.digest !== digest)
                    throw new Error("request-conflict: launch key has different content");
                return { prior: true, ...prior };
            }
            this.db.prepare("INSERT INTO subagent_launch_intents VALUES (?, ?, ?, ?, 'accepted', '[]', NULL)").run(owner, key, digest, epoch);
            this.noteProgress(owner, key);
            return this.read(owner, key);
        });
    }
    prepare(owner, key, epoch, input) {
        return this.transaction(() => {
            this.current(epoch);
            const row = this.read(owner, key);
            if (!row || row.epoch !== epoch || row.state !== "accepted")
                throw new Error("Launch intent is not admitted");
            const attempts = JSON.parse(row.attempts);
            if (attempts.some(attempt => attempt.id === input.id))
                throw new Error("Attempt already dispatched; reconcile exact identity");
            const attempt = { ...input, token: randomBytes(32).toString("hex"), state: "prepared" };
            attempts.push(attempt);
            this.db.prepare("UPDATE subagent_launch_intents SET attempts=? WHERE owner=? AND request_key=?").run(JSON.stringify(attempts), owner, key);
            this.noteProgress(owner, key);
            return attempt;
        });
    }
    spawned(owner, key, epoch, id, pid, pidStartTime) {
        this.transaction(() => {
            this.current(epoch);
            const attempts = JSON.parse(this.read(owner, key).attempts);
            const attempt = attempts.find(value => value.id === id);
            if (!attempt || attempt.state !== "prepared")
                throw new Error("Launch publication is ambiguous");
            if (attempt.writerPid && attempt.writerPid !== pid)
                throw new Error("Launch writer does not match spawned process");
            Object.assign(attempt, { state: "spawned", pid, pidStartTime });
            this.db.prepare("UPDATE subagent_launch_intents SET attempts=? WHERE owner=? AND request_key=?").run(JSON.stringify(attempts), owner, key);
            this.noteProgress(owner, key);
        });
    }
    finish(owner, key, epoch, result) {
        this.transaction(() => {
            this.current(epoch);
            const intent = this.read(owner, key);
            if (!intent || intent.epoch !== epoch)
                return;
            this.db.prepare("UPDATE subagent_launch_intents SET state='returned', result=? WHERE owner=? AND request_key=? AND epoch=?").run(JSON.stringify(result), owner, key, epoch);
        });
    }
}

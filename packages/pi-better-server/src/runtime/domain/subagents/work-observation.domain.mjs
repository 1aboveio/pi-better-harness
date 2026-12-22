// Generated fixed launch domain from packages/pi-better-subagents/work-observation.ts. Do not edit directly.
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { socketPathFor, connectWorkClient } from "./shared-work-client.mjs";
import { observedProfile, verifyRuntimeOwner } from "./shared-runtime-profile.domain.mjs";
import { verifyExistingManagedOwner } from "./shared-runtime-fallback-state.domain.mjs";
export const TERMINAL_NAVIGATOR_RETENTION_MS = 30_000;
let client;
let snapshot;
let context;
let transport;
let connecting;
let collecting;
let collectingClient;
let collectionRetry;
let collectionFailures = 0;
let dirty = false;
let retry;
let backoff = 100;
let reconnects = 0;
let failure = "Shared runtime observation is connecting.";
let generation = 0;
let connectionAbort = new AbortController();
const details = new Map();
const pendingDetails = new Set();
let selectedDetail;
let refresh = () => { };
const observationListeners = new Set();
export function onWorkObservation(notify) {
    observationListeners.add(notify);
    return () => { observationListeners.delete(notify); };
}
let directObservation;
export function configureDirectObservation(read) { directObservation = read; }
export function workObservation() { return directObservation ? directObservation() : snapshot; }
export function hasWorkObservationContext() { return context !== undefined; }
export function workObservationStarted() { return Boolean(connecting || client || retry || snapshot); }
export function workObservationFailure() { return snapshot?.reason ?? failure; }
export function embeddedWorkObservation(embedded, read, changed) {
    const current = generation;
    const rows = new Map();
    snapshot = { status: "rebuilding", rows: [], reason: "Waiting for Embedded subagent activity." };
    const activity = (runs, complete = true, observation, goalResults = []) => {
        if (current !== generation)
            return true;
        const active = new Set(runs.map(run => run.id));
        let updated = false;
        for (const id of rows.keys())
            if (!active.has(id)) {
                rows.delete(id);
                updated = true;
            }
        for (const { id, branchId } of runs) {
            if (rows.has(id))
                continue;
            const row = read(id, branchId);
            if (row) {
                rows.set(id, row);
                updated = true;
            }
        }
        const allMetadata = rows.size === runs.length;
        const ready = complete && allMetadata;
        if (!ready && snapshot.status === "rebuilding" && !updated)
            return allMetadata;
        const status = ready ? "ready" : "rebuilding";
        snapshot = { status, rows: [...rows.values()], embedded,
            goalResults, goalResultScope: observation,
            activity: { active: rows.size }, observedAtLocal: Date.now() };
        if (!observation)
            changed();
        for (const notify of observationListeners)
            notify(observation && { ...observation, view: "list" });
        return allMetadata;
    };
    return activity;
}
function degraded(error) {
    failure = String(error);
    snapshot = { ...snapshot, status: "degraded", reason: failure, rows: snapshot?.rows ?? [] };
    refresh();
}
const ownerChanged = (error) => error?.code === "RUNTIME_OWNER_CHANGED";
function reconnectLater(current) {
    if (retry || !context || current !== generation || reconnects >= 3)
        return;
    reconnects++;
    retry = setTimeout(() => {
        retry = undefined;
        void ensureObservation().catch(error => {
            if (current !== generation)
                return;
            degraded(error);
            if (!ownerChanged(error))
                reconnectLater(current);
        });
    }, backoff);
    retry.unref?.();
    backoff = Math.min(2000, backoff * 2);
}
async function collect(candidate, current) {
    if (collectionRetry)
        clearTimeout(collectionRetry);
    collectionRetry = undefined;
    dirty = true;
    if (collecting && collectingClient === candidate)
        return collecting;
    collectingClient = candidate;
    const scope = { ...context.origin, active: true, limit: 200 };
    collecting = (async () => {
        do {
            dirty = false;
            let completed = false;
            for (let attempt = 0; attempt < 2 && !completed; attempt++) {
                try {
                    const anchorScope = { ...context.origin, limit: 1 };
                    const anchor = await candidate.get(anchorScope);
                    const first = await candidate.get(scope);
                    if (current !== generation || candidate !== client)
                        return;
                    if (first.status === "rebuilding") {
                        snapshot = { ...first, rows: snapshot?.rows ?? [] };
                        refresh();
                        break;
                    }
                    const rows = [...first.rows];
                    let cursor = first.nextCursor;
                    while (cursor) {
                        const page = await candidate.get({ ...scope, cursor });
                        if (page.scopeRevision !== first.scopeRevision || page.instanceId !== first.instanceId)
                            throw new Error("resync_required: active pages changed");
                        rows.push(...page.rows);
                        cursor = page.nextCursor;
                    }
                    const endedAfter = Math.min(Date.now() - TERMINAL_NAVIGATOR_RETENTION_MS, snapshot?.observedAtLocal ?? Date.now());
                    const history = await candidate.get({ ...context.origin, active: false, endedAfter, limit: 200 });
                    if (history.instanceId !== first.instanceId)
                        throw new Error("resync_required: history changed");
                    if (current !== generation || candidate !== client)
                        return;
                    const owed = [];
                    let owedCursor;
                    do {
                        const page = await candidate.get({ ...context.origin, pendingRecipient: true, limit: 200, ...(owedCursor ? { cursor: owedCursor } : {}) });
                        if (page.instanceId !== first.instanceId)
                            throw new Error("resync_required: recipient page changed");
                        owed.push(...page.rows);
                        owedCursor = page.nextCursor;
                    } while (owedCursor);
                    if (current !== generation || candidate !== client)
                        return;
                    const historyRows = [...history.rows];
                    let historyCursor = history.nextCursor;
                    while (historyCursor) {
                        const page = await candidate.get({ ...context.origin, active: false, endedAfter, limit: 200, cursor: historyCursor });
                        if (page.scopeRevision !== history.scopeRevision || page.instanceId !== first.instanceId)
                            throw new Error("resync_required: history pages changed");
                        historyRows.push(...page.rows);
                        historyCursor = page.nextCursor;
                    }
                    if (current !== generation || candidate !== client)
                        return;
                    const confirmed = await candidate.get(anchorScope);
                    if (current !== generation || candidate !== client)
                        return;
                    if (confirmed.instanceId !== anchor.instanceId || confirmed.scopeRevision !== anchor.scopeRevision)
                        throw new Error("resync_required: conversation changed during collection");
                    const allRows = [...new Map([...rows, ...historyRows, ...owed].map(row => [row.meta.id, row])).values()];
                    snapshot = { ...first, scopeRevision: anchor.scopeRevision, seq: anchor.seq, observedRevisionVector: anchor.observedRevisionVector, rows: allRows, nextCursor: undefined,
                        observedAtLocal: Date.now(),
                        totalMatching: first.totalMatching + history.totalMatching, activity: { active: rows.length } };
                    collectionFailures = 0;
                    completed = true;
                    refresh();
                }
                catch (error) {
                    if (current !== generation || candidate !== client)
                        return;
                    if (attempt === 1 || candidate.closed) {
                        degraded(error);
                        if (current !== generation || candidate !== client || candidate.closed)
                            return;
                        const message = error instanceof Error ? error.message : String(error);
                        if (!dirty && /^(?:runtime-(?:timeout|overloaded|unhealthy)|resync_required):/.test(message) && collectionFailures < 3) {
                            const wait = 100 * 2 ** collectionFailures++;
                            collectionRetry = setTimeout(() => {
                                collectionRetry = undefined;
                                if (current === generation && candidate === client && !candidate.closed)
                                    void collect(candidate, current).catch(error => { if (current === generation && candidate === client)
                                        degraded(error); });
                            }, wait);
                            collectionRetry.unref?.();
                        }
                        break;
                    }
                }
            }
        } while (dirty && current === generation && candidate === client && !candidate.closed);
    })().finally(() => { if (current === generation && collectingClient === candidate)
        collecting = undefined; });
    return collecting;
}
async function openTransport(agentDir, signal, owner, verifyExisting = false) {
    const existingOwner = verifyExisting && !owner
        ? await verifyExistingManagedOwner(agentDir, new URL("./runtime-client/src/runtime/", import.meta.url)) : undefined;
    signal?.throwIfAborted();
    const root = existingOwner?.agentDir ?? await realpath(agentDir);
    const registration = existingOwner ?? JSON.parse(await readFile(join(root, "server-registration-v1.json"), { encoding: "utf8", signal }));
    if (!existingOwner && (registration.version !== 1 || registration.agentDir !== root))
        throw new Error("Invalid canonical runtime registration");
    const candidate = await connectWorkClient(socketPathFor(registration.serverDir), root, [], { signal, timeoutMs: 2500 });
    try {
        const hello = await candidate.ready;
        verifyRuntimeOwner(owner ?? existingOwner, registration.serverDir, hello.instanceId, hello.build?.contentId);
    }
    catch (error) {
        candidate.close();
        throw error;
    }
    return candidate;
}
function getTransport() {
    if (transport)
        return transport;
    const pending = openTransport(context.agentDir, connectionAbort.signal, context.owner);
    transport = pending;
    const forget = () => { if (transport === pending)
        transport = undefined; };
    void pending.then(candidate => {
        if (transport !== pending) {
            candidate.close();
            return;
        }
        candidate.onChange(() => { if (candidate.closed)
            forget(); });
        if (candidate.closed)
            forget();
    }, forget);
    return pending;
}
export function warmWorkRuntime() {
    if (context)
        void getTransport().catch(() => { });
}
async function connectObservation(current) {
    const saved = context;
    const candidate = await getTransport();
    if (current !== generation) {
        candidate.close();
        return;
    }
    client = candidate;
    candidate.onChange(() => {
        if (current !== generation || candidate !== client)
            return;
        collectionFailures = 0;
        if (candidate.closed) {
            details.clear();
            pendingDetails.clear();
            degraded(candidate.snapshot?.reason ?? "runtime-unavailable: disconnected; resync required");
            reconnectLater(current);
        }
        else
            void collect(candidate, current).catch(error => { if (current === generation)
                degraded(error); });
    });
    try {
        await candidate.subscribe({ ...saved.origin, limit: 200 });
    }
    catch (error) {
        if (client === candidate)
            client = undefined;
        candidate.close();
        throw error;
    }
    if (candidate.snapshot?.status === "rebuilding")
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { stop(); reject(new Error("Runtime scope is still rebuilding; retry the observation.")); }, 5000);
            const stop = candidate.onChange(value => {
                if (value.status !== "rebuilding") {
                    stop();
                    clearTimeout(timer);
                    resolve();
                }
            });
        });
    await collect(candidate, current);
    if (candidate.closed)
        throw new Error("runtime-unavailable: disconnected; resync required");
    if (current === generation) {
        backoff = 100;
        reconnects = 0;
        if (retry)
            clearTimeout(retry);
        retry = undefined;
    }
}
export function configureWorkObservation(agentDir, origin, changed, owner) {
    if (context)
        stopWorkObservation();
    let published;
    context = { agentDir, origin, owner };
    refresh = () => {
        changed();
        const previous = published;
        published = snapshot;
        const publication = { workspace: origin.cwd, sessionId: origin.sessionId, view: "list",
            revision: JSON.stringify([snapshot?.instanceId, snapshot?.scopeRevision, snapshot?.status, snapshot?.reason]) };
        if (previous?.instanceId === snapshot?.instanceId && previous?.status === snapshot?.status && previous?.reason === snapshot?.reason) {
            const old = new Map(previous?.rows.map((row) => [row.meta.id, row]));
            const affected = new Set();
            for (const row of snapshot?.rows ?? []) {
                const prior = old.get(row.meta.id);
                old.delete(row.meta.id);
                if (prior?.sourceRevision === row.sourceRevision && prior)
                    continue;
                if (prior)
                    affected.add(prior.meta.callbackOrigin?.branchId ?? undefined);
                affected.add(row.meta.callbackOrigin?.branchId ?? undefined);
            }
            for (const row of old.values())
                affected.add(row.meta.callbackOrigin?.branchId ?? undefined);
            if (!affected.has(undefined))
                publication.branchIds = [...affected];
        }
        for (const notify of observationListeners)
            notify(publication);
    };
}
export async function activateWorkObservation() {
    if (!context)
        return;
    const current = generation;
    try {
        await ensureObservation();
    }
    catch (error) {
        if (current === generation) {
            degraded(error);
            if (!ownerChanged(error))
                reconnectLater(current);
        }
    }
}
export async function startWorkObservation(agentDir, origin, changed) {
    configureWorkObservation(agentDir, origin, changed);
    await activateWorkObservation();
}
async function ensureObservation() {
    if (connecting)
        return connecting;
    if (client && !client.closed)
        return;
    if (!context)
        throw new Error("Managed observation is unavailable in this session.");
    const current = generation;
    connecting = connectObservation(current).finally(() => { if (current === generation)
        connecting = undefined; });
    return connecting;
}
async function query(scope, exact = false) {
    const current = generation;
    const signal = connectionAbort.signal;
    const root = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    const profile = observedProfile(root);
    if (profile?.restartRequired("subagents"))
        throw profile.componentUnavailable("subagents");
    const startup = profile && await profile.start();
    if (current !== generation)
        throw new Error("runtime-unavailable: observation closed");
    if (!context) {
        const owner = startup?.managed.status === "available" ? startup.managed.owner : undefined;
        const candidate = await openTransport(root, signal, owner, true);
        try {
            return await candidate.get(scope);
        }
        finally {
            candidate.close();
        }
    }
    for (let attempt = 0;; attempt++) {
        let candidate;
        try {
            if (exact)
                candidate = await getTransport();
            else {
                await ensureObservation();
                candidate = client;
            }
            if (current !== generation)
                throw new Error("runtime-unavailable: observation closed");
            return await candidate.get(scope);
        }
        catch (error) {
            if (ownerChanged(error) || current !== generation || (candidate && !candidate.closed) || attempt === 1)
                throw error;
        }
    }
}
export async function observedAssignment(id) {
    const observation = await query({ id, limit: 1 }, true);
    const row = observation.rows[0];
    if (!row && observation.status === "rebuilding")
        return { assignment: undefined, snapshot: observation };
    if (!row)
        throw new Error(observation.status === "ready" ? `No shared observation for ${id}` : observation.reason);
    return { assignment: row.assignment, snapshot: observation };
}
export async function observedList(scope) { return query(scope); }
export function stopWorkObservation() {
    directObservation = undefined;
    selectedDetail?.stop();
    generation++;
    context = undefined;
    if (collectionRetry)
        clearTimeout(collectionRetry);
    collectionRetry = undefined;
    collectionFailures = 0;
    connectionAbort.abort();
    connectionAbort = new AbortController();
    if (retry)
        clearTimeout(retry);
    retry = undefined;
    const pending = transport;
    transport = undefined;
    void pending?.then(candidate => candidate.close(), () => { });
    client?.close();
    client = undefined;
    snapshot = undefined;
    connecting = undefined;
    collecting = undefined;
    collectingClient = undefined;
    dirty = false;
    details.clear();
    pendingDetails.clear();
    backoff = 100;
    reconnects = 0;
}
function detailRow(value) {
    const row = value.rows[0];
    return value.status === "degraded" ? { ...row, observationError: value.reason } : row;
}
export function observeWorkDetail(id, changed, scope) {
    selectedDetail?.stop();
    if (!context)
        return () => { };
    const controller = new AbortController();
    let connection;
    let retry;
    let delay = 100;
    let reconnects = 0;
    const view = { id, row: details.get(id)?.row, stop() {
            if (selectedDetail !== view)
                return;
            selectedDetail = undefined;
            clearTimeout(retry);
            controller.abort();
            connection?.close();
            details.delete(id);
        } };
    selectedDetail = view;
    async function connect() {
        try {
            if (!context)
                throw new Error("Shared runtime observation is connecting.");
            const candidate = await openTransport(context.agentDir, controller.signal, context.owner);
            if (selectedDetail !== view) {
                candidate.close();
                return;
            }
            connection = candidate;
            candidate.onChange(value => {
                if (selectedDetail !== view || connection !== candidate)
                    return;
                if (candidate.closed) {
                    disconnected(value?.reason);
                    return;
                }
                view.row = detailRow(value);
                delay = 100;
                reconnects = 0;
                const branchId = view.row?.meta?.callbackOrigin?.branchId;
                if (scope)
                    changed({ workspace: scope.workspace, sessionId: scope.sessionId, id, branchId, view: "detail",
                        revision: JSON.stringify([value.instanceId, value.scopeRevision, value.status, value.reason]) });
                else
                    changed();
            });
            try {
                await candidate.subscribe({ ...context.origin, id, detail: true, limit: 1 });
            }
            catch (error) {
                if (connection !== candidate || selectedDetail !== view)
                    return;
                if (candidate.closed || /runtime-(?:unavailable|timeout|overloaded|unhealthy)/.test(String(error)))
                    throw error;
                connection = undefined;
                candidate.close();
                view.row = { ...view.row, observationError: String(error) };
                changed();
            }
        }
        catch (error) {
            disconnected(error);
        }
    }
    function disconnected(error) {
        if (selectedDetail !== view || retry)
            return;
        const previous = connection;
        connection = undefined;
        previous?.close();
        view.row = { observationError: String(error) };
        if (!ownerChanged(error) && reconnects++ < 3) {
            retry = setTimeout(() => { retry = undefined; void connect(); }, delay).unref();
            delay = Math.min(delay * 2, 2000);
        }
        changed();
    }
    void connect();
    return view.stop;
}
export function requestWorkDetail(id) {
    if (selectedDetail?.id === id)
        return selectedDetail.row;
    const cached = details.get(id);
    const seq = snapshot?.seq;
    const instanceId = snapshot?.instanceId;
    if ((cached && cached.seq === seq && cached.instanceId === instanceId) || pendingDetails.has(id) || !client)
        return cached?.row;
    pendingDetails.add(id);
    const current = generation;
    void query({ id, detail: true, limit: 1 }).then(value => {
        if (current !== generation)
            return;
        details.set(id, { seq, instanceId, row: detailRow(value) });
        if (details.size > 16)
            details.delete(details.keys().next().value);
    }).catch(error => {
        if (current !== generation)
            return;
        failure = String(error);
        details.set(id, { seq, instanceId, row: { ...cached?.row, observationError: failure } });
    }).finally(() => {
        if (current !== generation)
            return;
        pendingDetails.delete(id);
        refresh();
    });
    return cached?.row;
}

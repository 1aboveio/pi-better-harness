// Generated fixed launch domain from packages/pi-better-background-tasks/src/work-observation.ts. Do not edit directly.
import { socketPathFor } from "./shared-work-client.mjs";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { cursorKind } from "./shared-log-utils.domain.mjs";
import { observedProfile, verifyRuntimeOwner, waitForProfile } from "./shared-runtime-profile.domain.mjs";
const hostedClients = new WeakSet();
const connectionAborts = new WeakMap();
const clients = new WeakMap();
const generations = new WeakMap();
const listeners = new WeakMap();
const subscribedClients = new WeakMap();
const activityScopes = new WeakMap();
export async function backgroundGoalObservation(pi, ctx, cachedOnly = false) {
    const scope = { background: true, cwd: ctx.cwd, sessionId: ctx.sessionManager?.getSessionId(), processId: process.pid };
    const key = JSON.stringify(scope);
    if (cachedOnly) {
        const client = subscribedClients.get(pi);
        return client && !client.closed && activityScopes.get(client) === key ? client.snapshot : undefined;
    }
    return (await subscribeBackgroundObservation(pi, ctx)).snapshot;
}
export async function subscribeBackgroundObservation(pi, ctx) {
    const scope = { background: true, cwd: ctx.cwd, sessionId: ctx.sessionManager?.getSessionId(), processId: process.pid };
    const key = JSON.stringify(scope);
    const client = await observationClient(pi, scope);
    if (activityScopes.get(client) !== key) {
        await client.subscribe(scope);
        activityScopes.set(client, key);
    }
    return client;
}
export function onBackgroundObservation(pi, notify) {
    let set = listeners.get(pi);
    if (!set) {
        set = new Set();
        listeners.set(pi, set);
    }
    set.add(notify);
    return () => { set.delete(notify); };
}
export function backgroundListNeedsHistory(params) {
    return params.all === true || params.limit !== undefined || params.status !== undefined
        || typeof params.cursor === "string" && cursorKind(params.cursor) !== "s";
}
export function backgroundObservation(pi, ctx, history = false, all = false, page, wait) {
    const scope = { background: true, cwd: ctx.cwd, sessionId: ctx.sessionManager?.getSessionId(), processId: process.pid };
    const generation = generations.get(pi) ?? 0;
    const read = async (retry) => {
        if ((generations.get(pi) ?? 0) !== generation)
            throw new Error("runtime-unavailable: client closed");
        const connection = observationClient(pi, scope);
        const client = await connection;
        if ((generations.get(pi) ?? 0) !== generation)
            throw new Error("runtime-unavailable: client closed");
        try {
            const deadline = Date.now() + (wait?.timeoutMs ?? 20000);
            for (;;) {
                wait?.signal?.throwIfAborted();
                checkGeneration();
                const snapshot = await client.get({ ...scope, backgroundHistory: history, backgroundAll: all, ...page });
                if (!history || snapshot.status !== "rebuilding" || Date.now() >= deadline)
                    return snapshot;
                await delay(wait ? 100 : 20, undefined, { signal: wait?.signal });
            }
        }
        catch (error) {
            if (!retry || hostedClients.has(client) || !client.closed || (generations.get(pi) ?? 0) !== generation)
                throw error;
            if (clients.get(pi) === connection)
                clients.delete(pi);
            return read(false);
        }
    };
    const checkGeneration = () => { if ((generations.get(pi) ?? 0) !== generation)
        throw new Error("runtime-unavailable: client closed"); };
    return read(true);
}
function observationClient(pi, scope) {
    const generation = generations.get(pi) ?? 0;
    const checkOpen = () => {
        if ((generations.get(pi) ?? 0) !== generation)
            throw new Error("runtime-unavailable: client closed");
    };
    let pending = clients.get(pi);
    if (!pending) {
        const controller = new AbortController();
        connectionAborts.set(pi, controller);
        pending = (async () => {
            let hosted;
            let rejected;
            pi.events?.emit("pi-better-runtime:connect", {
                accept: (client) => { hosted = client; }, reject: (error) => { rejected = error; },
            });
            if (rejected)
                throw rejected;
            if (hosted) {
                hostedClients.add(hosted);
                hosted.onChange(() => { for (const notify of listeners.get(pi) ?? [])
                    notify(); });
                try {
                    await hosted.subscribe(scope);
                    activityScopes.set(hosted, JSON.stringify({ ...scope, processId: process.pid }));
                    checkOpen();
                    subscribedClients.set(pi, hosted);
                    return hosted;
                }
                catch (error) {
                    hosted.close();
                    throw error;
                }
            }
            const root = await realpath(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
            const profile = observedProfile(root);
            const startup = profile && await waitForProfile(profile, controller.signal);
            const embedded = startup?.backends.backgroundTasks === "embedded" ? profile?.embedded() : undefined;
            if (startup && !embedded && (startup.managed.status !== "available" || startup.backends.backgroundTasks !== "managed")) {
                throw startup.backends.backgroundTasks === "direct" ? new Error("Background Tasks use Direct in this process.")
                    : profile.componentUnavailable("backgroundTasks");
            }
            const registration = embedded ? undefined : JSON.parse(await readFile(join(root, "server-registration-v1.json"), { encoding: "utf8", signal: controller.signal }));
            if (!embedded && (registration.version !== 1 || registration.agentDir !== root))
                throw new Error("Invalid canonical runtime registration");
            const module = new URL("./shared-work-client.mjs", import.meta.url).href;
            const { connectWorkClient } = await import(module);
            const connect = async () => {
                checkOpen();
                const client = embedded ? profile.connectEmbeddedObservation() : await connectWorkClient(socketPathFor(registration.serverDir), root, ["runtime-background-state-v1"], {
                    signal: controller.signal, timeoutMs: 2500,
                });
                let subscribed = false;
                client.onChange(() => {
                    if (!subscribed || clients.get(pi) !== pending)
                        return;
                    if (client.closed)
                        clients.delete(pi);
                    for (const notify of listeners.get(pi) ?? [])
                        notify();
                });
                try {
                    const hello = await client.ready;
                    if (!embedded)
                        verifyRuntimeOwner(startup?.managed.status === "available" ? startup.managed.owner : undefined, registration.serverDir, hello.instanceId, hello.build?.contentId);
                    checkOpen();
                    await client.subscribe(scope);
                    checkOpen();
                }
                catch (error) {
                    client.close();
                    throw error;
                }
                subscribedClients.set(pi, client);
                subscribed = true;
                activityScopes.set(client, JSON.stringify({ ...scope, processId: process.pid }));
                return client;
            };
            return connect();
        })().catch(error => {
            checkOpen();
            throw error;
        });
        clients.set(pi, pending);
        pending.catch(() => { if (clients.get(pi) === pending)
            clients.delete(pi); });
    }
    return pending;
}
export function closeBackgroundObservation(pi) {
    subscribedClients.delete(pi);
    generations.set(pi, (generations.get(pi) ?? 0) + 1);
    connectionAborts.get(pi)?.abort();
    connectionAborts.delete(pi);
    const pending = clients.get(pi);
    clients.delete(pi);
    void pending?.then(client => client.close(), () => { });
}

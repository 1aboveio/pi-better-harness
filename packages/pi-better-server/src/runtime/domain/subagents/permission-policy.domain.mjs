// Generated fixed launch domain from packages/pi-better-subagents/permission-policy.ts. Do not edit directly.
import { defaultSubagentTools, parseSubagentTools } from "./shared-task-tools.domain.mjs";
export const SANDBOX_POLICY_CHANNEL = "pi-better-sandbox:policy";
export const SANDBOX_POLICY_REQUEST_CHANNEL = "pi-better-sandbox:policy-request";
export const MAX_COMMAND_TIMEOUT_SECONDS = 2_147_483;
export function isCommandTimeoutSeconds(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_COMMAND_TIMEOUT_SECONDS;
}
export function resolveCommandSettings(permissions) {
    return Object.freeze({
        shell: permissions?.shell !== false,
        commandTimeoutSeconds: isCommandTimeoutSeconds(permissions?.commandTimeoutSeconds)
            ? permissions.commandTimeoutSeconds
            : null,
    });
}
const mirrors = new WeakMap();
function busOf(pi) {
    const bus = pi?.events;
    if (!bus || typeof bus !== "object")
        return undefined;
    const candidate = bus;
    return typeof candidate.on === "function" && typeof candidate.emit === "function" ? candidate : undefined;
}
function profile(value) {
    if (!value || typeof value !== "object")
        throw new Error("Invalid sandbox permission profile.");
    const p = value;
    const credential = (v) => v === "off" || v === "read" || v === "read-write";
    const access = (v) => credential(v) || v === "write";
    if (typeof p.enabled !== "boolean" || typeof p.commands !== "boolean" || typeof p.network !== "boolean" ||
        !access(p.projectFiles) || !access(p.outsideProject) || !credential(p.storedCredentials) ||
        (p.processAccess !== undefined && p.processAccess !== "off" && p.processAccess !== "read") ||
        (p.shell !== undefined && typeof p.shell !== "boolean") ||
        (p.commandTimeoutSeconds !== undefined && p.commandTimeoutSeconds !== null && !isCommandTimeoutSeconds(p.commandTimeoutSeconds))) {
        throw new Error("Invalid sandbox permission profile; update permissions in the sandbox UI.");
    }
    return Object.freeze({
        enabled: p.enabled, commands: p.commands, network: p.network,
        projectFiles: p.projectFiles, outsideProject: p.outsideProject, storedCredentials: p.storedCredentials,
        ...(p.processAccess === undefined ? {} : { processAccess: p.processAccess }),
        ...(p.shell === undefined ? {} : { shell: p.shell }),
        ...(p.commandTimeoutSeconds === undefined ? {} : { commandTimeoutSeconds: p.commandTimeoutSeconds }),
    });
}
function backgroundPolicy(value) {
    if (!value || typeof value !== 'object')
        throw new Error('Invalid Background policy snapshot');
    const p = value;
    if (!['inactive', 'enabled', 'disabled', 'unavailable', 'failed'].includes(String(p.state)))
        throw new Error('Invalid Background policy state');
    return Object.freeze({ state: String(p.state), ...(p.permissions ? { permissions: profile(p.permissions) } : {}),
        ...(typeof p.writableRoot === 'string' ? { writableRoot: p.writableRoot } : {}),
        ...(Array.isArray(p.denyWrite) && p.denyWrite.every(item => typeof item === 'string') ? { denyWrite: [...p.denyWrite] } : {}),
        ...(typeof p.reason === 'string' ? { reason: p.reason } : {}) });
}
function readPolicy(data) {
    if (!data || typeof data !== "object")
        return undefined;
    const p = data;
    if (!["inactive", "enabled", "disabled", "unavailable", "failed"].includes(String(p.state)))
        return undefined;
    return Object.freeze({
        ...(p.background === undefined ? {} : { backgroundPolicy: backgroundPolicy(p.background) }),
        ...(p.permissions === undefined ? {} : { permissions: profile(p.permissions) }),
        ...(p.subagentPermissions === undefined ? {} : { subagentPermissions: profile(p.subagentPermissions) }),
        ...(p.subagentTools === undefined ? {} : { subagentTools: parseSubagentTools(p.subagentTools) }),
    });
}
export function observeSandboxPermissions(pi) {
    const bus = busOf(pi);
    if (!bus || mirrors.has(bus))
        return;
    const mirror = { listeners: new Set() };
    mirrors.set(bus, mirror);
    bus.on(SANDBOX_POLICY_CHANNEL, (data) => {
        try {
            const next = readPolicy(data);
            if (!next)
                return;
            mirror.policy = next;
            mirror.error = undefined;
        }
        catch (error) {
            mirror.error = error;
        }
        for (const listener of [...mirror.listeners])
            listener(mirror.policy, mirror.error !== undefined);
    });
    bus.emit(SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
}
export function watchSandboxPermissions(pi, listener) {
    const bus = busOf(pi);
    const mirror = bus ? mirrors.get(bus) : undefined;
    if (!mirror)
        return () => { };
    mirror.listeners.add(listener);
    return () => { mirror.listeners.delete(listener); };
}
export function currentSandboxPermissions(pi) {
    observeSandboxPermissions(pi);
    const bus = busOf(pi);
    if (!bus)
        return undefined;
    bus.emit(SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
    const mirror = mirrors.get(bus);
    if (mirror?.error)
        throw mirror.error;
    return mirror?.policy;
}
export function resolveSubagentPermissions(pi, requestedSandbox, saved) {
    const snapshot = currentSandboxPermissions(pi);
    const tools = snapshot?.subagentTools ?? defaultSubagentTools();
    if (snapshot?.permissions?.enabled && !snapshot.permissions.commands) {
        throw new Error("Main sandbox profile disables commands. Enable commands in the sandbox UI before launching a subagent.");
    }
    const child = snapshot?.subagentPermissions;
    const requested = saved?.sandbox ?? requestedSandbox;
    if (child?.enabled && requested === false) {
        if (saved) {
            throw new Error(`Cannot continue ${saved.runId}: the saved launch recipe has confinement Off, but the current Subagents profile requires it On. Launch a new run with a new recipe.`);
        }
        throw new Error("Subagent sandbox is enforced by the human-enabled profile; sandbox:false cannot bypass it. Change Subagents permissions in the sandbox UI.");
    }
    const sandboxEnabled = child?.enabled === true || requested === true;
    const activationSource = saved ? "saved launch recipe"
        : child?.enabled ? "current Subagents profile"
            : requestedSandbox !== undefined ? "launch request"
                : child ? "current Subagents profile" : "default (no Subagents profile)";
    if (!child || !sandboxEnabled)
        return { sandboxEnabled, enforced: false, activationSource, tools };
    if (!child.enabled)
        return { sandboxEnabled, enforced: true, activationSource, inactiveProfile: true, tools };
    const { enabled: _enabled, ...permissions } = child;
    return { sandboxEnabled, enforced: true, activationSource, permissions, tools };
}
export function effectiveWorkerProcessAccess(plan) {
    return plan.inactiveProfile ? "read" : plan.permissions?.processAccess ?? "off";
}
export function describeSubagentProcessPolicy(plan, platform) {
    const activation = `Worker confinement: ${plan.sandboxEnabled ? "On" : "Off"} (${plan.activationSource}).`;
    const refresh = plan.activationSource === "saved launch recipe"
        ? " Changing confinement requires a new run with a new recipe."
        : "";
    if (!plan.sandboxEnabled)
        return `${activation} No worker task-sandbox process policy is applied.${refresh}`;
    const access = effectiveWorkerProcessAccess(plan) === "read" ? "Read" : "Off";
    const source = plan.inactiveProfile ? "task sandbox defaults; Subagents profile Off"
        : plan.permissions ? "current Subagents profile" : "default (no Subagents profile)";
    const macOS = platform === "darwin" ? " macOS Seatbelt can deny absolute /bin/ps even with Process Read." : "";
    return `${activation} Worker Process access: ${access} (${source}).${refresh}${macOS}`;
}
export const EXECUTION_ADAPTER_REQUEST_CHANNEL = "pi-better-subagents:execution-adapter-request";
export const EXECUTION_ADAPTER_VERSION = 1;
const installations = new WeakMap();
export function announceExecutionAdapter(pi, options) {
    const bus = busOf(pi);
    if (!bus)
        return;
    installations.get(bus)?.shutdown();
    const { parametersFor } = options;
    const answerable = options.runApplication === true;
    const unsubscribe = bus.on(EXECUTION_ADAPTER_REQUEST_CHANNEL, (data) => {
        if (!answerable)
            return;
        const request = (data ?? {});
        if (request.version !== EXECUTION_ADAPTER_VERSION || typeof request.name !== "string" ||
            typeof request.reply !== "function")
            return;
        const parameters = parametersFor(request.name);
        if (parameters)
            request.reply(Object.freeze({ version: EXECUTION_ADAPTER_VERSION, parameters }));
    });
    let active = true;
    const installation = {
        shutdown() {
            if (!active)
                return;
            active = false;
            if (installations.get(bus) === installation)
                installations.delete(bus);
            if (typeof unsubscribe === "function")
                unsubscribe();
        },
    };
    installations.set(bus, installation);
    const onLifecycle = pi?.on;
    if (typeof onLifecycle === "function") {
        onLifecycle.call(pi, "session_shutdown", installation.shutdown);
    }
}

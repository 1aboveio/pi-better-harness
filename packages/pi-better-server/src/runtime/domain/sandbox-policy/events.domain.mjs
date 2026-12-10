// Generated fixed launch domain from packages/pi-better-sandbox/events.ts. Do not edit directly.
export const FOREGROUND_SANDBOX_POLICY_CHANNEL = "pi-better-sandbox:policy";
export const FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL = "pi-better-sandbox:policy-request";
export function freezePolicy(status, background = status) {
    return Object.freeze({
        ...status,
        state: status.state === "inactive" ? "disabled" : status.state,
        denyWrite: Object.freeze([...status.denyWrite]),
        ...(status.permissions ? { permissions: Object.freeze({ ...status.permissions }) } : {}),
        background: Object.freeze({
            state: background.state === "inactive" ? "disabled" : background.state,
            writableRoot: background.writableRoot,
            denyWrite: Object.freeze([...background.denyWrite]),
            reason: background.reason,
            ...(background.permissions ? { permissions: Object.freeze({ ...background.permissions }) } : {}),
        }),
    });
}
export function publishForegroundSandboxPolicy(events, status, background = status) {
    const payload = freezePolicy(status, background);
    events.emit(FOREGROUND_SANDBOX_POLICY_CHANNEL, payload);
    return payload;
}
export function subscribeForegroundSandboxPolicy(events, handler) {
    return events.on(FOREGROUND_SANDBOX_POLICY_CHANNEL, (data) => {
        handler(data);
    });
}
export function requestForegroundSandboxPolicy(events) {
    events.emit(FOREGROUND_SANDBOX_POLICY_REQUEST_CHANNEL, undefined);
}

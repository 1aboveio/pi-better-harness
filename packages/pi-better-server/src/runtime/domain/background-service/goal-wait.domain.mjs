// Generated fixed launch domain from packages/pi-better-background-tasks/src/goal-wait.ts. Do not edit directly.
export function reserveGroupedWaitWake(pi, ctx, wait, { goalId, goalAnchor }) {
    if (process.env.PI_BETTER_BACKGROUND_GROUPED_WAKE_DISABLED === "1")
        return false;
    const request = { session: ctx.sessionManager, wait, goalId, goalAnchor, allowed: !goalId };
    pi.events.emit("pi-better-goal:grouped-wait-wake", request);
    return request.allowed && (request.onRefused ? { onRefused: request.onRefused } : true);
}

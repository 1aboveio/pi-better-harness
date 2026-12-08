// Generated fixed launch domain from packages/pi-better-background-tasks/src/index.ts. Do not edit directly.
import { harnessMenu } from "./shared-harness-commands.domain.mjs";
import { shouldRestoreWorkObservation } from "./shared-work-client.mjs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { initializeNavigatorPanels } from "./shared-navigator-panels.domain.mjs";
import { registerBackgroundTasksGoalProvider } from "./goal-provider.domain.mjs";
import { createBackgroundTasksNavigator } from "./navigator-provider.domain.mjs";
import { createManagedBackgroundFrontend } from "./managed-frontend.domain.mjs";
import { observeForegroundSandboxPolicy } from "./sandbox.domain.mjs";
import { registerTools } from "./tools.domain.mjs";
import { deliverBackgroundTasksPrompt } from "./prompt.domain.mjs";
import { closeBackgroundObservation } from "./work-observation.domain.mjs";
import { readBackgroundReviewInterval, saveBackgroundReviewInterval } from "./review-settings.domain.mjs";
import { createDirectBackgroundFrontend } from "./direct-frontend.domain.mjs";
import { foregroundProfile, isHostedRuntime } from "./shared-runtime-profile.domain.mjs";
import { verifyManagedFallbackState } from "./shared-runtime-fallback-state.domain.mjs";
export default function backgroundTasksExtension(pi, options) {
    if (typeof pi.registerCommand === "function")
        harnessMenu(pi);
    const root = getAgentDir();
    const client = new URL("../runtime-client/src/runtime/client.mjs", import.meta.url);
    const profile = isHostedRuntime(pi.events) ? undefined : foregroundProfile(root, "backgroundTasks", {
        client, verifyState: () => verifyManagedFallbackState(root, new URL("./", client)),
    });
    const direct = createDirectBackgroundFrontend(pi, options?.observeDirectTask);
    const { host: observedWaits, proxy, ui, directSelected, managedSelected, embeddedSelected } = createManagedBackgroundFrontend(pi, { direct, profile });
    const navigator = createBackgroundTasksNavigator(undefined, ui, direct);
    initializeNavigatorPanels(pi);
    const intervalLabel = (minutes) => `${minutes} minute${minutes === 1 ? "" : "s"}`;
    const reviewSetting = {
        id: "background-review-interval",
        label: "Background wait review interval",
        values: [1, 5, 10, 15, 30, 60].map(intervalLabel),
        get: () => intervalLabel(readBackgroundReviewInterval()),
        change(value) {
            saveBackgroundReviewInterval(Number.parseInt(value, 10));
            if (managedSelected())
                void observedWaits.reconcileNow().catch(() => undefined);
        },
    };
    const registerReviewSetting = () => pi.events.emit("harness-settings:register", reviewSetting);
    let stopReviewSettings = pi.events.on("harness-settings:request", registerReviewSetting);
    registerReviewSetting();
    // Sections on a host that renders them; text only where it renders none.
    // Returning a prompt on modern pi would set forceSystemPrompt, and the request
    // would then carry a snapshot, so sections published after it never arrive.
    pi.on("before_agent_start", (event) => {
        if (managedSelected() || directSelected())
            return deliverBackgroundTasksPrompt(event, directSelected() || embeddedSelected());
    });
    const directGoalActivity = () => directSelected() ? [...direct.records()] : undefined;
    registerBackgroundTasksGoalProvider(pi, directGoalActivity);
    navigator.ensureBackgroundTasksNavigatorProvider(pi);
    // Subscribed at load so a sandbox extension that publishes later is heard, and
    // asked for a snapshot in case one published before this extension existed.
    observeForegroundSandboxPolicy(pi);
    // Registered before registerTools(pi), so this runs before running tasks are resumed.
    pi.on("session_start", async (_event, ctx) => {
        stopReviewSettings ??= pi.events.on("harness-settings:request", registerReviewSetting);
        registerReviewSetting();
        registerBackgroundTasksGoalProvider(pi, directGoalActivity);
        navigator.ensureBackgroundTasksNavigator(ctx);
    });
    let startupSession;
    pi.on("session_shutdown", async (_event, ctx) => {
        startupSession = undefined;
        stopReviewSettings?.();
        stopReviewSettings = undefined;
        closeBackgroundObservation(pi);
        // /reload, session replacement, and quit load a fresh instance; stop this one's timers (#324).
        observedWaits.close();
        navigator.clearBackgroundTasksNavigatorSession();
        await direct.close(ctx);
    });
    registerTools(proxy, direct.runtime, navigator.refreshBackgroundTasksNavigator, { resumeLocal: false, directLocal: direct.isLocal });
    // Registered after registerTools so the callback batcher has its session
    // context before a reconciled delivery can enqueue a parent notification.
    pi.on("session_start", (event, ctx) => {
        const session = startupSession = {};
        const restore = shouldRestoreWorkObservation(event, ctx.sessionManager);
        observedWaits.start(ctx, !profile && restore);
        if (!profile)
            return;
        void profile.start().then(startup => {
            if (startupSession !== session)
                return;
            if (startup.backends.backgroundTasks === "managed" || startup.backends.backgroundTasks === "embedded") {
                observedWaits.activateManagedTools();
                if (restore)
                    void observedWaits.reconcileNow().catch(() => undefined);
            }
            if (ctx.hasUI && typeof ctx.ui.notify === "function") {
                const notice = profile.startupNotice("backgroundTasks");
                if (notice)
                    ctx.ui.notify(notice, "warning");
            }
        }).catch(() => { });
    });
    // A fork or branch navigation does not restart the session, but it changes
    // which continuation may receive a queued callback. Update the host snapshot
    // on the same event the callback batcher uses.
    pi.on("session_tree", async (_event, ctx) => {
        direct.noteParentContext(ctx);
        observedWaits.noteParentContext(ctx);
    });
}

import { harnessMenu } from "./shared-harness-commands.ts";
import { shouldRestoreWorkObservation } from "./shared-work-client.mjs";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { initializeNavigatorPanels } from "./shared-navigator-panels.ts";
import { registerBackgroundTasksGoalProvider } from "./goal-provider.js";
import { createBackgroundTasksNavigator } from "./navigator-provider.js";
import { createManagedBackgroundFrontend } from "./managed-frontend.js";
import { observeForegroundSandboxPolicy } from "./sandbox.js";
import { registerTools } from "./tools.js";
import { deliverBackgroundTasksPrompt } from "./prompt.js";
import { closeBackgroundObservation } from "./work-observation.js";
import { readBackgroundReviewInterval, saveBackgroundReviewInterval } from "./review-settings.js";
import { createDirectBackgroundFrontend } from "./direct-frontend.js";
import { foregroundProfile, isHostedRuntime } from "./shared-runtime-profile.ts";
import { verifyManagedFallbackState } from "./shared-runtime-fallback-state.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { refreshNavigatorScope, type BackgroundWorkProvider } from "./shared-navigator.ts";

export default function backgroundTasksExtension(pi: ExtensionAPI, options?: {
  observeDirectTask?: Parameters<typeof createDirectBackgroundFrontend>[1];
  loadModule?: Parameters<typeof createDirectBackgroundFrontend>[2];
}): void {
  if (typeof pi.registerCommand === "function") harnessMenu(pi);
  const root = getAgentDir();
  const client = new URL("../runtime-client/src/runtime/client.mjs", import.meta.url);
  const profile = isHostedRuntime(pi.events) ? undefined : foregroundProfile(root, "backgroundTasks", {
    client, verifyState: () => verifyManagedFallbackState(root, new URL("./", client)),
  });
  const direct = createDirectBackgroundFrontend(pi, options?.observeDirectTask, options?.loadModule);
  const {host: observedWaits, proxy, ui, directSelected, managedSelected, embeddedSelected} = createManagedBackgroundFrontend(pi, { direct, profile });
  const navigator = createBackgroundTasksNavigator(undefined, ui, direct);
  pi.events.on("pi-better-background-tasks:register-session-provider", (event: unknown) => {
    const { ctx, provider, registered } = event as {
      ctx: ExtensionContext;
      provider: BackgroundWorkProvider;
      registered(dispose: () => void): void;
    };
    const dispose = navigator.registerSessionProvider(ctx, provider);
    if (dispose) registered(dispose);
  });
  initializeNavigatorPanels(pi);
  const intervalLabel = (minutes: number) => `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const reviewSetting = {
    id: "background-review-interval",
    label: "Background wait review interval",
    values: [1, 5, 10, 15, 30, 60].map(intervalLabel),
    get: () => intervalLabel(readBackgroundReviewInterval()),
    change(value: string) {
      saveBackgroundReviewInterval(Number.parseInt(value, 10));
      if (managedSelected()) void observedWaits.reconcileNow().catch(() => undefined);
    },
  };
  const registerReviewSetting = () => pi.events.emit("harness-settings:register", reviewSetting);
  let stopReviewSettings: (() => void) | undefined = pi.events.on("harness-settings:request", registerReviewSetting);
  registerReviewSetting();
  // Sections on a host that renders them; text only where it renders none.
  // Returning a prompt on modern pi would set forceSystemPrompt, and the request
  // would then carry a snapshot, so sections published after it never arrive.
  pi.on("before_agent_start", (event) => {
    if (managedSelected() || directSelected()) return deliverBackgroundTasksPrompt(event, directSelected() || embeddedSelected());
  });
  const directGoalActivity = () => directSelected() ? [...direct.records()] : undefined;
  const supportsWaitWake = () => managedSelected() && !embeddedSelected() && process.env.PI_BETTER_BACKGROUND_GROUPED_WAKE_DISABLED !== "1";
  registerBackgroundTasksGoalProvider(pi, directGoalActivity, direct, supportsWaitWake);
  navigator.ensureBackgroundTasksNavigatorProvider(pi);
  // Subscribed at load so a sandbox extension that publishes later is heard, and
  // asked for a snapshot in case one published before this extension existed.
  observeForegroundSandboxPolicy(pi);
  // Registered before registerTools(pi), so this runs before running tasks are resumed.
  pi.on("session_start", async (_event, ctx) => {
    stopReviewSettings ??= pi.events.on("harness-settings:request", registerReviewSetting);
    registerReviewSetting();
    registerBackgroundTasksGoalProvider(pi, directGoalActivity, direct, supportsWaitWake);
    navigator.ensureBackgroundTasksNavigator(ctx);
  });
  let startupSession: object | undefined;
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
  registerTools(proxy, direct.runtime, navigator.refreshBackgroundTasksNavigator, {resumeLocal:false, directLocal: direct.isLocal, foregroundSsh:true});
  // Registered after registerTools so the callback batcher has its session
  // context before a reconciled delivery can enqueue a parent notification.
  pi.on("session_start", (event, ctx) => {
    direct.restoreSsh(ctx);
    const session = startupSession = {};
    const restore = shouldRestoreWorkObservation(event, ctx.sessionManager);
    observedWaits.start(ctx, !profile && restore);
    if (!profile) return;
    void profile.start().then(startup => {
      if (startupSession !== session) return;
      if (startup.backends.backgroundTasks === "managed" || startup.backends.backgroundTasks === "embedded") {
        observedWaits.activateManagedTools();
        if (restore) void observedWaits.reconcileNow().catch(() => undefined);
      }
      if (ctx.hasUI && typeof ctx.ui.notify === "function") {
        const notice = profile.startupNotice("backgroundTasks");
        if (notice) ctx.ui.notify(notice, "warning");
      }
    }).catch(() => { /* A loader can invalidate the SDK context while startup is pending. */ });
  });
  // A fork or branch navigation does not restart the session, but it changes
  // which continuation may receive a queued callback. Update the host snapshot
  // on the same event the callback batcher uses.
  pi.on("session_tree", async (_event, ctx) => {
    direct.noteParentContext(ctx);
    observedWaits.noteParentContext(ctx);
    refreshNavigatorScope(ctx);
  });
}

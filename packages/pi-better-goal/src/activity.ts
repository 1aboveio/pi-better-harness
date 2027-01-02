import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type {
  ActivityCategory,
  ActivitySnapshot,
  BackgroundActivityProvider,
  BackgroundProviderSnapshot,
  BackgroundWorkItem,
  GoalSnapshot,
} from "./types.js";

export interface BackgroundDrainTracker {
  goalId: string;
  activeSignature: string;
  seenWakeSignatures?: ReadonlySet<string>;
}

export interface BackgroundDrainPlan {
  nextTracker: BackgroundDrainTracker | null;
  wakeSignature: string | null;
  /** Persist each result key when several results share one drain wake. */
  wakeSignatures?: readonly string[];
}

export function hasUnverifiedActivity(snapshot: ActivitySnapshot): boolean {
  return snapshot.coverage === "unverified" || snapshot.providers.some(provider => provider.coverage === "unverified");
}

export function ownedBackgroundWaits(snapshot: ActivitySnapshot | null | undefined, goalId: string) {
  return snapshot?.providers.flatMap(provider => provider.waits?.filter(wait => wait.owner.goalId === goalId) ?? []) ?? [];
}

export function backgroundWaitKey(wait: { waitId: string; generation: number }): string {
  return `wait:${JSON.stringify([wait.waitId, wait.generation])}`;
}

export function activeItems(snapshot: ActivitySnapshot): BackgroundWorkItem[] {
  return snapshot.providers.flatMap((provider) => provider.items.filter((item) => item.active));
}

export function attentionItems(snapshot: ActivitySnapshot): BackgroundWorkItem[] {
  return snapshot.providers.flatMap((provider) => provider.items.filter((item) => item.attention));
}

export function activeSignature(snapshot: ActivitySnapshot): string {
  return activeItems(snapshot)
    .map((item) => `${item.id}:${item.status}`)
    .sort()
    .join("|");
}

export function terminalAttentionSignature(snapshot: ActivitySnapshot): string {
  return attentionItems(snapshot)
    .map((item) => `${item.id}:${item.status}`)
    .sort()
    .join("|");
}

export function planBackgroundDrainWake(
  tracker: BackgroundDrainTracker | null,
  goal: GoalSnapshot | null,
  snapshot: ActivitySnapshot,
): BackgroundDrainPlan {
  if (goal?.status !== "active") {
    return { nextTracker: null, wakeSignature: null };
  }

  const current = tracker?.goalId === goal.goalId ? tracker : null;
  if (hasUnverifiedActivity(snapshot)) {
    return { nextTracker: current, wakeSignature: null };
  }

  const active = activeSignature(snapshot);
  if (snapshot.backgroundRunning || active || ownedBackgroundWaits(snapshot, goal.goalId).length) {
    return { nextTracker: { ...current, goalId: goal.goalId, activeSignature: active }, wakeSignature: null };
  }

  const eligible = new Set<string>();
  for (const provider of snapshot.providers) {
    for (const item of provider.items) {
      const result = item.terminalResult;
      if (item.active || item.terminal !== true || result?.callback !== false || result.goalId !== goal.goalId ||
          typeof result.id !== "string" || result.id.trim().length === 0) continue;
      const signature = JSON.stringify([goal.goalId, provider.providerId, result.id]);
      if (!current?.seenWakeSignatures?.has(signature)) eligible.add(signature);
    }
  }

  if (!eligible.size) return { nextTracker: current, wakeSignature: null };

  const wakeSignatures = [...eligible].sort();
  return {
    nextTracker: { goalId: goal.goalId, activeSignature: "", seenWakeSignatures: new Set([...current?.seenWakeSignatures ?? [], ...wakeSignatures]) },
    wakeSignature: wakeSignatures[0]!,
    wakeSignatures,
  };
}

function resolveLaunchGoalBindings(ctx: ExtensionContext, providers: BackgroundProviderSnapshot[], cache: Map<string, string | undefined>): void {
  const anchors = new Set<string>();
  for (const { items, waits } of providers) {
    for (const { terminalResult } of items) {
      if (terminalResult?.callback === false && terminalResult.goalId === undefined && terminalResult.launchBranchId) {
        anchors.add(terminalResult.launchBranchId);
      }
    }
    for (const wait of waits ?? []) if (wait.owner.goalId === null && wait.goalAnchor) anchors.add(wait.goalAnchor);
  }
  if (!anchors.size) return;

  let goalId: string | undefined;
  for (const id of cache.keys()) if (!anchors.has(id)) cache.delete(id);
  let remaining = anchors.size - cache.size;
  let branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
  try {
    branch = remaining ? ctx.sessionManager.getBranch() : [];
  } catch {
    return;
  }
  for (const entry of branch) {
    if (entry.type === "custom" && (entry.customType === "pi-better-goal" || entry.customType === "pi-codex-goal")) {
      const data = entry.data as { kind?: string; goal?: { goalId?: unknown } } | undefined;
      if (data?.kind === "clear") goalId = undefined;
      if (data?.kind === "set") goalId = typeof data.goal?.goalId === "string" ? data.goal.goalId : undefined;
    }
    if (!anchors.has(entry.id) || cache.has(entry.id)) continue;
    cache.set(entry.id, goalId);
    if (--remaining === 0) break;
  }
  // Launch entries predate terminal results. A missing anchor stays off this branch until navigation.
  if (remaining) for (const id of anchors.keys()) if (!cache.has(id)) cache.set(id, undefined);
  for (const provider of providers) {
    if (provider.waits) provider.waits = provider.waits.map(wait => {
      const goalId = wait.goalAnchor && cache.get(wait.goalAnchor);
      return wait.owner.goalId === null && goalId ? { ...wait, owner: { ...wait.owner, goalId } } : wait;
    });
    provider.items = provider.items.map(item => {
      const result = item.terminalResult;
      const goalId = result?.launchBranchId && cache.get(result.launchBranchId);
      return result && result.goalId === undefined && goalId
        ? { ...item, terminalResult: { ...result, goalId } }
        : item;
    });
  }
}

export function summarizeActiveBackground(snapshot: ActivitySnapshot): string {
  if (hasUnverifiedActivity(snapshot)) return "Background activity is unverified.";
  const active = activeItems(snapshot);
  if (active.length === 0) {
    return "No active background work.";
  }
  return active
    .map((item) => {
      const label = item.label ? `${item.label} (${item.id})` : item.id;
      const health = item.unhealthy ? ", unhealthy" : "";
      return `${label}: ${item.status}${health}`;
    })
    .join("; ");
}

export async function collectActivitySnapshot(
  ctx: ExtensionContext,
  providers: Iterable<BackgroundActivityProvider>,
  foregroundRunning: boolean,
  now = Date.now(),
  launchGoals = new Map<string, string | undefined>(),
): Promise<ActivitySnapshot> {
  const providerSnapshots: BackgroundProviderSnapshot[] = [];

  for (const provider of providers) {
    try {
      const snapshot = await provider.getActivity(ctx);
      const normalized: BackgroundProviderSnapshot = {
        providerId: snapshot.providerId || provider.id,
        coverage: snapshot.coverage ?? "verified",
        items: snapshot.items,
        ...(snapshot.waits?.length ? { waits: snapshot.waits } : {}),
        ...(snapshot.nextDeadline !== undefined ? { nextDeadline: snapshot.nextDeadline } : {}),
        ...(!provider.onActivityChanged ? { compatibilityIntervalMs: 2_000 } : {}),
      };
      const label = snapshot.label ?? provider.label;
      if (label !== undefined) {
        normalized.label = label;
      }
      providerSnapshots.push(normalized);
    } catch (error) {
      const failedSnapshot: BackgroundProviderSnapshot = {
        providerId: provider.id,
        coverage: "unverified",
        items: [
          {
            id: `${provider.id}:provider-error`,
            status: "failed",
            active: false,
            terminal: true,
            attention: true,
            details: {
              error: error instanceof Error ? error.message : String(error),
            },
          },
        ],
      };
      if (provider.label !== undefined) {
        failedSnapshot.label = provider.label;
      }
      providerSnapshots.push(failedSnapshot);
    }
  }

  const activeBackgroundCount = providerSnapshots.reduce(
    (sum, provider) => sum + provider.items.filter((item) => item.active).length,
    0,
  );
  const unhealthyBackgroundCount = providerSnapshots.reduce(
    (sum, provider) => sum + provider.items.filter((item) => item.active && item.unhealthy).length,
    0,
  );
  const terminalAttentionCount = providerSnapshots.reduce(
    (sum, provider) => sum + provider.items.filter((item) => !item.active && item.attention).length,
    0,
  );

  const coverage = providerSnapshots.some(provider => provider.coverage === "unverified") ? "unverified" : "verified";
  if (coverage === "verified") resolveLaunchGoalBindings(ctx, providerSnapshots, launchGoals);
  const backgroundRunning = activeBackgroundCount > 0 || providerSnapshots.some(provider => provider.waits?.some(wait => wait.phase === "waiting"));
  const category: ActivityCategory = foregroundRunning
    ? "foreground-running"
    : coverage === "unverified" ? "unverified" : backgroundRunning
      ? "background-running"
      : "idle-waiting";

  return {
    version: 1,
    coverage,
    category,
    foregroundRunning,
    backgroundRunning,
    activeBackgroundCount,
    unhealthyBackgroundCount,
    terminalAttentionCount,
    providers: providerSnapshots,
    generatedAt: now,
  };
}
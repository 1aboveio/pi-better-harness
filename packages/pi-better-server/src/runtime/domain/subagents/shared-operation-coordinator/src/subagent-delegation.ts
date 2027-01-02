// Generated from packages/operation-coordinator/src/subagent-delegation.ts. Do not edit directly.
import type { StoreContext } from "./sqlite.ts";

export interface SubagentDelegation { root: string; depth: number }
export const SUBAGENT_DELEGATION_LIMITS = { depth: 3, active: 6, starts: 48, continuations: 12 } as const;
const treeKey = (root: string) => `subagent-delegation-v1:${root}`;

function savedTree(context: StoreContext, root: string) {
    const row = context.db.prepare("SELECT value FROM coordinator_state WHERE key=?").get(treeKey(root));
    return row ? JSON.parse(String(row.value)) as { ids: string[]; continued: number } : undefined;
}

export function remainingSubagentStarts(context: StoreContext, root: string) {
    return SUBAGENT_DELEGATION_LIMITS.starts - (savedTree(context, root)?.ids.length ?? 1);
}

/** One bounded record per root, independent of retained run history. */
export function chargeSubagentDelegation(context: StoreContext, delegation: SubagentDelegation, id: string, continuation: boolean) {
    if (!context.transactionDepth) throw new Error("Subagent delegation charge requires the launch transaction");
    const { depth, starts, continuations } = SUBAGENT_DELEGATION_LIMITS;
    if (!Number.isSafeInteger(delegation.depth) || delegation.depth < 1 || delegation.depth > depth) {
        throw new Error(`Subagent delegation depth limit (${depth}) reached.`);
    }
    const tree = savedTree(context, delegation.root)
        // Pre-upgrade roots carry one original start even when their original journal is unavailable.
        ?? { ids: delegation.root === id ? [] : [delegation.root], continued: 0 };
    if (tree.ids.includes(id)) return false;
    if (tree.ids.length >= starts) throw new Error(`Subagent delegation total start limit (${starts}) reached.`);
    if (continuation && tree.continued >= continuations) throw new Error(`Subagent delegation continuation limit (${continuations}) reached.`);
    tree.ids.push(id);
    if (continuation) tree.continued++;
    context.db.prepare("INSERT OR REPLACE INTO coordinator_state VALUES (?,?)").run(treeKey(delegation.root), JSON.stringify(tree));
    return true;
}

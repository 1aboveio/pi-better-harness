// Generated canonical coordinator. Do not edit directly.
export const SUBAGENT_DELEGATION_LIMITS = { depth: 3, active: 6, starts: 48, continuations: 12 };
const treeKey = (root) => `subagent-delegation-v1:${root}`;
function savedTree(context, root) {
    const row = context.db.prepare("SELECT value FROM coordinator_state WHERE key=?").get(treeKey(root));
    return row ? JSON.parse(String(row.value)) : undefined;
}
export function remainingSubagentStarts(context, root) {
    return SUBAGENT_DELEGATION_LIMITS.starts - (savedTree(context, root)?.ids.length ?? 1);
}
/** One bounded record per root, independent of retained run history. */
export function chargeSubagentDelegation(context, delegation, id, continuation) {
    if (!context.transactionDepth)
        throw new Error("Subagent delegation charge requires the launch transaction");
    const { depth, starts, continuations } = SUBAGENT_DELEGATION_LIMITS;
    if (!Number.isSafeInteger(delegation.depth) || delegation.depth < 1 || delegation.depth > depth) {
        throw new Error(`Subagent delegation depth limit (${depth}) reached.`);
    }
    const tree = savedTree(context, delegation.root)
        // Pre-upgrade roots carry one original start even when their original journal is unavailable.
        ?? { ids: delegation.root === id ? [] : [delegation.root], continued: 0 };
    if (tree.ids.includes(id))
        return false;
    if (tree.ids.length >= starts)
        throw new Error(`Subagent delegation total start limit (${starts}) reached.`);
    if (continuation && tree.continued >= continuations)
        throw new Error(`Subagent delegation continuation limit (${continuations}) reached.`);
    tree.ids.push(id);
    if (continuation)
        tree.continued++;
    context.db.prepare("INSERT OR REPLACE INTO coordinator_state VALUES (?,?)").run(treeKey(delegation.root), JSON.stringify(tree));
    return true;
}

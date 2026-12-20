// Generated fixed launch domain from packages/pi-better-subagents/embedded-recipient.ts. Do not edit directly.
const prefix = "shared-subagent:";
const PAGE = 128;
const RETRIES = 32;
function completionIds(entry) {
    const message = entry?.type === "custom_message" ? entry
        : entry?.type === "message" && entry.message.role === "custom" ? entry.message : undefined;
    if (message?.customType !== "background-completion-batch")
        return [];
    const ids = message.details?.completionEventIds;
    return Array.isArray(ids) ? ids : [];
}
export function embeddedRecipientTranscript(session, origin, current, savedEntryReader) {
    let scope;
    let branch = [];
    const positions = new Map();
    let generation;
    let scan = 0;
    let retryFrom = Infinity;
    const pending = new Map();
    function resetScan() {
        scan = 0;
        retryFrom = Infinity;
        pending.clear();
    }
    function invalidate() {
        scope = undefined;
        branch = [];
        positions.clear();
        resetScan();
    }
    function readScope() {
        if (!current() || session.getSessionId() !== origin.sessionId) {
            invalidate();
            return;
        }
        const leaf = session.getLeafId();
        if (scope && (branch.at(-1)?.id ?? null) === leaf)
            return scope;
        let added = [];
        let append = false;
        if (scope && leaf && branch.length && typeof session.getEntry === "function") {
            const previous = branch.at(-1).id;
            let id = leaf;
            while (id && id !== previous && !positions.has(id)) {
                const entry = session.getEntry(id);
                if (!entry)
                    break;
                added.push(entry);
                id = entry.parentId;
            }
            append = id === previous;
            if (append)
                added.reverse();
        }
        if (!scope || !append) {
            invalidate();
            scope = { ...origin, branchIds: [], branchEpoch: {} };
            added = session.getBranch();
        }
        for (const entry of added) {
            positions.set(entry.id, branch.length);
            branch.push(entry);
            scope.branchIds.push(entry.id);
        }
        return scope;
    }
    const reconcile = (receipt, source) => {
        if (!readScope())
            return;
        if (source !== generation) {
            generation = source;
            resetScan();
        }
        let saved;
        let opened = false;
        const confirm = ({ event, entry, index }) => {
            try {
                if (!opened) {
                    saved = savedEntryReader();
                    opened = true;
                }
                if (!completionIds(saved?.(entry)).includes(event))
                    return false;
                const status = receipt(event.slice(prefix.length), entry, id => (positions.get(id) ?? Infinity) < index);
                return status === "recorded" || status === "already-recorded";
            }
            catch {
                return false;
            }
        };
        for (const [key, evidence] of pending)
            if (confirm(evidence))
                pending.delete(key);
        if (scan === branch.length && retryFrom !== Infinity) {
            scan = retryFrom;
            retryFrom = Infinity;
        }
        const end = Math.min(scan + PAGE, branch.length);
        for (; scan < end; scan++) {
            const entry = branch[scan];
            for (const event of completionIds(entry)) {
                if (typeof event !== "string" || !event.startsWith(prefix))
                    continue;
                const key = `${entry.id}\0${event}`;
                if (pending.has(key))
                    continue;
                const evidence = { event, entry: entry.id, index: scan };
                if (confirm(evidence))
                    continue;
                if (pending.size < RETRIES)
                    pending.set(key, evidence);
                else
                    retryFrom = Math.min(retryFrom, scan);
            }
        }
    };
    return { scope: readScope, reconcile, invalidate };
}

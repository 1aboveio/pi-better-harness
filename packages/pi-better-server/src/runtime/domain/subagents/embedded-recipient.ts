import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EmbeddedSubagentRecipient, EmbeddedSubagentScope } from "./shared-runtime-profile.ts";

type Session = ExtensionContext["sessionManager"];
type Entry = ReturnType<Session["getBranch"]>[number];
const prefix = "shared-subagent:";
const PAGE = 128;
const RETRIES = 32;

function completionIds(entry: Entry | undefined): readonly unknown[] {
    const message = entry?.type === "custom_message" ? entry
        : entry?.type === "message" && entry.message.role === "custom" ? entry.message : undefined;
    if (message?.customType !== "background-completion-batch") return [];
    const ids = (message.details as { completionEventIds?: unknown } | undefined)?.completionEventIds;
    return Array.isArray(ids) ? ids : [];
}

export function embeddedRecipientTranscript(session: Session, origin: { workspace: string; sessionId: string },
    current: () => boolean, savedEntryReader: () => ((id: string) => Entry | undefined) | undefined) {
    let scope: (EmbeddedSubagentScope & { branchIds: string[] }) | undefined;
    let branch: Entry[] = [];
    const positions = new Map<string, number>();
    let generation: string | undefined;
    let scan = 0;
    let retryFrom = Infinity;
    const pending = new Map<string, { index: number; entry: string; event: string }>();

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
        if (!current() || session.getSessionId() !== origin.sessionId) { invalidate(); return; }
        const leaf = session.getLeafId();
        if (scope && (branch.at(-1)?.id ?? null) === leaf) return scope;
        let added: Entry[] = [];
        let append = false;
        if (scope && leaf && branch.length && typeof session.getEntry === "function") {
            const previous = branch.at(-1)!.id;
            let id: string | null = leaf;
            while (id && id !== previous && !positions.has(id)) {
                const entry = session.getEntry(id);
                if (!entry) break;
                added.push(entry);
                id = entry.parentId;
            }
            append = id === previous;
            if (append) added.reverse();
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
    const reconcile: EmbeddedSubagentRecipient["reconcile"] = (receipt, source) => {
        if (!readScope()) return;
        if (source !== generation) { generation = source; resetScan(); }
        let saved: ReturnType<typeof savedEntryReader>;
        let opened = false;
        const confirm = ({ event, entry, index }: { event: string; entry: string; index: number }) => {
            try {
                if (!opened) { saved = savedEntryReader(); opened = true; }
                if (!completionIds(saved?.(entry)).includes(event)) return false;
                const status = receipt(event.slice(prefix.length), entry, id => (positions.get(id) ?? Infinity) < index);
                return status === "recorded" || status === "already-recorded";
            } catch { return false; }
        };
        for (const [key, evidence] of pending) if (confirm(evidence)) pending.delete(key);
        if (scan === branch.length && retryFrom !== Infinity) {
            scan = retryFrom;
            retryFrom = Infinity;
        }
        const end = Math.min(scan + PAGE, branch.length);
        for (; scan < end; scan++) {
            const entry = branch[scan]!;
            for (const event of completionIds(entry)) {
                if (typeof event !== "string" || !event.startsWith(prefix)) continue;
                const key = `${entry.id}\0${event}`;
                if (pending.has(key)) continue;
                const evidence = { event, entry: entry.id, index: scan };
                if (confirm(evidence)) continue;
                if (pending.size < RETRIES) pending.set(key, evidence);
                else retryFrom = Math.min(retryFrom, scan);
            }
        }
    };
    return { scope: readScope, reconcile, invalidate };
}

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EmbeddedSubagentRecipient, EmbeddedSubagentScope } from "./shared-runtime-profile.ts";

type Session = ExtensionContext["sessionManager"];
type Entry = ReturnType<Session["getBranch"]>[number];
const prefix = "shared-subagent:";
const RECEIPT_PAGE = 32;
const unversioned = Symbol("unversioned saved reader");
type SavedReader = (id: string) => Entry | readonly string[] | undefined;
type Position = { entry: number; event: number };
type Range = { next: Position; end: Position };
const before = (a: Position, b: Position) => a.entry < b.entry || (a.entry === b.entry && a.event < b.event);

function completionIds(entry: Entry | undefined): readonly unknown[] {
    const message = entry?.type === "custom_message" ? entry
        : entry?.type === "message" && entry.message.role === "custom" ? entry.message : undefined;
    if (message?.customType !== "background-completion-batch") return [];
    const ids = (message.details as { completionEventIds?: unknown } | undefined)?.completionEventIds;
    return Array.isArray(ids) ? ids : [];
}

/** Retain receipt identities from the saved revision without retaining its transcript. */
export function savedSubagentReceiptReader(entries: Iterable<Entry>): SavedReader {
    const receipts = new Map<string, string[]>();
    for (const entry of entries) {
        const ids = completionIds(entry).filter((id): id is string => typeof id === "string" && id.startsWith(prefix));
        if (ids.length) receipts.set(entry.id, ids);
    }
    return id => receipts.get(id);
}

export function embeddedRecipientTranscript(session: Session, origin: { workspace: string; sessionId: string },
    current: () => boolean, savedEntryReader: () => SavedReader | undefined,
    savedRevision?: () => string | undefined) {
    let scope: (EmbeddedSubagentScope & { branchIds: string[] }) | undefined;
    let branch: Entry[] = [];
    const positions = new Map<string, number>();
    const receiptEntries: { id: string; index: number; events: readonly unknown[] }[] = [];
    let generation: string | undefined;
    let scan: Position = { entry: 0, event: 0 };
    let retry: Range | undefined;
    let failed: Range | undefined;
    let saved: { revision: string | typeof unversioned; read: SavedReader } | undefined;

    function resetScan() {
        scan = { entry: 0, event: 0 };
        retry = failed = undefined;
        saved = undefined;
    }
    function invalidate() {
        scope = undefined;
        branch = [];
        positions.clear();
        receiptEntries.length = 0;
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
            const events = completionIds(entry);
            if (events.length) receiptEntries.push({ id: entry.id, index: branch.length, events });
            positions.set(entry.id, branch.length);
            branch.push(entry);
            scope.branchIds.push(entry.id);
        }
        return scope;
    }
    const reconcile: EmbeddedSubagentRecipient["reconcile"] = (receipt, source) => {
        if (!readScope()) return;
        if (source !== generation) { generation = source; resetScan(); }
        let attemptedRead = false;
        let read: SavedReader | undefined;
        let unversionedMiss = false;
        const confirm = (event: string, entry: string, index: number) => {
            try {
                if (!attemptedRead) {
                    attemptedRead = true;
                    const revision = savedRevision ? savedRevision() : unversioned;
                    if (saved?.revision !== revision) saved = undefined;
                    if (!saved && revision !== undefined) {
                        const reader = savedEntryReader();
                        if (reader && (!savedRevision || savedRevision() === revision)) saved = { revision, read: reader };
                    }
                    read = saved?.read;
                }
                const evidence = read?.(entry);
                const ids = Array.isArray(evidence) ? evidence : completionIds(evidence as Entry | undefined);
                if (!ids.includes(event)) {
                    unversionedMiss ||= !savedRevision;
                    return false;
                }
                const status = receipt(event.slice(prefix.length), entry, id => (positions.get(id) ?? Infinity) < index);
                return status === "recorded" || status === "already-recorded";
            } catch { return false; }
        };
        // Two cursors keep discovery and retries progressing without a queue of
        // unresolved entries. A retry pass ends at its captured boundary.
        const page = (next: Position, end: Position, budget: number) => {
            while (budget-- > 0 && before(next, end)) {
                const current = next;
                const { id, index, events } = receiptEntries[current.entry]!;
                next = current.event + 1 < events.length ? { entry: current.entry, event: current.event + 1 }
                    : { entry: current.entry + 1, event: 0 };
                const event = events[current.event];
                if (typeof event !== "string" || !event.startsWith(prefix) || confirm(event, id, index)) continue;
                if (failed) {
                    if (before(current, failed.next)) failed.next = current;
                    if (before(failed.end, next)) failed.end = next;
                } else failed = { next: current, end: next };
            }
            return next;
        };
        if (!retry) { retry = failed; failed = undefined; }
        const end = { entry: receiptEntries.length, event: 0 };
        const competing = retry && before(scan, end);
        const budget = competing ? RECEIPT_PAGE / 2 : RECEIPT_PAGE;
        if (retry) {
            retry.next = page(retry.next, retry.end, budget);
            if (!before(retry.next, retry.end)) retry = undefined;
        }
        scan = page(scan, end, budget);
        if (unversionedMiss) saved = undefined;
    };
    return { scope: readScope, reconcile, invalidate };
}

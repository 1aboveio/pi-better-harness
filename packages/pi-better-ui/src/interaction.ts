import { randomUUID } from "node:crypto";
import { MAX_ANSWER_BYTES, record, type Completion, type Projection, type RowKey, type Selection } from "./view.ts";

export const VERSION = "pi-ui/1";
export type ViewState = {
  query: string;
  focused?: RowKey;
  selected?: RowKey;
  fields: string[];
  sort?: { column: number; descending: boolean };
  expanded?: RowKey;
};
export type Availability = { version: typeof VERSION; view: string; status: "available" | "claimed" } | null;
type Refused = { ok: false; reason: string };
type Accepted = { ok: true };
export type PiUiHandle = {
  current(): Availability;
  subscribe(listener: (value: Availability) => void): () => void;
  claim(view: string, route: string): Refused | (Accepted & { present: Projection & { version: typeof VERSION; epoch: string; initial: ViewState } });
  answer(route: string, input: unknown): Refused | Accepted;
  release(view: string, epoch: string, route: string): boolean;
};

const refused = (reason: string): Refused => ({ ok: false, reason });

export class Interaction {
  readonly state: ViewState = { query: "", fields: [] };
  #claim?: { route: string; epoch: string };
  #rows: Map<RowKey, string[]>;
  #completion?: Completion;

  constructor(readonly view: Projection, private readonly authorized: () => boolean,
    private readonly finish: (completion: Completion) => void, private readonly changed: () => void) {
    this.#rows = new Map(view.rows.flatMap(row => row.key === undefined ? [] : [[row.key, row.fields]]));
    this.state.focused = view.rows[0]?.key;
  }

  get closed() { return this.#completion !== undefined; }
  get claimed() { return this.#claim !== undefined; }

  availability(): Availability {
    if (this.closed) return null;
    return { version: VERSION, view: this.view.view, status: this.claimed ? "claimed" : "available" };
  }

  live(): boolean {
    if (this.closed) return false;
    if (this.authorized()) return true;
    this.cancel();
    return false;
  }

  claim(view: string, route: string): ReturnType<PiUiHandle["claim"]> {
    if (typeof route !== "string" || !route || route.length > 128 || view !== this.view.view || !this.live()) return refused("View is unavailable.");
    if (this.#claim) return refused("View is already open elsewhere.");
    const claim = { route, epoch: randomUUID() };
    const present = { ...this.view, version: VERSION, epoch: claim.epoch, initial: this.state } as const;
    if (Buffer.byteLength(JSON.stringify(present)) > 512 * 1024) return refused("View exceeds the web size limit. Continue in the terminal.");
    this.#claim = claim;
    this.changed();
    // A subscriber can synchronously revoke or replace this claim.
    if (this.#claim !== claim || !this.live()) return refused("View or claim is stale.");
    return { ok: true, present: structuredClone(present) };
  }

  answer(route: string, input: unknown): ReturnType<PiUiHandle["answer"]> {
    if (!record(input) || !this.#claim || this.#claim.route !== route || input.epoch !== this.#claim.epoch ||
        input.view !== this.view.view || !this.live()) return refused("View or claim is stale.");
    const { action, ids, fields } = input;
    if (action === "cancel" && Object.keys(input).length === 3 && Object.hasOwn(input, "action") &&
        Object.hasOwn(input, "epoch") && Object.hasOwn(input, "view")) {
      this.cancel();
      return { ok: true };
    }
    if (action !== "continue" || Object.keys(input).length !== 5 ||
        !["action", "epoch", "view", "ids", "fields"].every(name => Object.hasOwn(input, name)) ||
        !Array.isArray(ids) || ids.length !== 1 || !Array.isArray(fields)) {
      return refused("Invalid answer.");
    }
    return this.submit(ids[0], fields);
  }

  release(view: string, epoch: string, route: string): boolean {
    if (view !== this.view.view || !this.#claim || this.#claim.route !== route || this.#claim.epoch !== epoch || !this.live()) return false;
    this.reclaim();
    return true;
  }

  reclaim() {
    if (!this.#claim) return;
    this.#claim = undefined;
    this.changed();
  }

  submit(id: RowKey | undefined, fields: unknown[]): ReturnType<PiUiHandle["answer"]> {
    if (!this.live()) return refused("View is unavailable.");
    const options = id === undefined ? undefined : this.#rows.get(id);
    if (id === undefined || !options || fields.length > options.length || new Set(fields).size !== fields.length ||
        !fields.every((field): field is string => typeof field === "string" && options.includes(field))) {
      return refused("Choose one visible row and its available fields.");
    }
    const answer: Selection = { view: this.view.view, action: "continue", ids: [id], fields: [...fields] };
    if (Buffer.byteLength(JSON.stringify(answer)) > MAX_ANSWER_BYTES) return refused("Selection is too large. Choose fewer fields.");
    this.close(answer);
    return { ok: true };
  }

  cancel() { this.close({ cancelled: true }); }

  private close(completion: Completion) {
    if (this.closed) return;
    this.#completion = completion;
    this.#claim = undefined;
    this.finish(completion);
    this.changed();
  }
}

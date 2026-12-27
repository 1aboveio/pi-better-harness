export type Failure = "unavailable" | "invalid-message" | "invalid-patch" | "interrupted" | "allocation" | "terminated" | "limit" | "render";
export type RuntimeStatus =
  | { state: "starting"; reset: boolean }
  | { state: "ready"; reset: boolean }
  | { state: "failed"; reason: Failure; reset: true }
  | { state: "disposed" };
export interface RuntimeOptions {
  /** Approved output of compileJsx. */
  code: string;
  /** Already-authorized JSON. It is visible to the component. */
  data?: string;
  onStatus(status: RuntimeStatus): void;
  onTurn?(sample: { seq: number; workerMs: number; roundTripMs: number; heapBytes: number; queued: number; changed: number;
    guestInspected: number; hostInspected: number }): void;
}
export interface RuntimeHandle {
  /** Replace already-authorized JSON props without restarting the VM or resetting React state. */
  setData(data: string): boolean;
  /** Start a fresh VM after a failure. All component state is reset. */
  restart(): void;
  /** Permanently revoke this mount and discard its data, events and DOM. */
  dispose(): void;
}
export function mountJsx(container: HTMLElement, options: RuntimeOptions): RuntimeHandle;

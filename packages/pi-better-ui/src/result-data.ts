import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IrisSample } from "./iris-source.ts";
import type { ResultTarget } from "./result-server.ts";

export type LinkedIssue = Readonly<{ id: string; title: string; statusId: string; estimateHours: string | null }>;
export type LinkedStatus = Readonly<{ id: string; label: string }>;
export type BlockingEdge = Readonly<{ blocker: string; blocked: string }>;

type Snapshot = Readonly<{ source: string; version: string; readAt: string }>;
export type ResultData =
  | (Snapshot & IrisSample & { type: "iris-sample"; completeness: "sample"; limit: number;
      units: Readonly<Partial<Record<IrisSample["fields"][number], "cm">>> })
  | (Snapshot & { type: "linked-issues"; completeness: "complete"; units: Readonly<{ estimateHours: "h" }>;
      issues: readonly LinkedIssue[]; statuses: readonly LinkedStatus[]; blocks: readonly BlockingEdge[] });

export type DataDescriptor = Readonly<{ action: "sample" | "refresh"; scope: string; publicView?: "linked-issues" }>;
export type DataFailure = "unavailable" | "incomplete" | "changed" | "declined";
export type DataReturn = { data: ResultData } | { failure: DataFailure };
export type DataRequest = Readonly<{
  target: ResultTarget;
  label: string;
  signal: AbortSignal;
  current(): boolean;
  approve(): Promise<boolean>;
  finish(value: DataReturn): void;
}>;

export type DataBinding = Readonly<{
  descriptor: DataDescriptor;
  read(request: DataRequest): Promise<void>;
}>;

export type ControlledResult = Readonly<{ workspace: string; session: string; body: string; available(): boolean; binding?: DataBinding }>;
export const CONTROLLED_RESULT = "pi-ui/result:publish-controlled";
export const BIND_RESULT_DATA = "pi-ui/result:bind-data";
export type ControlledPublication = {
  ctx: ExtensionContext;
  result: ControlledResult;
  accept(publication: Promise<void>): void;
};
export type DataRegistration = {
  ctx: ExtensionContext;
  result: ControlledResult;
  accept(ref: string): void;
};

/** Call from a trusted host's explicit UI command after rendering its authorized summary. */
export async function publishControlledResult(pi: ExtensionAPI, ctx: ExtensionContext, result: ControlledResult) {
  let publication: Promise<void> | undefined;
  pi.events.emit(CONTROLLED_RESULT, { ctx, result, accept(value) { publication = value; } } satisfies ControlledPublication);
  if (!publication) throw new Error("Controlled result publishing is unavailable.");
  await publication;
}

/** A trusted read tool may return this opaque reference alongside its public summary. */
export function bindResultData(pi: ExtensionAPI, ctx: ExtensionContext, result: ControlledResult) {
  let ref: string | undefined;
  pi.events.emit(BIND_RESULT_DATA, { ctx, result, accept(value) { ref = value; } } satisfies DataRegistration);
  return ref;
}

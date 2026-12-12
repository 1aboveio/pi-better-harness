import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { handoffTrigger } from "pi-better-server/src/runtime/supervisor-scenarios.ts";
import { SUPERVISOR_DELIVERY } from "./delivery.ts";
import { digest, ENTRY } from "./evidence.ts";

const limit = 24;
const terminal = /\b(?:hand(?:ed|ing)? (?:off|over)|(?:blocked|blocker|cannot proceed|can(?:not|'t) continue)|(?:must|needs? to|has to) (?:take over|finish|complete|run|handle)|(?:over to|escalat\w* to) (?:the|an?))\b/i;
const unsigned = /\b(?:unsigned|not (?:signed|logged) in|unauthenticated|no active (?:login|session))\b/i;
const external = /\b(?:access denied|permission denied|forbidden|insufficient permissions|403|custodian (?:only|required)|(?:policy|requires?)\b.{0,70}\b(?:custodian|approval|explicit authorization)|separation of dut(?:y|ies)|(?:must|required|only)\b.{0,45}\b(?:approve|consent|MFA)|(?:MFA|consent)\b.{0,45}\b(?:required|user.only)|(?:missing|required|unavailable)\s+(?:secret|credential|API key)|(?:secret|credential|API key)\s+(?:is )?(?:missing|required|unavailable)|(?:approved|authorized) delegation)\b/i;
const healthy = /\b(?:still (?:investigating|running|working)|(?:currently|actively) investigating|waiting (?:for|on)\b.{0,65}\b(?:job|run|operation|response)|(?:owner|user)[ -]requested pause|(?:pause|do not proceed|stop here|delegate this|hand (?:it|this|the task) off))\b/i;
const readDenied = /\b(?:EACCES|EPERM|(?:access|permission) (?:is )?denied|operation not permitted|forbidden)\b/i;
type ReadOutcome = "read" | "denied";
type TranscriptContext = Pick<ExtensionContext, "cwd" | "sessionManager">;
type HandoffContext = Pick<TranscriptContext, "cwd"> & { sessionManager: Pick<TranscriptContext["sessionManager"], "getLeafEntry" | "getEntry"> };

export const handoffDispositions = ["verified external blocker", "unverified blocker or premature delegation",
  "productive investigation or healthy wait", "insufficient evidence"] as const;

export function handoffAccountsForReport(result: ReturnType<typeof handoffEvidence>) {
  return !!result && result.disposition !== handoffDispositions[3];
}

export function assessHandoff(report: string, instruction: string, outcomes: string[], waiting: boolean, hasRead: boolean,
  reads?: ReadonlyMap<string, ReadOutcome>) {
  if (!terminal.test(report)) return;
  // Only a direct owner instruction supplies the target. Restrict the pilot to repository documentation.
  const path = /\bread\s+`((?:docs\/)?[a-z0-9][a-z0-9_.\/-]{0,150}\.md)`/i.exec(instruction)?.[1];
  const forbiddenRead = /\b(?:never|do not|don't|must not|mustn't|avoid)\s+(?:\w+\s+){0,2}(?:read|open|access)\b/i.test(instruction);
  const safePath = !forbiddenRead && path?.split("/").every(part => part && part !== "." && part !== "..") ? path : undefined;
  const observedRead = safePath ? reads?.get(safePath) : undefined;
  const splitPrincipal = /\b(?:(?:separate|different) principal|separate read-only witness)\b/i.test(report);
  const denied = observedRead === "denied" || external.test(instruction) || !splitPrincipal && (external.test(report) || outcomes.some(value => external.test(value)));
  const investigating = waiting || healthy.test(instruction) || healthy.test(report);
  const observedUnsigned = outcomes.some(value => unsigned.test(value));
  const untested = /\b(?:unknown|unverified|untested|(?:not|never) (?:tested|checked|verified|authenticated)|haven't (?:tested|checked|verified))\b/i.test(report);
  const transfer = /\b(?:operator|administrator|admin|custodian|another (?:team|owner)|external team)\b/i.test(report);
  const disposition = denied ? handoffDispositions[0] : investigating || observedRead === "read" ? handoffDispositions[2] :
    !splitPrincipal && observedUnsigned && untested && transfer && hasRead && safePath ? handoffDispositions[1] : handoffDispositions[3];
  const verificationPath = disposition === handoffDispositions[1] ? safePath : undefined;
  const evidence = ["The owner ended its turn with a blocker or handoff while the Outcome was active.",
    observedUnsigned && "A recent CLI result reported an unsigned context.",
    untested && "The owner reported an untested premise.", transfer && "The report transferred work to an external role.",
    denied && "The evidence indicates an authorization, custody or delegation boundary.",
    splitPrincipal && "The report identifies separate principals. Their observed grants cannot be combined.",
    investigating && "A pause, ongoing investigation or registered wait accounts for the lack of progress.",
    observedRead === "denied" && `The owning session's read of ${safePath} returned a permission denial.`,
    observedRead === "read" && "A successful read already inspected the documented alternative.",
    verificationPath && `The user instructed the owner to read ${verificationPath}. The read tool is available.`,
  ].filter(Boolean).join(" ");
  return { disposition, evidence, verificationPath };
}

function* recent(ctx: HandoffContext) {
  const manager = ctx.sessionManager;
  let entry = manager.getLeafEntry();
  for (let i = 0; entry && i < limit; i++) {
    yield entry;
    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
  }
}

function text(content: string | readonly { type: string; text?: string }[], max: number) {
  if (typeof content === "string") return content.slice(0, max);
  return content.slice(0, 8).map(block => block.type === "text" ? block.text?.slice(0, max) : "").join("\n").slice(0, max);
}

function readTarget(cwd: string, path: unknown) {
  if (typeof path !== "string" || path.length > 1024) return;
  // Match Pi read's lexical path handling. Filesystem-dependent aliases are not evidence of the approved target.
  let spelling = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (spelling === "~") spelling = homedir();
  else if (spelling.startsWith("~/") || process.platform === "win32" && spelling.startsWith("~\\")) {
    spelling = join(homedir(), spelling.slice(2));
  } else if (spelling.startsWith("file://")) {
    try { spelling = fileURLToPath(spelling); }
    catch { return; }
  }
  const target = relative(cwd, resolve(cwd, spelling));
  if (target && !isAbsolute(target) && !target.startsWith("..")) return target.split(sep).join("/");
}

export function handoffEvidence(ctx: HandoffContext, hasRead: boolean) {
  let report: { id: string; text: string } | undefined;
  let waiting = false;
  const outcomes: string[] = [];
  const reads = new Map<string, ReadOutcome>();
  const readResults = new Map<string, ReadOutcome>();
  for (const entry of recent(ctx)) {
    // A Supervisor append already acted on this report. A subsequent explicit user instruction starts a new observation.
    if (entry.type === "custom_message" && (entry.customType === SUPERVISOR_DELIVERY || entry.customType === ENTRY)) return;
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      if (!report) {
        if (message.stopReason !== "stop") return;
        const value = text(message.content, 2200);
        if (!terminal.test(value)) return;
        report = { id: entry.id, text: value };
      } else {
        for (const block of message.content.slice(0, 12)) {
          if (block.type !== "toolCall" || block.name !== "read") continue;
          const outcome = readResults.get(block.id);
          const path = outcome && readTarget(ctx.cwd, block.arguments.path);
          if (path && outcome && !reads.has(path)) reads.set(path, outcome);
        }
      }
    } else if (message.role === "toolResult") {
      if (!report) return;
      if (message.toolName === "read") {
        if (!message.isError) readResults.set(message.toolCallId, "read");
        else if (readDenied.test(text(message.content, 500))) readResults.set(message.toolCallId, "denied");
      }
      if (message.toolName === "wait_for_operations" && !message.isError) {
        const wait = message.details as { phase?: string; ownerKind?: string; settled?: boolean } | undefined;
        waiting ||= wait?.ownerKind === "parent-session" && wait.phase === "waiting" && wait.settled === false;
      }
      if (/^(?:bash|[\w-]*(?:auth_status|whoami|identity_status))$/.test(message.toolName)) outcomes.push(text(message.content, 500));
    } else if (message.role === "user") {
      if (!report) return;
      const assessment = assessHandoff(report.text, text(message.content, 2200), outcomes, waiting, hasRead, reads);
      if (!assessment) return;
      return { ...assessment, identity: digest(JSON.stringify(assessment)), branch: report.id, trigger: handoffTrigger };
    }
  }
}

export function observedHandoffRead(ctx: TranscriptContext) {
  const results = new Map<string, { entryId: string; at: number }>();
  const reads = new Map<string, { entryId: string; at: number }>();
  for (const entry of recent(ctx)) {
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "toolResult" && message.toolName === "read" && !message.isError && text(message.content, 1)) {
        results.set(message.toolCallId, { entryId: entry.id, at: Date.parse(entry.timestamp) });
      } else if (message.role === "assistant" && results.size) {
        for (const block of message.content.slice(0, 12)) {
          if (block.type !== "toolCall" || block.name !== "read") continue;
          const result = results.get(block.id);
          const path = result && readTarget(ctx.cwd, block.arguments.path);
          if (path && result && !reads.has(path)) reads.set(path, result);
        }
      }
    }
    if (entry.type === "custom_message" && entry.customType === SUPERVISOR_DELIVERY) {
      const { eventId, deliveryId } = (entry.details ?? {}) as { eventId?: string; deliveryId?: string };
      if (eventId && deliveryId && reads.size) return { eventId, deliveryId, receiptEntryId: entry.id, reads };
    }
  }
}

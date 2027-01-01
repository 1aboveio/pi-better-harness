export { startDaemon, type Daemon, type DaemonOptions } from "./server.ts";
export { SessionRegistry, type CreateSessionRequest, type SessionRegistryOptions } from "./registry.ts";
export { answerPending, type AnswerOptions, type AnswerResult } from "./remote/answer.ts";
export { EventLog, type EventLogOptions } from "./event-log.ts";
export { HostedSession } from "./hosted-session.ts";
export { defaultServerDir, ensureServerDir, indexPathFor, socketPathFor } from "./paths.ts";
export {
  encodeLine,
  LineDecoder,
  PROTOCOL_VERSION,
  HOSTED_INPUT_CAPABILITY,
  HOSTED_INPUT_RECEIPT_CAPABILITY,
  HOSTED_CANCELLATION_CAPABILITY,
  HOSTED_INPUT_SNAPSHOT_CAPABILITY,
  type CancellationIdentity,
  type CancellationReceipt,
  type HelloCommand,
  type HelloData,
  type ClientCommand,
  type ControlCommand,
  type DialogAnswer,
  type PendingDialog,
  type DaemonCommand,
  type DaemonResponse,
  type ServerMessage,
  type SessionCommand,
  type HostedInputRequest,
  type HostedInputReceiptRequest,
  type HostedInputReceipt,
  type HostedInputSnapshot,
  type HostedExecutorId,
  type SessionResponse,
  type SessionStatus,
  type SessionSummary,
} from "./protocol.ts";
export { checkHello, SERVER_EXTENSION_VERSIONS, serverHello } from "./handshake.ts";
export { DaemonClient, HandshakeError, type ConnectOptions } from "./client.ts";
export { BUNDLE_FORMAT_VERSION, BundleError, createBundle, digestWorktree, materializeWorkspace, verifyBundle, type BundleManifest } from "./core/bundle.ts";
export { OwnershipStore, type OwnershipRecord, type OwnershipState } from "./core/ownership.ts";
export { moveSession, MoveError, type MoveOptions, type MoveResult } from "./move/orchestrate.ts";
export { detachSession, returnSession, type DetachOptions, type ReturnOptions } from "./detach/detach.ts";
export { assertChecks, PreflightError, type CheckResult } from "./move/preflight.ts";

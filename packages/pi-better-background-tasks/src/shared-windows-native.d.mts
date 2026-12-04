import { type Stats } from "node:fs";
import { Socket } from "node:net";
export declare function windowsSystemRoot(env?: NodeJS.ProcessEnv): string;
/** FILETIME is a 64-bit count of 100 ns ticks. Keep every bit of the creation time. */
export declare function windowsProcessStart(pid: number): string | undefined;
/** The process handle checked here is the handle used for termination. */
export declare function stopWindowsProcess(pid: number, expectedStart: string | undefined): void;
/** Before starting any descendants, place this worker into its own unnamed job.
 * The OS closes its sole non-inheritable handle if the worker exits or is stopped.
 */
export declare function ownWindowsWorkerTree(): void;
/** Admission records contain bearer secrets. Reject unrecognized ACEs and any
 * grant outside the current user, SYSTEM or the machine administrators.
 */
export declare function isPrivateRuntimePath(path: string, stat: Stats): boolean;
/** Verify the owner of the very pipe handle passed to Node before writing a
 * protocol message or worker token. Keep ordinary sockets on their Node path.
 */
export declare function connectRuntimeSocket(path: string): Socket;
/** Create each server instance with an explicit security descriptor before its
 * name is visible. A completed connection is an ordinary Node duplex Socket.
 */
export declare function listenPrivateWindowsPipe(path: string, accept: (socket: Socket) => void, onError: (error: Error) => void): () => Promise<void>;

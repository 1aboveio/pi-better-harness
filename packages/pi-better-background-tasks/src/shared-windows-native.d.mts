/** FILETIME is a 64-bit count of 100 ns ticks. Keep every bit of the creation time. */
export declare function windowsProcessStart(pid: number): string | undefined;
/** The process handle checked here is the handle used for termination. */
export declare function stopWindowsProcess(pid: number, expectedStart: string | undefined): void;
/** Before starting any descendants, place this worker into its own unnamed job.
 * The OS closes its sole non-inheritable handle if the worker exits or is stopped.
 */
export declare function ownWindowsWorkerTree(): void;
/**
 * libuv passes null SECURITY_ATTRIBUTES when it binds the first named pipe instance.
 * Supply an owner-only default DACL for that synchronous bind. The thread uses a
 * copy of its own identity, and the dedicated token ends before returning to JS.
 */
export declare function bindPrivateWindowsPipe(bind: () => void): void;

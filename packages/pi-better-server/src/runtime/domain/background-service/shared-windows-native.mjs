// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-windows-native.mjs. Do not edit directly.
import { closeSync } from "node:fs";
import { connect, Socket } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
// Worker threads get a case-sensitive environment copy, even on Windows.
export function windowsSystemRoot(env = process.env) {
    const key = Object.keys(env).find(name => name.toUpperCase() === "SYSTEMROOT");
    const root = key && env[key];
    if (!root)
        throw new Error("Windows runtime requires the SystemRoot environment variable");
    return root;
}
// Private, x64-only bindings. Library resolution and DLL loading are lazy so POSIX
// clients and hosts that only inspect the package never load a native module.
function loadWindowsApi() {
    const require = createRequire(import.meta.url);
    let binding;
    try {
        binding = require.resolve("@koromix/koffi-win32-x64");
    }
    catch {
        // A package manager may have installed the Server dependency below its own package.
        binding = createRequire(require.resolve("pi-better-server/package.json")).resolve("@koromix/koffi-win32-x64");
    }
    const ffi = require(binding);
    const system = join(windowsSystemRoot(), "System32");
    const kernel = ffi.load(join(system, "kernel32.dll"));
    const security = ffi.load(join(system, "advapi32.dll"));
    return {
        ffi, kernel, security,
        openProcess: kernel.func("void *OpenProcess(uint32_t access, int inherit, uint32_t pid)"),
        terminate: kernel.func("int TerminateProcess(void *process, uint32_t code)"),
        createJob: kernel.func("void *CreateJobObjectW(void *attributes, void *name)"),
        setJob: kernel.func("int SetInformationJobObject(void *job, int kind, void *limits, uint32_t size)"),
        assignJob: kernel.func("int AssignProcessToJobObject(void *job, void *process)"),
        self: kernel.func("void *GetCurrentProcess()"),
        close: kernel.func("int CloseHandle(void *handle)"),
        processTimes: kernel.func("int GetProcessTimes(void *process, void *created, void *exited, void *kernel, void *user)"),
        lastError: kernel.func("uint32_t GetLastError()"),
        makePipe: kernel.func("void *CreateNamedPipeW(str16 name, uint32_t access, uint32_t mode, uint32_t instances, uint32_t outSize, uint32_t inSize, uint32_t timeout, void *attributes)"),
        openPipe: kernel.func("void *CreateFileW(str16 path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)"),
        handleSecurity: security.func("uint32_t GetSecurityInfo(void *handle, int kind, uint32_t info, void *owner, void *group, void *dacl, void *sacl, void *descriptor)"),
        connectPipe: kernel.func("int ConnectNamedPipe(void *pipe, void *overlapped)"),
        event: kernel.func("void *CreateEventW(void *attributes, int manual, int initial, void *name)"),
        wait: kernel.func("uint32_t WaitForSingleObject(void *event, uint32_t timeout)"),
        overlappedResult: kernel.func("int GetOverlappedResult(void *pipe, void *overlapped, void *transferred, int wait)"),
        cancel: kernel.func("int CancelIoEx(void *pipe, void *overlapped)"),
        fileDescriptor: ffi.load(process.execPath).func("int uv_open_osfhandle(void *handle)"),
        free: kernel.func("void *LocalFree(void *block)"),
        tokenInformation: security.func("int GetTokenInformation(void *token, int kind, void *data, uint32_t size, void *needed)"),
        openProcessToken: security.func("int OpenProcessToken(void *process, uint32_t access, void *token)"),
        fileSecurity: security.func("uint32_t GetNamedSecurityInfoW(str16 name, int kind, uint32_t info, void *owner, void *group, void *acl, void *sacl, void *descriptor)"),
        getAce: security.func("int GetAce(void *acl, uint32_t index, void *entry)"),
        sidString: security.func("int ConvertSidToStringSidW(void *sid, void *text)"),
        descriptor: security.func("int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 text, uint32_t revision, void *descriptor, void *size)"),
        decode: ffi.decode,
    };
}
let windows;
export function windowsApi() { return windows ??= loadWindowsApi(); }
const api = windowsApi;
function creationTime(handle) {
    const created = Buffer.alloc(8);
    if (!api().processTimes(handle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8)))
        return undefined;
    return created.readBigUInt64LE().toString();
}
/** FILETIME is a 64-bit count of 100 ns ticks. Keep every bit of the creation time. */
export function windowsProcessStart(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)
        return undefined;
    const os = api();
    const handle = os.openProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
    if (!handle)
        return undefined;
    try {
        return creationTime(handle);
    }
    finally {
        os.close(handle);
    }
}
/** Observe exit and creation time through one process handle. A denied or
 * otherwise uncertain query supplies no evidence that the owner has exited. */
export function windowsExecutionOwnerStatus(pid, expectedStart) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || !/^[1-9]\d{0,19}$/.test(expectedStart))
        return "unverified";
    const os = api();
    const handle = os.openProcess(0x101000 /* SYNCHRONIZE | QUERY_LIMITED_INFORMATION */, 0, pid);
    if (!handle)
        return os.lastError() === 87 /* ERROR_INVALID_PARAMETER */ ? "absent" : "unverified";
    try {
        const state = os.wait(handle, 0);
        if (state === 0)
            return "absent";
        if (state !== 258 /* WAIT_TIMEOUT */)
            return "unverified";
        const start = creationTime(handle);
        return !start ? "unverified" : start === expectedStart ? "verified" : "absent";
    }
    finally {
        os.close(handle);
    }
}
/** The process handle checked here is the handle used for termination. */
export function stopWindowsProcess(pid, expectedStart) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !expectedStart)
        throw new Error("Cannot verify Windows worker identity");
    const os = api();
    const handle = os.openProcess(0x1001 /* QUERY_LIMITED_INFORMATION | TERMINATE */, 0, pid);
    if (!handle)
        throw new Error("Cannot open the recorded Windows worker");
    try {
        if (creationTime(handle) !== expectedStart)
            throw new Error("Windows worker creation time differs");
        if (!os.terminate(handle, 1))
            throw new Error("Cannot stop the verified Windows worker");
    }
    finally {
        os.close(handle);
    }
}
let workerJob;
/** Before starting any descendants, place this worker into its own unnamed job.
 * The OS closes its sole non-inheritable handle if the worker exits or is stopped.
 */
export function ownWindowsWorkerTree() {
    if (workerJob)
        return;
    const os = api();
    const job = os.createJob(null, null);
    if (!job)
        throw new Error("Cannot create Windows worker job");
    try {
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Windows x64.
        const limits = Buffer.alloc(144);
        limits.writeUInt32LE(0x2000 /* JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE */, 16);
        if (!os.setJob(job, 9, limits, limits.length) || !os.assignJob(job, os.self())) {
            throw new Error("Cannot contain the Windows worker process tree");
        }
        workerJob = job;
    }
    finally {
        if (!workerJob)
            os.close(job);
    }
}
export function sidString(pointer) {
    const text = Buffer.alloc(8);
    const os = api();
    if (!pointer || !os.sidString(pointer, text))
        throw new Error("Cannot read Windows security identifier");
    try {
        return os.decode.string16(text.readBigUInt64LE());
    }
    finally {
        os.free(text.readBigUInt64LE());
    }
}
let currentUserSid;
export function userSid() {
    if (currentUserSid)
        return currentUserSid;
    const os = api(), token = Buffer.alloc(8), user = Buffer.alloc(256);
    if (!os.openProcessToken(os.self(), 8 /* TOKEN_QUERY */, token))
        throw new Error("Cannot read Windows process token");
    try {
        if (!os.tokenInformation(token.readBigUInt64LE(), 1 /* TokenUser */, user, user.length, Buffer.alloc(4))) {
            throw new Error("Cannot read Windows process user");
        }
        return currentUserSid = sidString(user.readBigUInt64LE());
    }
    finally {
        os.close(token.readBigUInt64LE());
    }
}
/** Admission records contain bearer secrets. Reject unrecognized ACEs and any
 * grant outside the current user, SYSTEM or the machine administrators.
 */
export function isPrivateRuntimePath(path, stat) {
    if (stat.isSymbolicLink())
        return false;
    if (process.platform !== "win32")
        return stat.uid === process.getuid?.() && !(stat.mode & 0o077);
    const os = api(), user = userSid();
    const owner = Buffer.alloc(8), dacl = Buffer.alloc(8), descriptor = Buffer.alloc(8);
    const trusted = (sid) => sid === user || sid === "S-1-5-18" || sid === "S-1-5-32-544";
    // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
    if (os.fileSecurity(path, 1, 5, owner, null, dacl, null, descriptor))
        return false;
    try {
        const acl = dacl.readBigUInt64LE();
        if (!acl || !trusted(sidString(owner.readBigUInt64LE())))
            return false;
        const count = os.decode.uint16(acl + 4n);
        const entry = Buffer.alloc(8);
        for (let index = 0; index < count; index++) {
            if (!os.getAce(acl, index, entry))
                return false;
            const ace = entry.readBigUInt64LE(), type = os.decode.uint8(ace);
            if (type === 1 /* ACCESS_DENIED_ACE */)
                continue;
            if (type !== 0 /* ACCESS_ALLOWED_ACE */)
                return false;
            const sid = sidString(ace + 8n);
            if (sid === "S-1-3-0" && (os.decode.uint8(ace + 1n) & 8) /* inherit-only CREATOR OWNER */)
                continue;
            if (!trusted(sid))
                return false;
        }
        return true;
    }
    finally {
        os.free(descriptor.readBigUInt64LE());
    }
}
/** Verify the owner of the very pipe handle passed to Node before writing a
 * protocol message or worker token. Keep ordinary sockets on their Node path.
 */
export function connectRuntimeSocket(path) {
    if (process.platform !== "win32" || !path.startsWith(String.raw `\\.\pipe` + "\\pi-better-"))
        return connect(path);
    const os = api();
    try {
        // READ_CONTROL, GENERIC_READ | GENERIC_WRITE, OVERLAPPED and identification-only SQOS.
        const handle = os.openPipe(path, 0xc0020000, 3, null, 3, 0x40110000, null);
        if (!handle || BigInt.asIntN(64, handle) === -1n) {
            const code = os.lastError();
            const socketCode = code === 2 ? "ENOENT" : code === 231 ? "ECONNREFUSED" : code === 5 ? "EACCES" : "EIO";
            throw Object.assign(new Error(`Windows managed connection failed (Win32 ${code})`), { code: socketCode });
        }
        let owned = true;
        try {
            const owner = Buffer.alloc(8), descriptor = Buffer.alloc(8);
            if (os.handleSecurity(handle, 6 /* SE_KERNEL_OBJECT */, 1 /* OWNER_SECURITY_INFORMATION */, owner, null, null, null, descriptor)) {
                throw new Error("Cannot verify the Windows pipe owner");
            }
            try {
                if (sidString(owner.readBigUInt64LE()) !== userSid())
                    throw new Error("Windows pipe belongs to a different user");
            }
            finally {
                os.free(descriptor.readBigUInt64LE());
            }
            const fd = os.fileDescriptor(handle);
            if (fd < 0)
                throw new Error("Cannot adopt Windows pipe handle");
            owned = false;
            let socket;
            try {
                socket = new Socket({ fd, readable: true, writable: true });
            }
            catch (error) {
                closeSync(fd);
                throw error;
            }
            process.nextTick(() => {
                if (!socket.destroyed)
                    socket.emit("connect");
            });
            return socket;
        }
        finally {
            if (owned)
                os.close(handle);
        }
    }
    catch (error) {
        const socket = new Socket();
        socket.destroy(error);
        return socket;
    }
}
/** Create each server instance with an explicit security descriptor before its
 * name is visible. A completed connection is an ordinary Node duplex Socket.
 */
export function listenPrivateWindowsPipe(path, accept, onError) {
    const os = api();
    const descriptor = Buffer.alloc(8);
    if (!os.descriptor(`O:${userSid()}D:P(A;;GA;;;${userSid()})`, 1, descriptor, null))
        throw new Error("Cannot create private Windows pipe permissions");
    const attributes = Buffer.alloc(24); // x64 SECURITY_ATTRIBUTES, non-inheritable
    attributes.writeUInt32LE(attributes.length);
    attributes.writeBigUInt64LE(descriptor.readBigUInt64LE(), 8);
    let stopping = false;
    let pending;
    let finish;
    const closed = new Promise(resolve => { finish = resolve; });
    const failure = (name) => new Error(`Windows pipe ${name} failed (Win32 ${os.lastError()})`);
    const release = () => {
        os.free(descriptor.readBigUInt64LE());
        finish();
    };
    function listen(first) {
        // FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX and an exclusive first bind.
        const pipe = os.makePipe(path, 0x40000003 | (first ? 0x80000 : 0), 8 /* PIPE_REJECT_REMOTE_CLIENTS */, 255, 65536, 65536, 0, attributes);
        if (!pipe || BigInt.asIntN(64, pipe) === -1n)
            throw failure("creation");
        const event = os.event(null, 1, 0, null);
        if (!event) {
            os.close(pipe);
            throw failure("event creation");
        }
        // Keep this storage alive until the kernel completes or cancels the accept.
        const operation = Buffer.alloc(32);
        operation.writeBigUInt64LE(event, 24);
        pending = pipe;
        const complete = (error) => {
            os.close(event);
            pending = undefined;
            let owned = true;
            try {
                if (stopping) {
                    release();
                    return;
                }
                if (error)
                    throw error;
                // Always own a listening instance before handing off the connected one.
                listen(false);
                const fd = os.fileDescriptor(pipe);
                if (fd < 0)
                    throw failure("file descriptor adoption");
                owned = false;
                let socket;
                try {
                    socket = new Socket({ fd, readable: true, writable: true });
                }
                catch (cause) {
                    closeSync(fd);
                    throw cause;
                }
                accept(socket);
            }
            catch (cause) {
                if (!pending) {
                    stopping = true;
                    release();
                }
                onError(cause);
            }
            finally {
                if (owned)
                    os.close(pipe);
            }
        };
        if (os.connectPipe(pipe, operation)) {
            queueMicrotask(complete);
            return;
        }
        const code = os.lastError();
        if (code === 535 /* ERROR_PIPE_CONNECTED */) {
            queueMicrotask(complete);
            return;
        }
        if (code !== 997 /* ERROR_IO_PENDING */) {
            pending = undefined;
            os.close(event);
            os.close(pipe);
            throw new Error(`Windows pipe accept failed (Win32 ${code})`);
        }
        os.wait.async(event, 0xffffffff, (error, result) => {
            if (!error && result === 0 && os.overlappedResult(pipe, operation, Buffer.alloc(4), 0))
                complete();
            else
                complete(error ?? failure("connection"));
        });
    }
    try {
        listen(true);
    }
    catch (cause) {
        release();
        throw cause;
    }
    return () => {
        if (!stopping) {
            stopping = true;
            if (pending)
                os.cancel(pending, null);
        }
        return closed;
    };
}

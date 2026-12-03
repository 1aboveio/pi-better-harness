// Generated fixed launch domain from packages/pi-better-background-tasks/src/shared-windows-native.mjs. Do not edit directly.
import { createRequire } from "node:module";
import { join } from "node:path";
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
    const system = join(process.env.SystemRoot, "System32");
    const kernel = ffi.load(join(system, "kernel32.dll"));
    const security = ffi.load(join(system, "advapi32.dll"));
    return {
        openProcess: kernel.func("void *OpenProcess(uint32_t access, int inherit, uint32_t pid)"),
        terminate: kernel.func("int TerminateProcess(void *process, uint32_t code)"),
        createJob: kernel.func("void *CreateJobObjectW(void *attributes, void *name)"),
        setJob: kernel.func("int SetInformationJobObject(void *job, int kind, void *limits, uint32_t size)"),
        assignJob: kernel.func("int AssignProcessToJobObject(void *job, void *process)"),
        self: kernel.func("void *GetCurrentProcess()"),
        close: kernel.func("int CloseHandle(void *handle)"),
        processTimes: kernel.func("int GetProcessTimes(void *process, void *created, void *exited, void *kernel, void *user)"),
        lastError: kernel.func("uint32_t GetLastError()"),
        thread: kernel.func("void *GetCurrentThread()"),
        free: kernel.func("void *LocalFree(void *block)"),
        impersonateSelf: security.func("int ImpersonateSelf(int level)"),
        revert: security.func("int RevertToSelf()"),
        openToken: security.func("int OpenThreadToken(void *thread, uint32_t access, int asSelf, void *token)"),
        tokenInformation: security.func("int GetTokenInformation(void *token, int kind, void *data, uint32_t size, void *needed)"),
        setTokenInformation: security.func("int SetTokenInformation(void *token, int kind, void *data, uint32_t size)"),
        sidString: security.func("int ConvertSidToStringSidW(void *sid, void *text)"),
        descriptor: security.func("int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 text, uint32_t revision, void *descriptor, void *size)"),
        dacl: security.func("int GetSecurityDescriptorDacl(void *descriptor, void *present, void *acl, void *defaulted)"),
        decode: ffi.decode,
    };
}
let windows;
function api() { return windows ??= loadWindowsApi(); }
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
/**
 * libuv passes null SECURITY_ATTRIBUTES when it binds the first named pipe instance.
 * Supply an owner-only default DACL for that synchronous bind. The thread uses a
 * copy of its own identity, and the dedicated token ends before returning to JS.
 */
export function bindPrivateWindowsPipe(bind) {
    const os = api();
    const check = (ok, operation) => {
        if (!ok)
            throw new Error(`Cannot secure Windows managed pipe: ${operation} (Win32 ${os.lastError()})`);
    };
    const token = Buffer.alloc(8), sidText = Buffer.alloc(8), descriptor = Buffer.alloc(8);
    check(os.impersonateSelf(2 /* SecurityImpersonation */), "ImpersonateSelf");
    try {
        check(os.openToken(os.thread(), 0x88 /* TOKEN_QUERY | TOKEN_ADJUST_DEFAULT */, 1, token), "OpenThreadToken");
        const user = Buffer.alloc(256);
        check(os.tokenInformation(token.readBigUInt64LE(), 1 /* TokenUser */, user, user.length, Buffer.alloc(4)), "GetTokenInformation");
        check(os.sidString(user.readBigUInt64LE(), sidText), "ConvertSidToStringSid");
        const sid = os.decode(sidText.readBigUInt64LE(), "char16_t", -1);
        if (typeof sid !== "string" || !/^S-1-(?:\d+-)+\d+$/.test(sid))
            throw new Error("Cannot identify current Windows user");
        check(os.descriptor(`D:P(A;;GA;;;${sid})`, 1, descriptor, null), "ConvertStringSecurityDescriptor");
        const acl = Buffer.alloc(8), present = Buffer.alloc(4);
        check(os.dacl(descriptor.readBigUInt64LE(), present, acl, Buffer.alloc(4)) && present.readUInt32LE() && acl.readBigUInt64LE(), "GetSecurityDescriptorDacl");
        check(os.setTokenInformation(token.readBigUInt64LE(), 6 /* TokenDefaultDacl */, acl, acl.length), "SetTokenInformation");
        bind();
    }
    finally {
        if (descriptor.readBigUInt64LE())
            os.free(descriptor.readBigUInt64LE());
        if (sidText.readBigUInt64LE())
            os.free(sidText.readBigUInt64LE());
        if (token.readBigUInt64LE())
            os.close(token.readBigUInt64LE());
        check(os.revert(), "RevertToSelf");
    }
}

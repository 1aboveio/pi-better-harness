import { createRequire } from "node:module";
import { join } from "node:path";

// Private, x64-only bindings. Library resolution and DLL loading are lazy so POSIX
// clients and hosts that only inspect the package never load a native module.
function loadWindowsApi() {
  const ffi = createRequire(import.meta.url)("@koromix/koffi-win32-x64");
  const system = join(process.env.SystemRoot!, "System32");
  const kernel = ffi.load(join(system, "kernel32.dll"));
  const security = ffi.load(join(system, "advapi32.dll"));
  return {
    openProcess: kernel.func("void *OpenProcess(uint32_t access, int inherit, uint32_t pid)"),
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

let windows: ReturnType<typeof loadWindowsApi> | undefined;
function api() { return windows ??= loadWindowsApi(); }

/** FILETIME is a 64-bit count of 100 ns ticks. Keep every bit of the creation time. */
export function windowsProcessStart(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
  const os = api();
  const process = os.openProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
  if (!process) return undefined;
  try {
    const created = Buffer.alloc(8);
    if (!os.processTimes(process, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return undefined;
    return created.readBigUInt64LE().toString();
  } finally { os.close(process); }
}

/**
 * libuv passes null SECURITY_ATTRIBUTES when it binds the first named pipe instance.
 * Supply an owner-only default DACL for that synchronous bind. The thread uses a
 * copy of its own identity, and the dedicated token ends before returning to JS.
 */
export function bindPrivateWindowsPipe(bind: () => void): void {
  const os = api();
  const check = (ok: unknown, operation: string) => {
    if (!ok) throw new Error(`Cannot secure Windows managed pipe: ${operation} (Win32 ${os.lastError()})`);
  };
  const token = Buffer.alloc(8), sidText = Buffer.alloc(8), descriptor = Buffer.alloc(8);
  check(os.impersonateSelf(2 /* SecurityImpersonation */), "ImpersonateSelf");
  try {
    check(os.openToken(os.thread(), 0x88 /* TOKEN_QUERY | TOKEN_ADJUST_DEFAULT */, 1, token), "OpenThreadToken");
    const user = Buffer.alloc(256);
    check(os.tokenInformation(token.readBigUInt64LE(), 1 /* TokenUser */, user, user.length, Buffer.alloc(4)), "GetTokenInformation");
    check(os.sidString(user.readBigUInt64LE(), sidText), "ConvertSidToStringSid");
    const sid = os.decode(sidText.readBigUInt64LE(), "char16_t", -1);
    if (typeof sid !== "string" || !/^S-1-(?:\d+-)+\d+$/.test(sid)) throw new Error("Cannot identify current Windows user");
    check(os.descriptor(`D:P(A;;GA;;;${sid})`, 1, descriptor, null), "ConvertStringSecurityDescriptor");
    const acl = Buffer.alloc(8), present = Buffer.alloc(4);
    check(os.dacl(descriptor.readBigUInt64LE(), present, acl, Buffer.alloc(4)) && present.readUInt32LE() && acl.readBigUInt64LE(), "GetSecurityDescriptorDacl");
    check(os.setTokenInformation(token.readBigUInt64LE(), 6 /* TokenDefaultDacl */, acl, acl.length), "SetTokenInformation");
    bind();
  } finally {
    if (descriptor.readBigUInt64LE()) os.free(descriptor.readBigUInt64LE());
    if (sidText.readBigUInt64LE()) os.free(sidText.readBigUInt64LE());
    if (token.readBigUInt64LE()) os.close(token.readBigUInt64LE());
    check(os.revert(), "RevertToSelf");
  }
}

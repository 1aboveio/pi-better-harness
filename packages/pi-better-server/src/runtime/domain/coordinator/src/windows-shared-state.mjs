// Generated canonical coordinator. Do not edit directly.
import { lstatSync, opendirSync, readdirSync } from "node:fs";
import { join, win32 } from "node:path";
import { userInfo } from "node:os";
import { sidString, userSid, windowsApi, windowsSystemRoot } from "../../background/shared-windows-native.mjs";
const trustedInstaller = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const remediation = "Use a private local NTFS directory. Set PI_SERVER_RUNTIME_ROOT before starting pi for the code cache, PI_SERVER_DIR for a new transport, or PI_CODING_AGENT_DIR for a new agent.";
export class WindowsDirectoryError extends Error {
    path;
    reason;
    ace;
    ntstatus;
    constructor(path, reason, ace, ntstatus) {
        super(`permission: unsafe directory or file at ${path}: ${reason}. ${remediation}`);
        this.path = path;
        this.reason = reason;
        this.ace = ace;
        this.ntstatus = ntstatus;
    }
}
function unsafe(path, reason, ace, ntstatus) {
    throw new WindowsDirectoryError(path, reason, ace, ntstatus);
}
function loadBindings() {
    const os = windowsApi(), { ffi, kernel } = os;
    const unicode = ffi.struct({ length: "uint16_t", maximumLength: "uint16_t", buffer: "str16" });
    const attributes = ffi.struct({ length: "uint32_t", root: "void *", name: ffi.pointer(unicode),
        flags: "uint32_t", descriptor: "void *", qos: "void *" });
    const nt = ffi.load(join(windowsSystemRoot(), "System32", "ntdll.dll"));
    return {
        ...os,
        openChild: nt.func("NtCreateFile", "int32_t", ["void *", "uint32_t", ffi.pointer(attributes), "void *",
            "void *", "uint32_t", "uint32_t", "uint32_t", "uint32_t", "void *", "uint32_t"]),
        info: kernel.func("int GetFileInformationByHandleEx(void *handle, int kind, void *info, uint32_t size)"),
        driveType: kernel.func("uint32_t GetDriveTypeW(str16 root)"),
        volume: kernel.func("int GetVolumeInformationByHandleW(void *handle, void *label, uint32_t n, void *serial, void *maxName, void *flags, void *fs, uint32_t size)"),
        finalPath: kernel.func("uint32_t GetFinalPathNameByHandleW(void *handle, void *path, uint32_t size, uint32_t flags)"),
    };
}
let bindings;
const api = () => bindings ??= loadBindings();
function checkObject(handle, path, ancestor, directory, codeAncestor = false) {
    const os = api(), info = Buffer.alloc(8);
    if (!os.info(handle, 9 /* FileAttributeTagInfo */, info, info.length))
        unsafe(path, "unreadable file attributes");
    const flags = info.readUInt32LE();
    if (flags & 0x400)
        unsafe(path, "reparse point");
    if (directory !== undefined && Boolean(flags & 0x10) !== directory)
        unsafe(path, "unexpected object type");
    const owner = Buffer.alloc(8), dacl = Buffer.alloc(8), descriptor = Buffer.alloc(8);
    if (os.handleSecurity(handle, 1, 5, owner, null, dacl, null, descriptor))
        unsafe(path, "unreadable owner or DACL");
    try {
        const trusted = (sid) => sid === userSid() || sid === "S-1-5-18" || sid === "S-1-5-32-544" || (ancestor && sid === trustedInstaller);
        if (!trusted(sidString(owner.readBigUInt64LE())))
            unsafe(path, "untrusted owner");
        const acl = dacl.readBigUInt64LE();
        if (!acl)
            unsafe(path, "missing DACL");
        const count = os.decode.uint16(acl + 4n), entry = Buffer.alloc(8);
        for (let i = 0; i < count; i++) {
            if (!os.getAce(acl, i, entry))
                unsafe(path, "unreadable ACE");
            const ace = entry.readBigUInt64LE(), type = os.decode.uint8(ace), aceFlags = os.decode.uint8(ace + 1n);
            const inheritOnly = aceFlags & 8;
            if (type === 1)
                continue; // Ignoring deny ACEs can only narrow the accepted set.
            if (type !== 0)
                unsafe(path, `unsupported ACE type ${type}`);
            const sid = sidString(ace + 8n);
            if (trusted(sid) || (inheritOnly && (ancestor || sid === "S-1-3-0")))
                continue;
            const mask = os.decode.uint32(ace + 4n);
            // Existing protected children cannot be displaced by grants to add siblings.
            // NTFS permits setting a directory reparse point only while it is empty.
            // The Node loader also searches code ancestors for dependencies and package metadata.
            const allowed = codeAncestor ? 0x1200a9 : ancestor ? 0x1201bf : 0;
            if ((mask & ~allowed) !== 0)
                unsafe(path, `untrusted Allow access mask 0x${mask.toString(16)}`, { mask, flags: aceFlags, scope: codeAncestor ? "code-ancestor" : ancestor ? "ancestor" : "private-object" });
        }
    }
    finally {
        os.free(descriptor.readBigUInt64LE());
    }
}
function ambiguousComponent(name) {
    return !name || /[:<>|"?*\x00-\x1f]|[. ]$/.test(name) || /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(name);
}
function checkPath(path, directory, create, code = false, expandShortName = false) {
    const os = api(), root = win32.parse(path).root;
    if (!/^[A-Za-z]:\\$/.test(root) || path === root || win32.normalize(path) !== path || os.driveType(root) !== 3)
        unsafe(path, "expected a canonical path on a local fixed volume");
    // Preserve the original system-managed namespace above the OS profile for
    // profile installations. External caches must prove code ancestry to the volume.
    const profile = code ? userInfo().homedir.toLowerCase() : "";
    const inProfile = path.toLowerCase().startsWith(profile + "\\");
    // An 8.3 profile name need not have the same length as its long name. Apply
    // code ACLs from profile depth down, then prove the prefix on the open handle
    // before accepting any system-managed ancestor above it.
    const profileDepth = profile.split("\\").length - 1;
    const codeAncestor = (depth) => Boolean(code) && (depth >= profileDepth || (code === true && !inProfile));
    const names = path.slice(root.length).split("\\");
    if (names.some(ambiguousComponent))
        unsafe(path, "ambiguous Windows path");
    const handle = os.openPipe(root, 0x20080, 7, null, 3, 0x02200000, null);
    if (!handle || BigInt.asIntN(64, handle) === -1n)
        unsafe(root, "cannot open volume root");
    const handles = [handle], descriptor = Buffer.alloc(8);
    try {
        const fs = Buffer.alloc(64), final = Buffer.alloc((expandShortName ? 32768 : path.length + 8) * 2);
        const capacity = final.length / 2;
        if (!os.volume(handle, null, 0, null, null, null, fs, 32) || fs.toString("utf16le").split("\0")[0] !== "NTFS")
            unsafe(root, "expected NTFS");
        const size = os.finalPath(handle, final, capacity, 0);
        if (!size || size >= capacity || final.toString("utf16le", 0, size * 2).slice(4).toLowerCase() !== root.toLowerCase())
            unsafe(root, "redirected drive root");
        checkObject(handle, root, true, true, codeAncestor(0));
        if (create && !os.descriptor(`D:P(A;OICI;FA;;;${userSid()})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`, 1, descriptor, null))
            unsafe(path, "cannot prepare private DACL");
        let current = root;
        for (const [index, name] of names.entries()) {
            current = join(current, name);
            const ancestor = index < names.length - 1, length = Buffer.byteLength(name, "utf16le");
            const attributes = { length: 48, root: handles.at(-1), name: { length, maximumLength: length + 2, buffer: name },
                flags: 0x40 /* OBJ_CASE_INSENSITIVE */, descriptor: descriptor.readBigUInt64LE() || null, qos: null };
            const out = Buffer.alloc(8);
            // A single component, relative to the already checked handle. OPEN_REPARSE_POINT
            // opens a link itself. FILE_OPEN_IF supplies the protected DACL at creation.
            const access = code === true && !ancestor ? 0x20086 : 0x20080; // Only a cache needs write access.
            const status = os.openChild(out, access, attributes, Buffer.alloc(16), null, 0, 7, create ? 3 : 1, 0x00200000 | (ancestor || directory ? 1 : directory === false ? 0x40 : 0), null, 0);
            if (status < 0)
                unsafe(current, `cannot open verified component (NTSTATUS 0x${(status >>> 0).toString(16)})`, undefined, status >>> 0);
            const child = out.readBigUInt64LE();
            handles.push(child);
            checkObject(child, current, ancestor, ancestor || directory, ancestor ? codeAncestor(index + 1) : code === "extension");
        }
        // A shared ancestor could have been empty when opened. Once its verified
        // child exists and cannot be deleted by peers, NTFS prevents retagging it.
        let ancestorPath = root;
        for (let i = 0; i < handles.length - 1; i++) {
            const tag = Buffer.alloc(8);
            if (!os.info(handles[i], 9, tag, tag.length) || (tag.readUInt32LE() & 0x400))
                unsafe(ancestorPath, "reparse point during verification");
            ancestorPath = join(ancestorPath, names[i]);
        }
        // Catch drive aliases, short names and native/Win32 normalization differences.
        const result = os.finalPath(handles.at(-1), final, capacity, 0);
        if (!result || result >= capacity)
            unsafe(path, "cannot resolve verified handle");
        const canonical = final.toString("utf16le", 0, result * 2).slice(4);
        if (!expandShortName && canonical.toLowerCase() !== path.toLowerCase())
            unsafe(path, "noncanonical path");
        if (code === "extension") {
            const parts = canonical.slice(root.length).split("\\");
            if (!canonical.toLowerCase().startsWith(root.toLowerCase()) || parts.length !== names.length || parts.some(ambiguousComponent))
                unsafe(path, "unexpected resolved path");
            // Outside the OS profile even the volume root must pass the code policy.
            // Reuse the handles we walked, never reopen a user-controlled path.
            if (!canonical.toLowerCase().startsWith(profile + "\\")) {
                for (let depth = 0; depth < Math.min(profileDepth, parts.length); depth++) {
                    checkObject(handles[depth], join(root, ...parts.slice(0, depth)), true, true, true);
                }
            }
        }
        return canonical;
    }
    finally {
        for (const opened of handles.reverse())
            os.close(opened);
        if (descriptor.readBigUInt64LE())
            os.free(descriptor.readBigUInt64LE());
    }
}
export function ensureWindowsDirectory(path, create = true) { checkPath(path, true, create); }
export function verifiedWindowsTemp(path) { return checkPath(path, true, false, false, true); }
export function ensureWindowsCodeDirectory(path, create = true) { checkPath(path, true, create, true); }
export function checkWindowsFile(path) { checkPath(path, false, false); }
/** Extension code may be readable by other accounts. Never create it or grant writes. */
export function assertWindowsExtensionSource(path) {
    if (!/^[a-z]:[\\/]/i.test(path))
        unsafe(path, "expected an absolute local drive path");
    return checkPath(win32.normalize(path), undefined, false, "extension", true);
}
/** Check an existing child of an already-verified private directory. */
export function checkWindowsPrivateChild(path, directory, missingOk = false) {
    const os = api();
    const handle = os.openPipe(win32.toNamespacedPath(path), 0x20080, 7, null, 3, 0x02200000, null);
    if (!handle || BigInt.asIntN(64, handle) === -1n) {
        const code = os.lastError();
        if (missingOk && code === 2)
            return; // SQLite may remove a sidecar as the last peer closes.
        unsafe(path, `cannot inspect existing object (Win32 ${code})`);
    }
    try {
        checkObject(handle, path, false, directory);
    }
    finally {
        os.close(handle);
    }
}
/** The caller owns the descriptor for the same non-inheritable handle checked here. */
export function openWindowsPrivateFile(path) {
    const os = api();
    // Include FILE_READ_DATA in addition to the attribute and security access.
    const handle = os.openPipe(win32.toNamespacedPath(path), 0x20081, 7, null, 3, 0x02200000, null);
    if (!handle || BigInt.asIntN(64, handle) === -1n)
        unsafe(path, `cannot open existing file (Win32 ${os.lastError()})`);
    try {
        checkObject(handle, path, false, false);
        const fd = os.fileDescriptor(handle);
        if (fd < 0)
            unsafe(path, "cannot adopt verified file handle");
        return fd;
    }
    catch (error) {
        os.close(handle);
        throw error;
    }
}
// Bound into the Server's canonical coordinator build. Standalone copies
// retain their existing refusal on Windows.
export const windowsSharedState = process.platform === "win32" && process.arch === "x64" ? {
    ensureDirectory: ensureWindowsDirectory, checkChild: checkWindowsPrivateChild,
} : undefined;
/** Check the effective NTFS access on a newly created private staging file. */
export function checkWindowsExecuteAccess(path) {
    const os = windowsApi();
    const handle = os.openPipe(win32.toNamespacedPath(path), 0x20 /* FILE_EXECUTE */, 7, null, 3, 0x00200000, null);
    if (!handle || BigInt.asIntN(64, handle) === -1n)
        throw new WindowsExecuteAccessError(path, os.lastError());
    os.close(handle);
}
export class WindowsExecuteAccessError extends WindowsDirectoryError {
    win32Code;
    constructor(path, win32Code) {
        super(path, `cannot open for execution (Win32 ${win32Code})`);
        this.win32Code = win32Code;
    }
}
/** Called on cold admission, inside a verified private directory, before reuse.
 * Check parents before enumeration. An existing child can carry an explicit ACL.
 */
export function checkWindowsContents(root, names, budget, singleLinks = false) {
    const os = api();
    // Production checks the entire tree. A diagnostic can stop without claiming verification.
    const directoryHandle = budget && !names ? opendirSync(root) : undefined;
    try {
        const children = function* () {
            if (!directoryHandle) {
                yield* names ?? readdirSync(root);
                return;
            }
            let entry;
            while ((entry = directoryHandle.readSync()))
                yield entry.name;
        };
        for (const name of children()) {
            budget?.();
            const path = join(root, name);
            const stat = lstatSync(path, { throwIfNoEntry: false });
            if (!stat)
                continue;
            const directory = stat.isDirectory();
            if (singleLinks && stat.isFile() && stat.nlink !== 1)
                unsafe(path, "hard-linked file");
            const handle = os.openPipe(win32.toNamespacedPath(path), 0x20080, 7, null, 3, 0x02200000, null);
            if (!handle || BigInt.asIntN(64, handle) === -1n) {
                const code = os.lastError();
                if (code === 2 || code === 3)
                    continue; // A trusted writer removed this entry.
                unsafe(path, `cannot inspect existing object (Win32 ${code})`);
            }
            try {
                checkObject(handle, path, false, directory);
            }
            finally {
                os.close(handle);
            }
            if (directory) {
                try {
                    checkWindowsContents(path, undefined, budget, singleLinks);
                }
                catch (error) {
                    if (error.code === "ENOENT")
                        continue;
                    throw error;
                }
            }
        }
    }
    finally {
        directoryHandle?.closeSync();
    }
}

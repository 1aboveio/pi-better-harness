import { closeSync, fstatSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, join, win32 } from "node:path";
import * as windowsDirectory from "pi-better-server/src/runtime/windows-directory.ts";
import { windowsApi } from "pi-better-server/src/runtime/windows-native.ts";

const leaseName = "lease-v1";
const marker = (directory: string) => `pi-better-harness:generation:v1:${basename(directory)}\n`;
const genericRead = 0x80000000;
const genericWrite = 0x40000000;
const shareReadWrite = 3;
const openReparsePoint = 0x00200000;

function openLease(path: string, access: number, share: number, disposition: number) {
  const os = windowsApi();
  const handle = os.openPipe(win32.toNamespacedPath(path), access, share, null, disposition, openReparsePoint, null);
  if (!handle || BigInt.asIntN(64, handle) === -1n) {
    const code = os.lastError();
    // A sharing or lock violation establishes only that cleanup must wait.
    if (disposition === 3 && (code === 32 || code === 33)) return undefined;
    throw new Error(`Cannot open Windows generation lease ${path} (Win32 ${code})`);
  }
  const fd = os.fileDescriptor(handle);
  if (fd >= 0) return fd;
  os.close(handle);
  throw new Error(`Cannot adopt Windows generation lease ${path}`);
}

/** CREATE_NEW is the only way to acquire the first reference. Only explicit
 * Node stdio mappings duplicate it. None of the consumers reopen it by path. */
export function createWindowsGenerationLease(directory: string): number {
  const fd = openLease(join(directory, leaseName), genericRead + genericWrite, shareReadWrite, 1 /* CREATE_NEW */)!;
  try {
    const record = Buffer.from(marker(directory));
    if (writeSync(fd, record, 0, record.length, 0) !== record.length) throw new Error("Incomplete Windows generation lease record");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function noReferences(directory: string) {
  const lease = join(directory, leaseName);
  const file = lstatSync(lease, { bigint: true, throwIfNoEntry: false });
  const record = marker(directory);
  if (!file?.isFile() || file.nlink !== 1n || file.size !== BigInt(Buffer.byteLength(record))) return false;
  windowsDirectory.checkWindowsPrivateChild(lease, false);
  // The kernel denies this exclusive open while any duplicate of the original
  // read/write handle exists. Nothing can inherit that handle after the last
  // duplicate closes, even between this check and the rename to discard.
  const fd = openLease(lease, genericRead, 0, 3 /* OPEN_EXISTING */);
  if (fd === undefined) return false;
  try {
    const opened = fstatSync(fd, { bigint: true });
    return opened.isFile() && opened.dev === file.dev && opened.ino === file.ino && opened.nlink === 1n &&
      opened.size === file.size && readFileSync(fd, "utf8") === record;
  } finally { closeSync(fd); }
}

export function reclaimWindowsGenerations(state: string, current: string) {
  const reclaimed: string[] = [];
  for (const name of readdirSync(state)) {
    if (!/^(?:discard-)?live-[1-9]\d*-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(state, name);
    if (path === current) continue;
    try {
      windowsDirectory.checkWindowsPrivateChild(path, true);
      const discard = name.startsWith("discard-") ? path : join(state, `discard-${name}`);
      if (discard !== path) {
        if (!noReferences(path)) continue;
        renameSync(path, discard);
      }
      windowsDirectory.checkWindowsContents(discard);
      rmSync(discard, { recursive: true });
      reclaimed.push(name.replace(/^discard-/, ""));
    } catch (error) {
      // Keep uncertain or temporarily locked copies for a later startup.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Runtime generation cleanup: ${String(error)}`);
    }
  }
  return reclaimed;
}

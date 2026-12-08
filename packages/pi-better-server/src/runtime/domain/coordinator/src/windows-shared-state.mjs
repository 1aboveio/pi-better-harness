// Generated canonical coordinator. Do not edit directly.
import { ensureWindowsDirectory } from "../../../windows-directory.ts";
export function checkWindowsSharedDirectory(path) { ensureWindowsDirectory(path, false); }
export { checkWindowsFile as checkWindowsSharedFile } from "../../../windows-directory.ts";

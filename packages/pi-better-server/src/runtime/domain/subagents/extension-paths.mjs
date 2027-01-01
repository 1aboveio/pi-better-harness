// Generated fixed launch domain from packages/pi-better-subagents/extension-paths.mjs. Do not edit directly.
import path from 'node:path';
/** Windows also calls drive-relative roots and UNC shares absolute. Neither is a local pin. */
export function isLocalExtensionPath(value, paths = path) {
    if (paths.sep !== '\\')
        return paths.isAbsolute(value);
    return /^[a-z]:[\\/]/i.test(value) && !value.slice(2).includes(':');
}
export function insideExtensionRoot(root, file, paths = path) {
    const rest = paths.relative(root, file);
    return rest !== '..' && !rest.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rest);
}
export function extensionDependencyPath(spec, declaringRoot, paths = path) {
    if (paths.sep === '\\' && (paths.isAbsolute(spec) || spec.includes(':')) && !isLocalExtensionPath(spec, paths)) {
        throw new Error(`Expected a local extension path with a drive letter: ${spec}`);
    }
    return declaringRoot && !paths.isAbsolute(spec) ? paths.join(declaringRoot, spec) : spec;
}

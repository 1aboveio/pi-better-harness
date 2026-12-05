// Resolve the CLI's missing Pi peer from the installed host, using ESM export conditions.
let host;
export function initialize(url) { host = url; }
export function resolve(specifier, context, nextResolve) {
  return nextResolve(specifier, specifier === "@earendil-works/pi-coding-agent" ? { ...context, parentURL: host } : context);
}

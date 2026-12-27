// Per-instance ceilings. The result service owns aggregate admission and lifetimes.
export const limits = {
  sourceBytes: 64 * 1024,
  codeBytes: 128 * 1024,
  dataBytes: 128 * 1024,
  compileMs: 3000,
  heapBytes: 16 * 1024 * 1024,
  stackBytes: 512 * 1024,
  bootMs: 1000,
  executionMs: 75,
  startupWatchdogMs: 4000,
  watchdogMs: 750,
  nodes: 512,
  svgNodes: 256,
  depth: 40,
  frameBytes: 160 * 1024,
  projectionBytes: 256 * 1024,
  eventBytes: 12 * 1024,
  text: 4096,
  coords: 100_000,
  queue: 32,
} as const;

let encoder: TextEncoder | undefined;
export function fits(text: unknown, bytes: number): text is string {
  return typeof text === "string" && text.length <= bytes && (encoder ??= new TextEncoder()).encode(text).byteLength <= bytes;
}

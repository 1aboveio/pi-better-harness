import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function localSessionDirectory(agentDir) {
  const dir = join(agentDir, "web-local-sessions");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export const viewerFile = /^viewer-(\d+)-[a-f0-9-]{36}\.json$/;

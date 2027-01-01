import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function snapshotCounters(directory) {
  return Object.fromEntries(readdirSync(directory).filter(name => name.endsWith(".json"))
    .map(name => [name, JSON.parse(readFileSync(join(directory, name), "utf8"))]));
}

const fields = ["reads", "bulkReads", "directoryScans", "processStarts"];

function counterDelta(before, after) {
  return Object.fromEntries(fields.map(key => [key,
    Object.entries(after).reduce((sum, [id, value]) => sum + value[key] - (before[id]?.[key] ?? 0), 0)]));
}

function completionReads(before, after, host, peers) {
  const peerPids = new Set(peers.map(peer => peer.pid));
  const reads = { owner: {}, peer: {}, other: {} };
  for (const [id, record] of Object.entries(after)) {
    const pid = Number(id.split("-")[0]);
    const counts = reads[pid === host.pid ? "owner" : peerPids.has(pid) ? "peer" : "other"];
    for (const [source, total] of Object.entries(record.readSources)) {
      const increment = total - (before[id]?.readSources[source] ?? 0);
      if (increment) counts[source] = (counts[source] ?? 0) + increment;
    }
  }
  return reads;
}

export function peerPhases({ afterSetup, activeStart, afterWake, afterInspection, host, peers, idleMs }) {
  // Each writer publishes totals and phase buckets together. Reading the files
  // again for a bucket would move that writer's inspection boundary.
  const bucket = name => Object.fromEntries(Object.entries(afterWake).map(([id, row]) => [id, row[name]]));
  const attributed = (before, after) => ({ ...counterDelta(before, after), readsByRoleAndSource: completionReads(before, after, host, peers) });
  const phases = {
    setup: counterDelta({}, afterSetup),
    admission: counterDelta(afterSetup, activeStart),
    periodic: { wallMs: idleMs, ...attributed(activeStart, bucket("beforeRelease")) },
    completion: attributed({}, bucket("completion")),
    concurrentMaintenance: attributed({}, bucket("maintenance")),
    inspection: counterDelta(afterWake, afterInspection),
  };
  const total = counterDelta({}, afterInspection);
  for (const field of fields) {
    const counts = Object.values(phases).map(phase => phase[field]);
    assert.ok(counts.every(value => Number.isSafeInteger(value) && value >= 0), `invalid ${field} phase count`);
    assert.equal(counts.reduce((sum, value) => sum + value, 0), total[field], `inconsistent ${field} phase totals`);
  }
  return phases;
}

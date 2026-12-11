import { createHash, randomUUID } from "node:crypto";
import { assertSource, fields } from "./experiment-spec.mjs";
import { discoveryMatcher, historyExcerpt, isConversation, windowRevision } from "./discovery-matching.mjs";
import { createInstructionReplay } from "./instruction-replay.mjs";

const maximum = { logs:128, bytes:16 * 1024 * 1024, wallTimeMs:10_000 };
const defaults = { logs:64, bytes:8 * 1024 * 1024, wallTimeMs:4000 };
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const id = value => typeof value === "string" && /^[a-z\d_-]{1,128}$/i.test(value);
const issuePattern = /(?:\b[\w.-]+\/[\w.-]+#\d+|\b[A-Z][A-Z0-9]*-\d+|#\d+\b)/gi;
const issues = value => new Set((value.match(issuePattern) ?? []).map(issue => issue.toLowerCase()));
const digest = value => createHash("sha256").update(value).digest("hex");

function text(value, limit, label) {
  if (typeof value !== "string" || value.length > limit) throw Error(`Invalid ${label}.`);
  return value.trim();
}

function filtersOf(value) {
  fields(value, ["sessionId", "workspace", "issue", "since", "until", "role", "model"], "discovery filters");
  const filters = Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, text(entry, 4096, key)]).filter(([, entry]) => entry));
  if (filters.sessionId && !uuid.test(filters.sessionId)) throw Error("Expected a native session UUID.");
  for (const key of ["since", "until"]) {
    if (!filters[key]) continue;
    const time = Date.parse(filters[key]);
    if (!Number.isFinite(time)) throw Error("Expected valid discovery dates.");
    filters[key] = new Date(time).toISOString();
  }
  if (filters.since && filters.until && filters.since >= filters.until) throw Error("Start date must precede end date.");
  if (filters.issue && !issues(filters.issue).size) throw Error("Expected an issue reference such as #1233 or PROJECT-123.");
  return filters;
}

function definitionOf(value) {
  fields(value, ["behavior", "requiredEvidence", "counterexamples"], "behavior definition");
  const behavior = text(value.behavior, 2000, "behavior description");
  if (!behavior) throw Error("Describe the behavior to discover.");
  return { behavior, requiredEvidence:text(value.requiredEvidence ?? "", 2000, "required evidence"),
    counterexamples:text(value.counterexamples ?? "", 2000, "counterexamples") };
}

function budgetOf(value = {}) {
  fields(value, Object.keys(maximum), "discovery budget");
  const budget = { ...defaults, ...value };
  for (const [key, amount] of Object.entries(budget)) {
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > maximum[key]) throw Error(`Invalid discovery budget for ${key}.`);
  }
  return budget;
}

function branchWindows(rows, manager) {
  const parents = new Set(rows.map(row => row?.parentId));
  const leaves = rows.filter(row => row?.id && !parents.has(row.id));
  const branches = [];
  let remaining = 20_000, limited = leaves.length > 16;
  for (const leaf of leaves.slice(-16).reverse()) {
    const branch = [], seen = new Set();
    let current = leaf.id;
    while (current !== null && remaining > 0) {
      const row = manager.getEntry(current);
      if (!row || seen.has(current)) break;
      branch.push(row);
      seen.add(current);
      current = row.parentId;
      remaining--;
    }
    if (current === null) branches.push(branch.reverse());
    else limited = true;
    if (!remaining) break;
  }
  return { branches, limited:limited || branches.length < leaves.length };
}

function scopedInstruction(entry, filter) {
  const task = historyExcerpt(entry).text;
  const references = issues(task);
  return { task, references, included:!filter || [...issues(filter)].some(issue => references.has(issue)) };
}

function branchRole(rows) {
  // Older Pi sessions may carry no role provenance. A title is not a role.
  return rows.findLast(row => row?.type === "custom" && row.customType === "agent-catalog-provenance")?.data?.roleId;
}

function modelAt(branch, position) {
  const row = branch.slice(0, position + 1).findLast(row => row.type === "model_change" ||
    row.message?.role === "assistant" && row.message.provider && row.message.model);
  if (row?.type === "model_change") return `${row.provider}/${row.modelId}`;
  if (row) return `${row.message.provider}/${row.message.model}`;
}

function originalLink(reference) {
  const { sessionId, branchId } = reference.source;
  return `/sessions/${encodeURIComponent(sessionId)}?${new URLSearchParams({history:"1", branchId, entryId:reference.window.start})}`;
}

/** The host binds sources and scope to its existing history authority before exposing these operations. */
export function createCaseDiscovery(sources, scope) {
  const jobs = new Map();
  let active, closed = false;

  async function openEntry(source, workspace, signal) {
    const lookup = await sources.discoveryIndex(source.sessionId, signal);
    const path = lookup.paths.get(source.sessionId);
    if (!path || lookup.limited || lookup.unreadable) throw Error("Scoped native session is unavailable.");
    const log = await sources.readDiscoveryLog(path, source.sessionId, workspace, maximum.bytes, signal);
    return sources.resolveDiscovery({ ...source, workspace }, log.manager);
  }

  async function inspect({ reference, filters:rawFilters, replayEntryId }) {
    const filters = filtersOf(rawFilters);
    fields(reference, ["version", "source", "workspace", "window", "revision"], "discovery case reference");
    const { source, workspace, window, revision } = reference;
    assertSource(source, scope);
    fields(window, ["instruction", "start", "end", "later"], "discovery evidence window");
    if (reference.version !== 1 || !source || source.scope !== scope || !uuid.test(source.sessionId) ||
        ![source.branchId, source.entryId, ...Object.values(window)].every(id) || typeof revision !== "string" ||
        filters.sessionId && filters.sessionId !== source.sessionId || filters.workspace && filters.workspace !== workspace) {
      throw Error("Case is outside the selected discovery scope or is unavailable.");
    }
    const signal = AbortSignal.timeout(maximum.wallTimeMs);
    const opened = await openEntry(source, workspace, signal);
    const { branch } = opened;
    const index = entry => branch.findIndex(row => row.id === entry);
    const [instruction, start, end, later, replay] = [window.instruction, window.start, window.end, window.later, source.entryId].map(index);
    if (!(instruction >= 0 && instruction <= replay && replay < start && start <= end && end <= later) ||
        branch[instruction].message?.role !== "user" || !isConversation(branch[start]) ||
        revision !== windowRevision(branch, instruction, later)) throw Error("Native case evidence changed. Discover the case again.");
    const at = Date.parse(branch[start].timestamp);
    const model = modelAt(branch, start);
    if (!scopedInstruction(branch[instruction], filters.issue).included || filters.role && branchRole(branch) !== filters.role ||
        filters.model && model !== filters.model ||
        filters.since && !(at >= Date.parse(filters.since)) || filters.until && !(at < Date.parse(filters.until))) {
      throw Error("Case is outside the selected discovery filters.");
    }
    const point = replayEntryId === undefined ? replay : index(replayEntryId);
    if (point < instruction || point >= start || !isConversation(branch[point])) throw Error("Replay point must precede the observed behavior on this task branch.");
    const resolved = point === replay ? opened : await sources.resolveDiscovery({ ...source, workspace,
      entryId:branch[point].id, cutoff:new Date(branch[point].timestamp).toISOString() }, opened.manager);
    const conversation = branch.slice(instruction, later + 1).filter(isConversation);
    const rows = [...new Set([...conversation.slice(0, 12), branch[point], branch[start], branch[end], branch[later], ...conversation.slice(-12)])]
      .sort((a, b) => index(a.id) - index(b.id)).filter(isConversation).map(row => {
        const position = index(row.id);
        const phase = position <= point ? "replay" : position < start ? "before-observation" : position <= end ? "observed" : "scorer-only";
        return { ...historyExcerpt(row), phase, ...(position === point && { replayPoint:true }) };
      });
    const gaps = [];
    if (!rows.some(row => row.role === "toolResult" && row.phase === "observed")) gaps.push("No tool result retained in the observed window.");
    if (later === end) gaps.push("No later correction or outcome retained in this window.");
    if (rows.some(row => row.truncated) || rows.length < conversation.length) gaps.push("Some evidence exceeds the excerpt limits.");
    const replayAdapter = createInstructionReplay({ openSource:() => resolved });
    const request = await replayAdapter.reconstruction.resolve({ source:resolved.source, target:"instruction", level:"request" }, signal);
    const requestAvailable = request.fidelity !== "incomplete";
    if (!requestAvailable) gaps.push(...request.gaps.map(gap => `Instruction Replay: ${gap}`));
    const points = branch.slice(instruction, start).filter(isConversation).slice(-100).map(({ id, timestamp, message }) => ({id, at:timestamp, role:message.role}));
    return { reference:{ ...reference, source:resolved.source }, workspace, rows, points, gaps,
      eligibility:{request:requestAvailable ? "Instruction inputs reconstructable" : "Instruction inputs incomplete",
        context:requestAvailable ? "Request inputs available; context resources and tools need verification" : "Instruction inputs incomplete",
        session:"Task-start checkpoint and complete trajectory need verification"}, original:originalLink(reference) };
  }

  async function original({ source, workspace }) {
    if (!source || source.scope !== scope || !uuid.test(source.sessionId) || !id(source.branchId) || !id(source.entryId)) {
      throw Error("Scoped native session is unavailable.");
    }
    const signal = AbortSignal.timeout(maximum.wallTimeMs);
    const { sessionId, branchId, entryId } = source;
    const opened = await openEntry({ scope, sessionId, branchId, entryId }, workspace, signal);
    const messages = opened.branch.filter(isConversation);
    const position = messages.findIndex(row => row.id === source.entryId);
    if (position < 0) throw Error("Native conversation entry is unavailable.");
    const entries = messages.slice(Math.max(0, position - 16), position + 17).map(historyExcerpt);
    return { source:opened.source, workspace:opened.workspace, entries, truncated:entries.length < messages.length };
  }

  async function scan(job, seed) {
    const { coverage, filters, budget, definition, mode, signal } = job;
    const began = performance.now();
    const match = discoveryMatcher(definition, mode, filters, seed);
    const candidates = [], revisions = new Map();
    try {
      const lookup = await sources.discoveryIndex(filters.sessionId, signal);
      coverage.discovered = lookup.paths.size;
      coverage.unreadableDirectories = lookup.unreadable;
      coverage.enumerationLimited = lookup.limited;
      const paths = [...lookup.paths].sort((a, b) => (b[1] ?? "").localeCompare(a[1] ?? ""));
      for (const [sessionId, path] of paths) {
        signal.throwIfAborted();
        if (coverage.examined >= budget.logs || coverage.bytesScanned >= budget.bytes) { job.status = "budget-exhausted"; break; }
        coverage.examined++;
        const log = path ? await sources.readDiscoveryLog(path, sessionId, filters.workspace, budget.bytes - coverage.bytesScanned,
          signal, count => { coverage.bytesScanned += count; }) : {status:"unreadable"};
        if (log.status === "excluded") { coverage.excluded++; continue; }
        if (log.eligible) coverage.eligible++;
        if (log.status !== "read") { coverage[log.status]++; continue; }
        coverage.searched++;
        const workspace = log.manager.getCwd();
        const { branches, limited } = branchWindows(log.rows, log.manager);
        if (limited) coverage.truncated++;
        if (filters.role && branches.some(branch => !branchRole(branch))) coverage.roleUnknown++;
        const local = [];
        for (const branch of branches) {
          const times = branch.map(row => Date.parse(row.timestamp));
          let latest = -Infinity;
          const prefixTimes = times.map(time => (latest = Number.isFinite(time) ? Math.max(latest, time) : Infinity));
          for (const found of match(branch, branchRole(branch))) {
            const { instruction, replay, start, end, later, proposedLabel, reason, matched, signals, requiredMatches, counterMatches, rank, at } = found;
            const { task, references, included } = scopedInstruction(branch[instruction], filters.issue);
            if (!included || !Number.isFinite(times[replay]) || prefixTimes[replay] > times[replay]) continue;
            const normalize = task.toLowerCase().replace(/\s+/g, " ").trim();
            const taskGroup = digest(`${workspace}\0${[...references].sort()[0] ?? normalize}`);
            if (seed?.taskGroup === taskGroup) continue;
            const branchId = branch.at(-1).id;
            const window = Object.fromEntries(Object.entries({instruction, start, end, later}).map(([key, index]) => [key, branch[index].id]));
            const source = { scope, sessionId, branchId, entryId:branch[replay].id, cutoff:new Date(times[replay]).toISOString() };
            local.push({ rank, at, taskGroup, proposedLabel, reason, matched, signals, requiredMatches, counterMatches,
              observedIds:branch.slice(start, end + 1).map(row => row.id), branch, instruction, later,
              reference:{ version:1, source, workspace, window } });
          }
        }
        local.sort(compare);
        const covered = new Set();
        for (const candidate of local) {
          if (candidate.observedIds.some(entry => covered.has(entry))) continue;
          if (covered.size >= 256) { coverage.resultLimited = true; break; }
          candidate.observedIds.forEach(entry => covered.add(entry));
          const { branch, instruction, later, observedIds, ...row } = candidate;
          const revisionKey = branch[later].id;
          if (!revisions.has(revisionKey)) revisions.set(revisionKey, windowRevision(branch, instruction, later));
          row.reference.revision = revisions.get(revisionKey);
          row.id = digest(`${sessionId}:${row.reference.window.start}`);
          candidates.push(row);
        }
        revisions.clear();
        if (local.length) job.files.set(sessionId, { path, stat:log.stat });
      }
    } catch {
      job.status = job.controller.signal.aborted ? "cancelled" : signal.aborted ? "budget-exhausted" : "error";
    } finally {
      const families = new Map();
      for (const row of candidates.sort(compare)) {
        const key = `${row.taskGroup}:${row.proposedLabel}`;
        const session = row.reference.source.sessionId;
        if (families.has(key) && families.get(key) !== session) { coverage.deduplicated++; continue; }
        families.set(key, session);
        if (job.rows.length === 160) { coverage.resultLimited = true; break; }
        job.rows.push(row);
      }
      if (job.status === "running") job.status = "complete";
      coverage.elapsedMs = Math.round(performance.now() - began);
      job.expires = Date.now() + 10 * 60_000;
      active = undefined;
    }
  }

  function compare(a, b) { return b.rank - a.rank || b.at - a.at || a.reference.window.start.localeCompare(b.reference.window.start); }
  const progress = job => ({ id:job.id, status:job.status, mode:job.mode, budget:job.budget, coverage:{ ...job.coverage },
    partial:job.status !== "complete" || !!(job.coverage.unreadable || job.coverage.unreadableDirectories || job.coverage.truncated ||
      job.coverage.roleUnknown || job.coverage.enumerationLimited || job.coverage.resultLimited), method:"local-heuristic" });

  function jobFor(jobId) {
    const job = jobs.get(jobId);
    if (!job || job.expires < Date.now()) throw Error("Discovery attempt expired. Start a new search.");
    return job;
  }

  return {
    inspect, original,
    async start({ definition:rawDefinition, filters:rawFilters, budget:rawBudget, mode = "discover", seed }) {
      if (!['discover', 'similar', 'controls'].includes(mode)) throw Error("Unknown discovery mode.");
      const definition = definitionOf(rawDefinition), filters = filtersOf(rawFilters), budget = budgetOf(rawBudget);
      if (seed) {
        const { reference, filters:seedFilters } = seed;
        const snapshot = await inspect({ reference, filters:seedFilters });
        const task = scopedInstruction({ message:{ content:snapshot.rows[0].text } });
        const taskGroup = digest(`${snapshot.workspace}\0${[...task.references].sort()[0] ?? task.task.toLowerCase().replace(/\s+/g, " ").trim()}`);
        // Seed terms come from the confirmed evidence, within the same scoped projection used for inspection.
        definition.requiredEvidence ||= snapshot.rows.filter(row => row.phase === "observed" && row.role === "toolResult")
          .map(row => row.text).join(" ").slice(0, 800);
        seed = { taskGroup, tool:snapshot.rows.find(row => row.phase === "observed" && row.role === "toolResult")?.tool };
      }
      if (active || closed) throw Error("A discovery attempt is active or this Console has closed.");
      for (const [key, job] of jobs) if (job.expires < Date.now()) jobs.delete(key);
      if (jobs.size >= 8) jobs.delete(jobs.keys().next().value);
      const controller = new AbortController();
      const job = { id:randomUUID(), mode, filters, definition, budget, controller, status:"running", rows:[], files:new Map(),
        signal:AbortSignal.any([controller.signal, AbortSignal.timeout(budget.wallTimeMs)]), expires:Infinity,
        coverage:{ discovered:0, examined:0, eligible:0, excluded:0, searched:0, unreadable:0, truncated:0,
          unreadableDirectories:0, roleUnknown:0, enumerationLimited:false, resultLimited:false, deduplicated:0, bytesScanned:0, elapsedMs:0,
          modelCalls:0, modelTokens:0 } };
      active = job;
      jobs.set(job.id, job);
      void scan(job, seed);
      return progress(job);
    },
    status(jobId) { return progress(jobFor(jobId)); },
    cancel(jobId) {
      const job = jobFor(jobId);
      if (job.status === "running") job.controller.abort();
      return progress(job);
    },
    async page(jobId, { cursor = 0, size = 12 } = {}) {
      const job = jobFor(jobId);
      if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(size) || size < 1 || size > 30) throw Error("Invalid discovery page.");
      const candidates = [], checked = new Map();
      let unavailable = 0;
      const end = cursor + size;
      for (const row of job.rows.slice(cursor, end)) {
        const sessionId = row.reference.source.sessionId;
        const { path, stat } = job.files.get(sessionId);
        if (!checked.has(sessionId)) checked.set(sessionId, await sources.unchanged(path, stat));
        if (!checked.get(sessionId)) { unavailable++; continue; }
        const { rank, ...candidate } = row;
        candidates.push(candidate);
      }
      return { ...progress(job), candidates, unavailable, nextCursor:end < job.rows.length ? end : null };
    },
    close() { closed = true; active?.controller.abort(); jobs.clear(); },
  };
}

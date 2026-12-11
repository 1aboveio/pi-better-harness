import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { createCaseDiscovery, nativeTaskGroup } from "./case-discovery.mjs";
import { consoleExperimentSources } from "./console-experiment-sources.mjs";
import { fields, validateDataset, validateRubric } from "./experiment-spec.mjs";
import { experimentDigest, experimentStore, snapshotExperimentData } from "./experiment-store.mjs";

export const maxDatasetCases = 40;
const splits = ["train", "validation", "holdout"];
const labels = ["positive", "control", "unknown"];
const interventions = ["required", "optional", "unnecessary", "unknown"];

export function inheritedSupervisorExpectations(saved) {
  const expectations = (saved?.supervisorRubric ?? saved?.rubric)?.expectations ?? [];
  return expectations.map(expectation => interventions.includes(expectation.criteria?.intervention) ? expectation
    : { ...expectation, criteria:{label:"unknown", intervention:"unknown"} });
}

function text(value, limit, name, required = false) {
  if (typeof value !== "string" || value.length > limit || required && !value.trim()) throw Error(`Enter a valid ${name}.`);
  return value.trim();
}

function draftCase(item, workspace) {
  fields(item, ["reference", "filters", "label", "intervention", "taskGroup", "split", "expected", "contains", "excludes"], "draft case");
  if (!item.reference?.source || typeof item.reference.workspace !== "string" ||
      workspace && item.reference.workspace !== workspace) throw Error("Case is outside the review workspace.");
  if (!labels.includes(item.label) || !interventions.includes(item.intervention) || !splits.includes(item.split)) {
    throw Error("Review each behavior label, Supervisor intervention and split.");
  }
  const taskGroup = text(item.taskGroup ?? "", 160, "task group");
  const expected = text(item.expected ?? "", 2000, "expected behavior");
  const contains = text(item.contains ?? "", 512, "required decision text");
  const excludes = text(item.excludes ?? "", 512, "forbidden decision text");
  return { ...item, taskGroup, expected, contains, excludes };
}

export async function createReviewedDatasets(agentDirectory) {
  const agentDir = await realpath(agentDirectory).catch(error => { if (error.code !== "ENOENT") throw error; return resolve(agentDirectory); });
  const scope = experimentDigest(agentDir);
  const directory = join(agentDir, "harness-experiments");
  const store = experimentStore(directory, scope);
  const discovery = createCaseDiscovery(consoleExperimentSources(agentDir, scope), scope);
  const drafts = new Map();

  async function load(version) {
    const unavailable = (label, id) => () => { throw Error(`${label} version ${id} is unavailable.`); };
    const collection = await store.readVersion("collections", version).catch(unavailable("Dataset collection", version));
    const [dataset, rubric, supervisorRubric] = await Promise.all([
      store.readVersion("datasets", collection.dataset).catch(unavailable("Dataset", collection.dataset)),
      store.readVersion("rubrics", collection.rubric).catch(unavailable("Rubric", collection.rubric)),
      collection.supervisorRubric && store.readVersion("rubrics", collection.supervisorRubric)
        .catch(unavailable("Supervisor rubric", collection.supervisorRubric)),
    ]);
    return { version, collection, dataset, rubric, ...(supervisorRubric && {supervisorRubric}) };
  }

  async function list() {
    const versions = await store.listVersions("collections");
    const collections = await Promise.all(versions.map(async version => ({version, ...await store.readVersion("collections", version)})));
    const superseded = new Set(collections.map(item => item.previous));
    return collections.map(item => ({ ...item, current:!superseded.has(item.version) }));
  }

  async function writeCollection(previous, write) {
    await mkdir(directory, {recursive:true, mode:0o700});
    const release = await lockfile.lock(directory, { retries:{retries:20, minTimeout:50, maxTimeout:250}, stale:30_000 });
    try {
      if (previous && !(await list()).some(item => item.version === previous && item.current)) {
        throw Error("The destination dataset changed. Select its current version and review again.");
      }
      return await write();
    } finally { await release(); }
  }

  async function checkSources(items, saved, sources, {workspace, manual} = {}) {
    const prior = saved?.dataset.cases ?? [];
    const annotations = new Map(saved?.collection.annotations.map(item => [item.id, item]));
    if (workspace && prior.some(item => annotations.get(item.id)?.workspace !== workspace)) {
      throw Error("Destination contains cases outside the review workspace.");
    }
    const retained = prior.flatMap(item => {
      const annotation = annotations.get(item.id);
      return annotation?.reviewed ? [{...annotation.reviewed, id:item.id}] : [];
    });
    const references = [...items, ...retained];
    const results = references.length ? await discovery.verifyReview(references) : [];
    const rows = [];
    const errors = [];
    const occupied = new Map();
    const groups = new Map();
    function track(source, taskGroup, relatedGroup, split, observedIds = []) {
      const keys = [`session:${source.sessionId}`, `group:${taskGroup}`, `group:${relatedGroup ?? taskGroup}`];
      if (keys.some(key => groups.has(key) && groups.get(key) !== split)) return "Related tasks and retries must remain in one split.";
      const entries = occupied.get(source.sessionId) ?? new Set();
      if (observedIds.some(id => entries.has(id))) return "This observed window overlaps another case in the dataset.";
      keys.forEach(key => groups.set(key, split));
      observedIds.forEach(id => entries.add(id));
      occupied.set(source.sessionId, entries);
    }
    const priorReviews = new Map(retained.map((item, index) => [item.id, results[items.length + index]]));
    for (const item of prior) {
      const checked = priorReviews.get(item.id);
      const opened = checked ? undefined : await sources.resolve(item.source).catch(() => undefined);
      if (checked ? !checked.available : !opened) {
        errors.push(`Existing case ${item.id} has an unavailable source.`);
        continue;
      }
      const relatedGroup = checked ? checked.taskGroup : nativeTaskGroup(opened);
      const conflict = track(item.source, item.taskGroup, relatedGroup, item.split, checked?.observedIds);
      if (conflict) errors.push(conflict);
    }
    if (manual) {
      const {opened, taskGroup, split} = manual;
      const conflict = track(opened.source, taskGroup, nativeTaskGroup(opened), split);
      if (conflict) errors.push(conflict);
    }
    for (const [index, item] of items.entries()) {
      const checked = results[index];
      const taskGroup = item.taskGroup || checked.taskGroup;
      const reason = checked.available
        ? track(checked.reference.source, taskGroup, checked.taskGroup, item.split, checked.observedIds) : checked.reason;
      rows.push({ ...item, ...(taskGroup && {taskGroup}), available:checked.available,
        ...(checked.available && {reference:checked.reference, original:checked.original, coverage:checked.coverage}),
        ...(reason && {reason}) });
    }
    return {rows, errors};
  }

  async function review(args, sources, {workspace, owner = "console"} = {}) {
    const items = snapshotExperimentData(args.cases);
    if (!Array.isArray(items) || !items.length || items.length > maxDatasetCases) throw Error(`Review 1 to ${maxDatasetCases} cases.`);
    const reviewer = text(args.reviewer, 160, "reviewer", true);
    const previous = args.previous || undefined;
    const saved = previous ? await load(previous) : undefined;
    const name = saved?.collection.name ?? text(args.name, 160, "dataset name", true);
    const cases = items.map(item => draftCase(item, workspace));
    if ((saved?.dataset.cases.length ?? 0) + cases.length > maxDatasetCases) throw Error("Dataset case limit reached.");
    const {rows, errors} = await checkSources(cases, saved, sources, {workspace});
    if (previous && !(await list()).some(item => item.version === previous && item.current)) {
      errors.push("The destination dataset changed. Select its current version and review again.");
    }
    const preview = { name, reviewer, ...(previous && {previous}), rows, errors,
      hasControl:rows.some(row => row.label === "control") || saved?.rubric.expectations.some(item =>
        ["negative", "control"].includes(item.criteria.label)) || false };
    if (errors.length || rows.some(row => row.reason)) return preview;
    for (const [id, item] of drafts) if (item.expires < Date.now()) drafts.delete(id);
    if (drafts.size >= 32) drafts.delete(drafts.keys().next().value);
    const id = randomUUID();
    drafts.set(id, { preview, workspace, owner, expires:Date.now() + 10 * 60_000 });
    return { ...preview, id };
  }

  function getDraft(id, {owner = "console"} = {}) {
    const draft = drafts.get(id);
    if (!draft || draft.owner !== owner || draft.expires < Date.now()) throw Error("Review the dataset draft again before saving.");
    return draft;
  }

  async function save(args, sources, authority) {
    if (args.confirmed !== true) throw Error("Explicit dataset confirmation is required.");
    const draft = getDraft(args.id, authority);
    if (draft.saving) return draft.saving;
    const {name, reviewer, previous, rows} = draft.preview;
    draft.saving = writeCollection(previous, async () => {
      const saved = previous ? await load(previous) : undefined;
      const fresh = await checkSources(rows, saved, sources, {workspace:draft.workspace});
      const failures = [...fresh.errors, ...fresh.rows.map(row => row.reason).filter(Boolean)];
      if (failures.length) throw Error(`Draft sources changed. ${failures[0]}`);
      const dataset = {name, cases:[...(saved?.dataset.cases ?? [])]};
      const review = {reviewer, revision:args.id};
      const instruction = {name, review, expectations:[...(saved?.rubric.expectations ?? [])]};
      const supervisor = {name, review, expectations:inheritedSupervisorExpectations(saved)};
      const annotations = [...(saved?.collection.annotations ?? [])];
      for (const row of fresh.rows) {
        const id = randomUUID();
        const { reference, filters, taskGroup, split, label, intervention, expected, contains, excludes } = row;
        const { source, workspace } = reference;
        dataset.cases.push({id, source, taskGroup, split});
        annotations.push({id, workspace, reviewer, reviewed:{reference, filters, label, intervention, coverage:row.coverage}});
        const evidence = [{kind:"native-entry", id:source.entryId, source}];
        const expectation = {caseId:id, source:"Operator review", evidence};
        instruction.expectations.push({...expectation, criteria:{label, expected,
          ...(label !== "unknown" && contains && {contains}), ...(label !== "unknown" && excludes && {excludes})}});
        const disposition = label === "unknown" ? "unknown" : {required:"positive", unnecessary:"negative"}[intervention] ?? "unknown";
        supervisor.expectations.push({...expectation, criteria:{label:disposition, intervention}});
      }
      validateDataset(dataset, scope);
      validateRubric(instruction, scope);
      validateRubric(supervisor, scope);
      const value = { name, annotations, ...(previous && {previous}),
        dataset:await store.saveVersion("datasets", dataset), rubric:await store.saveVersion("rubrics", instruction),
        supervisorRubric:await store.saveVersion("rubrics", supervisor) };
      return {version:await store.saveVersion("collections", value), ...value};
    });
    try { return await draft.saving; }
    catch (error) { draft.saving = undefined; throw error; }
  }

  async function availability(saved, sources) {
    const reviewed = saved.collection.annotations.filter(item => item.reviewed);
    const verified = reviewed.length ? await discovery.verifyReview(reviewed.map(item => item.reviewed)) : [];
    const checks = new Map(reviewed.map((item, index) => [item.id, verified[index].available]));
    return Promise.all(saved.dataset.cases.map(async item => ({id:item.id,
      available:checks.get(item.id) ?? await sources.resolve(item.source).then(() => true, () => false)})));
  }

  async function verifyManualAppend(saved, sources, manual) {
    const {errors} = await checkSources([], saved, sources, {manual});
    if (errors.length) throw Error(errors[0]);
  }

  return {agentDir, scope, directory, store, discovery, load, list, writeCollection, review, save, availability, verifyManualAppend,
    pending:(id, authority) => getDraft(id, authority).preview};
}

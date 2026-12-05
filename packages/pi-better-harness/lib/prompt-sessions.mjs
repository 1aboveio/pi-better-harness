import { createHash } from "node:crypto";
import { beginSuite, orderedModules, readRevision, recordEvaluation } from "./prompt-revisions.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function sessionPlan(session, task, capture) {
  if (!session || !task?.complete || !capture?.payload || !capture.model || !task.source) return null;
  const { snapshot, inputs } = task;
  const plan = { session, capture:capture.id, source:task.source, expected:snapshot.spec.checks,
    start:{head:snapshot.head,tree:digest(snapshot.entries)}, inputs, firstRequest:capture.payload,
    model:capture.model.id,provider:capture.model.provider,independentTurns:snapshot.spec.independentTurns ?? [],
    priorReplies:task.replyDigests, problem:task.problem };
  return {...plan,id:digest(plan)};
}

export function changedPromptText(baseline,candidate) {
  const slots = revision => new Map(orderedModules(revision).map((row,index) =>
    [row.id,{index,enabled:row.enabled !== false,text:row.override ?? row.text}]));
  const before = slots(baseline), after = slots(candidate);
  return [...new Set([...before.keys(),...after.keys()])].flatMap(id=>{
    const left = before.get(id), right = after.get(id);
    return left?.index === right?.index && left?.enabled === right?.enabled && left?.text === right?.text
      ? [] : [id+" "+(right?.text ?? left.text)];
  }).join("\n");
}

export function recommendSessions(plans, baseline, candidate) {
  const terms = new Set(changedPromptText(baseline,candidate).toLowerCase().match(/[a-z]{5,}/g) ?? []);
  const ranked = plans.map(item => {
    const subject = JSON.stringify([item.plan.inputs,item.plan.expected]).toLowerCase();
    const matches = [...terms].filter(term=>subject.includes(term));
    return {...item,matches,coverage:digest(item.plan.expected)};
  }).sort((a,b)=>Number(!!a.plan.problem)-Number(!!b.plan.problem) || b.matches.length-a.matches.length || a.plan.id.localeCompare(b.plan.id));
  const seen = new Set();
  return ranked.map(({plan,owner,matches,coverage})=>{
    const recommended = !plan.problem && !seen.has(coverage) && seen.size < 5;
    if (recommended) seen.add(coverage);
    return {id:plan.id,owner,session:plan.session,expected:plan.expected,source:plan.source,start:plan.start,recommended,
      reason:plan.problem || (matches.length ? "Matches the changed instructions: "+matches.slice(0,4).join(", ") :
        "Covers the file checks in "+plan.source)};
  });
}

export function sessionSelection(dir, args, plans) {
  return recommendSessions(plans,readRevision(dir,args.base),readRevision(dir,args.candidate));
}

export async function evaluateSessions(dir, args, owners, send) {
  readRevision(dir,args.base);
  readRevision(dir,args.candidate);
  const items = args.selection;
  if (!Array.isArray(items) || !items.length || new Set(items.map(i=>i.id)).size !== items.length)
    throw Error("Choose one or more distinct complete sessions.");
  const inputs = [];
  for (const {owner,id} of items) {
    const host = owners.find(c=>c.id === owner);
    if (!host) throw Error("A selected Pi owner disconnected. Refresh the selection.");
    const plan = await send({action:"session_plan"},host);
    if (!plan || plan.id !== id) throw Error("The session checkpoint or its expectations changed. Refresh before evaluating.");
    inputs.push({owner,plan});
  }
  const settings = {active:args.base,candidate:args.candidate,suite:"Complete sessions",scope:"complete sessions",
    sampleCount:1,budget:32,inputs};
  const progress = beginSuite(dir,settings);
  const results = [];
  for (const {owner,plan} of inputs) {
    const row = {id:plan.id,session:plan.session,input:plan.inputs,source:plan.source,expected:plan.expected,samples:[]};
    results.push(row);
    try {
      if (plan.problem) { row.status="unsupported"; row.error=plan.problem; }
      else {
        const pair = await send({action:"session_sample",base:args.base,candidate:args.candidate,id:plan.id},owners.find(c=>c.id===owner));
        row.samples.push(pair);
        row.status = [pair.baseline,pair.candidate].every(arm=>["pass","fail"].includes(arm.status)) ? "scored" : "unsupported";
        row.error = [pair.baseline,pair.candidate].map(a=>a.reason).filter(Boolean).join("\n");
      }
    } catch (error) { row.status="error"; row.error=error.message; }
    progress.checkpoint(results);
  }
  const result = progress.finish({results},"completed");
  return {...result,evidenceId:recordEvaluation(dir,result)};
}

export function scoreSession(result) {
  const trace = result.turns.at(-1)?.trace ?? [];
  const failed = result.status !== "completed";
  return { ...result,execution:result.status,status:failed ? "inconclusive" : result.checks.every(check=>check.passed) ? "pass" : "fail",
    text:trace.findLast(step=>Object.hasOwn(step,"assistant"))?.assistant ?? "",
    reason:failed ? result.reason ?? result.turns.at(-1)?.error ?? trace.findLast(step=>step.reason)?.reason ?? result.status : undefined };
}

export const replyDigest = text => digest(text);

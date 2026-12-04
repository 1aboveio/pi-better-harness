import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { recordedDispatch, recordedTools, replayTurn } from "./prompt-turn.mjs";
import { begin, end } from "./prompt-revisions.mjs";

function messageText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter(part => part.type === "text").map(part => part.text).join("") : "";
}

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Ordinary Pi history keeps messages and model identity, but not the original
// system envelope or tools. Only reconstruct complete, text-only prefixes.
function archivedTurns(branch, ctx, session) {
  const requests = new Map();
  const messages = [{role:"system", content:[begin, "", end].join("\n")}];
  const prefix = createHash("sha256").update(JSON.stringify(messages));
  let user;
  for (const entry of branch) {
    if (["model_change","session_info","thinking_level_change","label","custom"].includes(entry.type)) continue;
    if (entry.type !== "message") break;
    const {role, content, provider, model, api, stopReason} = entry.message;
    if (!["user", "assistant"].includes(role) || (typeof content !== "string" &&
        !(Array.isArray(content) && content.every(part => part.type === "text")))) break;
    if (role === "assistant" && stopReason !== "stop") break;
    if (role === "assistant" && user?.id && api === "openai-completions" &&
        ctx.modelRegistry?.find(provider, model)?.api === api) {
      const length = messages.length;
      const prefixDigest = digest([session, user.id, provider, model, prefix.copy().digest("hex")]);
      requests.set(user.id, {session, provider, model, prefixDigest,
        scope:"Reconstructed text turn · saved Harness prompt only · default model settings · no tools",
        request:() => ({session, provider, model, loaded:"", records:[],
          payload:{model, stream:true, messages:messages.slice(0, length)}})});
    }
    const message = {role, content:messageText(content)};
    messages.push(message);
    prefix.update(JSON.stringify(message));
    user = role === "user" ? entry : undefined;
  }
  return requests;
}

// Only the explicitly shared Pi host owns these provider requests. Stable entry
// IDs bind them to the current branch when browsing or running a comparison.
export class SessionForks {
  #requests = new Map();
  #bytes = 0;

  #retain(id, request) {
    const bytes = Buffer.byteLength(JSON.stringify(request));
    const prior = this.#requests.get(id);
    if (prior) {
      this.#bytes -= prior.bytes;
      this.#requests.delete(id);
    }
    const limit = 16 * 1024 * 1024;
    if (bytes > limit) return;
    while (this.#requests.size >= 64 || this.#bytes + bytes > limit) {
      const [oldest, value] = this.#requests.entries().next().value;
      this.#requests.delete(oldest);
      this.#bytes -= value.bytes;
    }
    this.#requests.set(id, {...request,bytes});
    this.#bytes += bytes;
  }

  observe(ctx, payload, loaded) {
    const manager = ctx.sessionManager;
    if (typeof manager?.getLeafEntry !== "function" || ctx.model?.api !== "openai-completions" ||
        !Array.isArray(payload?.messages) || payload.stream !== true || (payload.n ?? 1) !== 1 || loaded === null) return;
    const leaf = manager.getLeafEntry();
    const last = payload.messages.at(-1);
    if (last?.role === "user") {
      if (leaf?.type !== "message" || leaf.message.role !== "user" ||
          messageText(leaf.message.content) !== messageText(last.content)) return;
      this.#retain(leaf.id, {entry:leaf.id, session:manager.getSessionId(), loaded,
        payload:structuredClone(payload), provider:ctx.model.provider, model:ctx.model.id, records:[]});
    } else if (last?.role === "tool") {
      const branch = manager.getBranch();
      const user = branch.findLast(entry=>entry.type === "message" && entry.message.role === "user");
      const existing = this.#requests.get(user?.id);
      if (existing && isDeepStrictEqual(payload.messages.slice(0,existing.payload.messages.length),existing.payload.messages)) {
        let records;
        try { records = recordedTools(payload.messages,existing.payload.messages.length); }
        catch { records = []; }
        this.#retain(user.id,{...existing,records});
      }
    }
  }

  points(ctx, changes) {
    const branch = ctx.sessionManager?.getBranch?.() ?? [];
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const archive = archivedTurns(branch,ctx,sessionId);
    const keywords = new Set(changes.toLowerCase().match(/[a-z]{5,}/g) ?? []);
    const points = [];
    let turn = 0, point;
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role === "user") {
        const input = messageText(message.content);
        if (point && /\b(instead|incorrect|wrong|failed|actually|didn.t|should have)\b|不对|纠正|失败/.test(input.toLowerCase())) {
          point.score += 10;
          point.reason += " The following user turn corrected the result.";
        }
        turn++;
        point = undefined;
        const request = this.#requests.get(entry.id) ?? archive.get(entry.id);
        if (!request || request.session !== sessionId) continue;
        const words = [...new Set(input.toLowerCase().match(/[a-z]{5,}/g) ?? [])].filter(word => keywords.has(word));
        point = {id:entry.id, session:sessionId, turn, input, model:request.provider + "/" + request.model,
          prefixDigest:request.prefixDigest ?? digest(request.payload), scope:request.scope ?? "Isolated turn with recorded reads",
          request:request.request ?? (() => request), score:words.length,
          reason:words.length ? "Changed prompt and request mention " + words.slice(0,4).join(", ") + "." :
            request.scope ? "The branch preserves this text conversation and the original model identity." : "The exact pre-answer request is available."};
        points.push(point);
      } else if (point && message.role === "assistant" && message.stopReason === "stop") {
        point.reference = typeof message.content === "string" ? message.content :
          message.content.filter(part=>part.type === "text" || part.type === "toolCall");
      } else if (point && message.role === "toolResult" && message.isError) {
        point.score += 5;
        point.reason += " A tool reported a failure in this turn.";
      }
    }
    return points.filter(point => point.reference).sort((a,b)=>b.score-a.score || b.turn-a.turn);
  }

  async run(point, baseline, candidate, swapModule, generate) {
    const frozen = structuredClone(point.request());
    const arm = async revision => {
      const body = swapModule(frozen.payload,{rendered:frozen.loaded},revision);
      const recorded = recordedDispatch(frozen.records);
      const result = await replayTurn(body,{generate:payload=>generate(payload,frozen),budget:32,
        dispatch:(name,args)=>name === "read" ? recorded(name,args) : {reason:"No isolated implementation for " + name}});
      const answer = result.trace.findLast(step=>Object.hasOwn(step,"assistant"));
      return {...result,text:answer?.assistant ?? ""};
    };
    const baselineOutput = await arm(baseline);
    const candidateOutput = await arm(candidate);
    const {messages,...settings} = frozen.payload;
    return {id:randomUUID(),session:point.session,entry:point.id,caseId:point.id,turn:point.turn,scope:point.scope,
      active:baseline.id,candidate:candidate.id,provider:frozen.provider,model:frozen.model,settings,sampleCount:1,
      input:frozen.payload,inputDigest:digest(frozen.payload),prefixDigest:point.prefixDigest,reference:point.reference,baselineOutput,candidateOutput,
      requiresTurnReplay:[baselineOutput,candidateOutput].some(output=>output.status !== "completed")};
  }
}

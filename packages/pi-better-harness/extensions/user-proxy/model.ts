import { CONFIG_DIR_NAME, getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { addAbortListener } from "node:events";
import { readAgentSessionSettings, withAgentSessionSettings } from "pi-better-subagents/agent-session-settings.ts";
import { resolveSuggestionReviewerRole, resolveUserProxyRole } from "pi-better-subagents/catalog-resolver";
import { SUGGESTION_REVIEWER_ROLE_ID, USER_PROXY_ROLE_ID } from "pi-better-subagents/catalog-schema.ts";
import { contentDigest, loadCatalog } from "pi-better-subagents/catalog-store";
import { resolveModel } from "pi-better-subagents/model-resolution.ts";

const MAX_INPUT_BYTES = 32 * 1024;
const MAX_OUTPUT_TOKENS = 1200;
const TIMEOUT_MS = 25_000;

export interface ResolvedProxy {
  revision: string;
  model: string;
  thinking: string;
  decide(prompt: string, signal: AbortSignal): Promise<unknown>;
}

/** Resolves the current role without starting inference. Throws if the role or model is unavailable. */
export function resolveProxy(ctx: ExtensionContext): ResolvedProxy {
  return resolveDecisionRole(ctx, USER_PROXY_ROLE_ID);
}

export function resolveSuggestionReviewer(ctx: ExtensionContext): ResolvedProxy {
  return resolveDecisionRole(ctx, SUGGESTION_REVIEWER_ROLE_ID);
}

function resolveDecisionRole(ctx: ExtensionContext, roleId: typeof USER_PROXY_ROLE_ID | typeof SUGGESTION_REVIEWER_ROLE_ID): ResolvedProxy {
  const snapshot = withAgentSessionSettings(loadCatalog({
    cwd: ctx.cwd,
    userRoot: getAgentDir(),
    projectTrusted: ctx.isProjectTrusted(),
    projectConfigDirName: CONFIG_DIR_NAME,
  }), readAgentSessionSettings(ctx, roleId));
  const effective = roleId === USER_PROXY_ROLE_ID ? resolveUserProxyRole(snapshot) : resolveSuggestionReviewerRole(snapshot);
  if (!effective) throw new Error(`${roleId} catalog role is unavailable.`);

  const registry = ctx.modelRegistry;
  const available = registry.getAvailable();
  const decision = resolveModel({
    effective,
    registry: { getAvailable: () => available },
    foregroundModel: ctx.model && `${ctx.model.provider}/${ctx.model.id}`,
  });
  const model = decision.launch?.model;
  const target = available.find(candidate => `${candidate.provider}/${candidate.id}` === model);
  if (!model || !target) throw new Error(`No model is available for ${roleId}.`);

  const thinking = decision.launch?.thinking ?? "off";
  const revision = contentDigest(JSON.stringify([
    effective.source?.contentDigest, effective.model.value, effective.effort.value, model, thinking,
  ]));
  const systemPrompt = effective.instructions;
  const maxTokens = target.maxTokens > 0 ? Math.min(MAX_OUTPUT_TOKENS, target.maxTokens) : MAX_OUTPUT_TOKENS;
  return {
    revision, model, thinking,
    async decide(prompt, callerSignal) {
      callerSignal.throwIfAborted();
      if (Buffer.byteLength(systemPrompt) + Buffer.byteLength(prompt) > MAX_INPUT_BYTES) {
        throw new Error(`${roleId} input exceeds the decision size limit.`);
      }
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(TIMEOUT_MS)]);
      let listener: ReturnType<typeof addAbortListener> | undefined;
      const aborted = new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      });
      try {
        const result = await Promise.race([aborted, registry.streamSimple(target, {
          systemPrompt,
          messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
          tools: [],
        }, {
          signal, toolChoice: "none", cacheRetention: "none",
          maxTokens,
          reasoning: thinking === "off" ? undefined : thinking,
          timeoutMs: TIMEOUT_MS, maxRetries: 0,
        }).result()]);
        signal.throwIfAborted();
        if (result.stopReason !== "stop" || result.content.some(item => item.type === "toolCall")) {
          throw new Error(`${roleId} model did not return a complete text response (${result.stopReason}).`);
        }
        const text = result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("").trim();
        const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
        return JSON.parse(fenced?.[1] ?? text);
      } finally {
        listener?.[Symbol.dispose]();
      }
    },
  };
}

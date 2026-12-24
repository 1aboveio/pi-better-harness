# Agent model resolution

Resolver for DEV-23 model and effort choices. `model-resolution-core.ts` owns portable resolution; `model-resolution.ts` supplies Pi's effort-support helper. Neither spawns a child or edits the catalog. Lifecycle calls the Pi adapter before `spawnSubagentRun`. Skills on other hosts use the [shared worker catalog](worker-catalog.md).

Normative rules are R3, R4, R8, and the resolver half of R10. Prose parsing and real Pi delegation stay with the acceptance unit.

## What the resolver will not do

- It does not read a task, skill, or workflow string. A quoted model or a comparison in the prompt is not a selection. The coordinator translates an authoritative instruction into `invocation` or `authoritative` first.
- It does not grant tools, sandbox modes, extensions, or presets. Inspection copies the catalog `capabilities` object (`grantedByCatalog: false`).
- It does not call a provider. Availability is one `getAvailable()` snapshot from the foreground registry. `find()` only explains that a known model is outside that set.
- It does not retry, and it does not substitute after a child has started. `automaticRetry` and `substitutionAfterStart` are false. `startupFailure.action` is `surface-error-no-retry-no-substitution`. A later provider initialization failure is a lifecycle error.
- It does not invent tier candidates. Built-in tiers name the approved models and have empty candidate lists. `openai/gpt-6.1-sol`, `openai/gpt-6-luna`, and `openai/gpt-6.3-astra` are not substitutes.

## Precedence

Model and effort are independent. A model-only choice keeps the resolved effort. Falling back to another model, including the foreground model, does not copy that model's effort.

Effort, highest first:

1. Invocation `thinking`.
2. `@effort` on the invocation model.
3. Authoritative `effort`, otherwise `@effort` on the authoritative model.
4. Saved agent effort override, including an explicit null. Null clears the role effort. The field's `explicit` flag is the provenance.
5. Role default.

Model, highest first:

1. Invocation model, with a providerless id accepted only when one available model has that id.
2. Authoritative model. Same providerless rule. Read only when `effective` is present, so catalog-free calls stay on the old chain.
3. Saved agent model, otherwise the role model.
4. If that preferred model is missing or not available: the first eligible configured candidate of the definition's tier, otherwise the foreground model.
5. If the definition has no model preference (absent, or an explicit null override): configured `defaultModel` when it is available, otherwise the foreground model. Tier candidates are not used.

An explicit invocation or authoritative model that is unavailable, ambiguous, or paired with an unsupported effort blocks launch. Lower sources are not fallbacks. A saved model override is a preferred default, so it may fall through the tier and foreground chain. A saved effort override stays explicit on that fallback: an unsupported level blocks launch instead of moving to a nearby level.

## Tier candidates

`configureTierPolicy` replaces a tier's `{ members, candidates }` and leaves the other built-in tiers in place. Candidate order is the array order. A candidate is eligible only when all of these hold:

- It is `provider/model`.
- That exact string is in the tier's `members`.
- It is in the foreground available set.
- Its provider matches the preferred model, or `crossProvider: true`. A string candidate does not opt into another provider.

An unknown tier name, or a missing tier, does not borrow another tier. The reason is recorded and the resolver goes to the foreground model. If the foreground model is also unusable, the decision is blocked. The diagnostic says no child was started and how to recover.

## Effort support

Supported levels are Pi's `getSupportedThinkingLevels` for the resolved registry model (`reasoning` and `thinkingLevelMap`). Registry rows without a boolean `reasoning` field are ignored rather than guessed.

An inherited level that is unsupported becomes the nearest level on `off < minimal < low < medium < high < xhigh < max`. Equal distance keeps the lower level. This is not Pi's `clampThinkingLevel`, which searches upward first. The decision records requested effort, actual effort, source, and the reason. Explicit invocation, authoritative, and saved-override levels are never adjusted.

## Catalog-free calls

Omit `effective`. The chain is the invocation model, then configured `defaultModel`, then the foreground model string. Explicit `thinking` wins over a suffix on that selected string. The strings are not checked against the registry and effort is not adjusted. Invalid suffixes still block, matching `parseModelThinking`. `authoritative` is ignored so this path cannot grow a new input.

## Foreground models across launch hosts

**Accepted design.** [Subagents ADR 0003](adr/0003-native-agent-catalog-live-inheritance.md#foreground-availability-in-embedded-and-managed-launches) assigns availability to the foreground. With unchanged settings, definitions, current model and available models, inspecting a role or named agent and launching it without overrides must select the same model and effort. [#1336](https://github.com/1aboveio/pi-better-harness/issues/1336) tracks implementation. In the reported failure, the launch host looked up the foreground model in its own SDK session with extension discovery disabled. That lookup lost the working LiteLLM model before the child started.

### Capture the invoking session once

1. For a new catalog launch, capture the current `provider/id` (if set) and one `getAvailable()` result from the same foreground context before asynchronous launch preparation. Include workflow-selected roles and agents. For `subagent_spawn_batch`, account for shared selectors and job overrides. All new catalog jobs share that immutable view, even if the user switches models while the batch waits. The next launch reads fresh state.
2. Pass the view in the existing private launch grant for Embedded and Managed. Keep only `provider`, the full `id`, `reasoning`, optional `thinkingLevelMap` and whether `api` is `pi-virtual` for each available model. Exclude credentials, headers, endpoints and extension paths. The host validates the view and supplies it to the existing resolver as a request-local `ModelRegistryView`. Pass the captured current name independently of host lookup. A name alone never establishes availability.
3. Keep the existing grant identity checks and 1 MiB total limit. If the required view is unreadable, missing, malformed, too large or unsupported by the receiving version, report the context or compatibility failure before spawning. Use the existing version checks so an older host cannot silently ignore the view. Never truncate candidates or substitute the host registry. An empty available set is valid and follows normal selection rules.

Direct already has the foreground registry. Catalog-free jobs keep their existing model chain, including in mixed batches. Frozen continuations and runtime-initiated Supervisor investigations keep their own authority. Preserve recorded selections and launch receipts. Discard the available list after admission. Do not cache it across requests or copy it into run history.

### Load dependencies for the selected model

After applying [precedence](#precedence), pass the final qualified model and its virtual flag to the existing child launch path. In isolated mode `resolveExtensions` maps the provider through built-in defaults and `providerExtensions`. User mappings take precedence, including an empty list. For example, a fallback to `litellm/openai.gpt-6.1-terra` uses `npm:pi-provider-litellm`. An explicit `xai/grok-4.5` uses `npm:pi-xai-oauth` when configured for `xai`, even if the only tool is `read`.

`resolveChildLaunch` follows `pi.childDependencies` and `pi.childRequirements` recursively. A virtual model needs a mapped supplier with a matching declaration. Load the selected model's dependencies alongside the existing tool and runtime requirements. Preserve `clean`, inheritance and [sandbox controls](../../../docs/adr/0027-sandbox-tools-and-permissions.md). A missing mapped package blocks startup with its name. The child runs `checkChildPreflight` against its own registrations and available models. Report missing models, providers or required model groups at that stage without retrying or changing models.

### Acceptance for #1336

- In both Embedded and Managed, register an offline model through a real Pi extension absent from the launch host. Make the reviewer's preferred model unavailable with no eligible tier candidate. Compare `agents_catalog inspect` with `subagent_spawn` for `reviewer`, then repeat with the extension model explicit and as a role-free control. Verify the effective backend, recorded model and effort, actual child registration and successful response. Check Direct as a control.
- Select a configured xAI provider while LiteLLM is available. Verify that the isolated child loads the xAI package and skips the unrelated LiteLLM package. Exercise a virtual selection with a required downstream provider, then remove that dependency and verify a specific failure. An unavailable explicit model must start no child.
- Submit `subagent_spawn_batch` with a shared role and a named agent override. Make both jobs depend on foreground fallback. Pause the registered tool at `waitForProfile`, change the current model and available set in that session, then resume. Verify one foreground availability read before the wait. Both jobs must use the original model and the next launch must use the new one.
- In a separate batch without a shared selector, mix a role with a catalog-free job. Verify independent choices and unchanged catalog-free behavior. Overlap two sessions with different available sets and verify each launch uses its own view.
- Check the model snapshot for excluded fields and exercise missing, incompatible and oversized views. Verify actionable errors and zero starts. Under [Harness ADR 0032](../../../docs/adr/0032-runtime-performance-design.md), increasing unrelated sessions from 1 to 16 must add no registry reads, scans, queries, child starts or notifications for this change. Snapshot work depends on the invoking session's model count. No polling or new subscription is needed.

## Spawn contract

In this example `ctx` represents the invoking foreground. For Embedded and Managed launches, supply the request-local registry view and captured foreground name at the same call site.

```ts
const decision = resolveModel({
  effective, // omit for catalog-free
  invocation: { model, thinking },
  authoritative: { model, effort },
  registry: ctx.modelRegistry,
  tiers,
  foregroundModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
  configuredDefaultModel: config.defaultModel,
});

if (decision.status !== "ready") {
  // return decision.diagnostics; do not spawn
}
const { model, thinking } = launchParameters(decision);
```

`launch` is null when `status` is `"blocked"`. `modelSelection.actual` on a blocked effort decision is the model that was considered, not permission to spawn. `launchParameters` throws if called on a blocked decision.

Persist `modelSelection` and `effortSelection` (`requested`, `actual`, `source`, `explicit` / `explicitRequest`, `reason`) with the run. Do not rewrite them after startup failure.

## Inspection

`assessSelection` and `assessCatalog` attach default-launch availability to a snapshot. They do not apply invocation overrides. `schemaLaunchable` false stays `availability: "catalog-blocked"` and does not fall back to a model. A schema-valid role whose preferred model is missing can still be `launchable` when a candidate or the foreground model resolves. `capabilities` is the catalog object, not a new grant.

`/harness-settings agents` and `agents_catalog` can show `launchable`, `availability`, `preferredModelAvailable`, and the decision's requested/actual/source/reason beside the existing inherited-versus-override fields.

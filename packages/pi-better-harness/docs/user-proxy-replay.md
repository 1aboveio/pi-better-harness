# Offline User Proxy replay

From the repository root with the locked dependencies installed, run the public fixtures with a scripted provider. The command writes the shared Experiments journal to the chosen scratch directory and prints a JSON report.

```sh
scratch=$(mktemp -d)
node --import tsx docs/evidence/1347/replay.ts --scripted --out "$scratch/store" > "$scratch/report.json"
```

For an authorized model run on the same public fixtures, supply the provider's environment credential and choose a physical model from the Pi catalog. For example, for OpenAI set `OPENAI_API_KEY` in the command environment and supply the approved `openai/<model-id>`. The runner uses in-memory model and credential stores and disables local model configuration and model-catalog refresh. It pins the bundled `role.user-proxy` instructions, decision contract, model, and effort (`off`).

```sh
node --import tsx docs/evidence/1347/replay.ts --model "$approved_model" \
  --out "$scratch/provider-store" > "$scratch/provider-report.json"
```

The report includes a `rubricRevision` digest. An independent reviewer can inspect the [fixture source and rubric](../../../docs/evidence/1347/replay-cases.ts), then pass `--reviewer <name> --reviewed-rubric <digest>` to attach their review to the exact inputs. The report includes draft diagnostics without that attestation, and the journal records the paired scores as unscorable. Substantive free-text verdicts still require judgment of the individual answer after the rubric is reviewed.

`runUserProxyReplay` in `extensions/user-proxy/replay.ts` is the programmatic entry point. Supply an explicit `UserProxyReplayProvider` and bounded cases labeled `public-reconstruction`, `synthetic-control`, or `anonymized-history`. For `anonymized-history`, pass only authorized, already-anonymized excerpts with safe identifiers and citations. The adapter reads only the supplied pinned cases and records their origin and reconstruction limits in the `user-proxy-fixture-replay` scope under the `decision-fixtures` resource. It has no session lookup or anonymization step.

The adapter uses the live `decisionPrompt` and `validateDecision` through the shared Context runner. The mechanical accept-all comparison uses the same frozen questions and rubric. Each model arm receives the same evidence available by the cutoff. Only the preferences arm receives the explicit preferences available by then. Rubric labels, later outcomes, and later human answers or corrections stay out of both model inputs. The healthy wait has no question and triggers no model call. Mandatory-human questions exercise proposal quality offline without going through live admission or delivery.

Each run allows up to 12 cases and one sample per case. The paired model arms each have a single inference per question, with a 1,024-token provider limit, a 15-second call timeout and a 120-second run deadline. The runner grants no tools. It stores completed, partial and cancelled arms in the existing experiment journal. It never opens a live session, answers a question, wakes an owner or writes production state.

The report separates proposal coverage, material quality, explicit avoidable escalations, missed required escalations, known unauthorized proposals, and preference compliance. Each count includes its measured and planned denominators. Leaving an approval pending can miss a required escalation while proposing no approval. A locally valid option can also miss an explicit preference. Preference compliance compares each arm with the same at-time preference where the rubric defines one. Free-text quality and authority stay unknown pending adjudication. Latency samples cover the provider call only and token/cost totals cover the responses reporting usage. Historical fixture progress is listed separately. Any claim about real task progress needs observed delivery and continuation in an authorized pilot. [Fixture results and limitations](../../../docs/evidence/1347/replay-results.md)

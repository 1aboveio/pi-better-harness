/**
 * Regression: ManagedSubagentHost initializes its host session with
 * `noExtensions: true`, so `ctx.modelRegistry.find(provider, id)` returns
 * `undefined` for extension-registered foreground models (e.g. `litellm/...`,
 * `ollama-cloud/...`). `executionContext(record)` must preserve `{ provider, id }`
 * so `spawnSubagentRun` inherits the foreground model and `resolveExtensions`
 * loads its provider extension.
 *
 * // @covers managed-launch-host.execution-context-model
 * // @level unit
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveChildClosure } from "../child-dependencies.mjs";
import { resolveExtensions } from "../extensions.mjs";
import { ManagedSubagentHost } from "../managed-launch-host.ts";

function makeRecord(model, modelApi) {
    return {
        model,
        ...(modelApi !== undefined ? { modelApi } : {}),
        settings: [],
        projectTrusted: false,
        owner: {
            workspace: "/tmp/workspace",
            sessionId: "sess-1",
            branchId: "branch-1",
            goalId: null,
        },
    };
}

function callExecutionContext(model, find = () => undefined, modelApi) {
    const calls = [];
    const host = {
        session: {
            extensionRunner: {
                createContext: () => ({
                    modelRegistry: {
                        find: (provider, id) => {
                            calls.push([provider, id]);
                            return find(provider, id);
                        },
                    },
                }),
            },
        },
    };
    const ctx = ManagedSubagentHost.prototype.executionContext.call(host, makeRecord(model, modelApi));
    return { ctx, calls };
}

describe("ManagedSubagentHost.executionContext", () => {
    it("returns the registry model when found", () => {
        const full = { provider: "anthropic", id: "claude-opus-5", api: "anthropic" };
        const { ctx, calls } = callExecutionContext("anthropic/claude-opus-5", () => full);
        assert.deepEqual(calls, [["anthropic", "claude-opus-5"]]);
        assert.equal(ctx.model, full);
    });

    it("falls back to { provider, id } for extension-registered foreground models", () => {
        const { ctx, calls } = callExecutionContext("ollama-cloud/deepseek-v4.1-flash");
        assert.deepEqual(calls, [["ollama-cloud", "deepseek-v4.1-flash"]]);
        assert.deepEqual(ctx.model, { provider: "ollama-cloud", id: "deepseek-v4.1-flash" });
    });

    it("preserves multi-slash model IDs and feeds provider extension resolution", () => {
        const { ctx, calls } = callExecutionContext("litellm/bedrock_mantle/model");
        assert.deepEqual(calls, [["litellm", "bedrock_mantle/model"]]);
        assert.deepEqual(ctx.model, { provider: "litellm", id: "bedrock_mantle/model" });

        const resolution = resolveExtensions({
            tools: "read",
            model: `${ctx.model.provider}/${ctx.model.id}`,
            config: {},
        });
        assert.deepEqual(resolution.specs, ["npm:pi-provider-litellm"]);
        assert.deepEqual(resolution.reasons["npm:pi-provider-litellm"], ["provider:litellm"]);
    });

    it("leaves model undefined for absent, bare, or incomplete model strings", () => {
        for (const value of [undefined, null, "", "grok-4.5", "/model", "provider/", " /model", "provider/ "]) {
            const { ctx, calls } = callExecutionContext(value);
            assert.equal(ctx.model, undefined, `expected undefined for ${JSON.stringify(value)}`);
            assert.deepEqual(calls, [], `expected no registry lookup for ${JSON.stringify(value)}`);
        }
    });

    it("omits api on the fallback model when modelApi is absent, empty, or whitespace", () => {
        for (const modelApi of [undefined, "", "   ", null]) {
            const { ctx } = callExecutionContext("ollama-cloud/deepseek-v4.1-flash", undefined, modelApi);
            assert.deepEqual(ctx.model, { provider: "ollama-cloud", id: "deepseek-v4.1-flash" });
            assert.equal(Object.hasOwn(ctx.model, "api"), false);
        }
    });

    it("preserves api: pi-virtual so resolveChildClosure enforces the virtual-model safeguard", async (t) => {
        const fakePkg = mkdtempSync(join(tmpdir(), "virtual-router-pkg-"));
        t.after(() => rmSync(fakePkg, { recursive: true, force: true }));
        writeFileSync(join(fakePkg, "package.json"), JSON.stringify({ name: "pi-better-model-router", version: "0.0.0" }));

        const { ctx, calls } = callExecutionContext("router/auto", undefined, "pi-virtual");
        assert.deepEqual(calls, [["router", "auto"]]);
        assert.deepEqual(ctx.model, { provider: "router", id: "auto", api: "pi-virtual" });

        const model = `${ctx.model.provider}/${ctx.model.id}`;
        const resolution = resolveExtensions({ tools: "read", model, config: {} });
        assert.deepEqual(resolution.specs, ["npm:pi-better-model-router"]);

        await assert.rejects(
            resolveChildClosure({
                resolution,
                model,
                virtual: ctx.model.api === "pi-virtual",
                config: {},
                resolvePath: (spec) => (spec === "npm:pi-better-model-router" ? fakePkg : undefined),
            }),
            /Virtual model router\/auto has no mapped supplier with a childRequirements contract/,
        );
    });
});

import assert from "node:assert/strict";
import { test } from "node:test";

const implementations = [
    ["foreground source", "../../pi-better-subagents/foreground-model-view.ts"],
    ["Server TypeScript mirror", "../src/runtime/domain/subagents/foreground-model-view.ts"],
    ["Server emitted runtime", "../src/runtime/domain/subagents/foreground-model-view.domain.mjs"],
] as const;

const model = { provider: "p", id: "preferred", reasoning: true, api: "pi-virtual" };
const other = { provider: "p", id: "other", reasoning: false };
const captureError = /Cannot read foreground model availability.*No child was started/;
const wireError = /Invalid foreground model view.*No child was started/;

for (const [name, path] of implementations) {
    const implementation: Promise<{
        captureForegroundModels(ctx: { model: unknown; modelRegistry: { getAvailable(): readonly unknown[] } }): unknown;
        readForegroundModels(view: unknown): unknown;
    }> = import(new URL(path, import.meta.url).href);

    async function capture(current: unknown, available: readonly unknown[]) {
        const { captureForegroundModels } = await implementation;
        return captureForegroundModels({ model: current, modelRegistry: { getAvailable: () => available } });
    }

    for (const [caseName, current, available] of [
        ["the prior missing reasoning case", { provider: "p", id: "preferred" }, [{ provider: "p", id: "preferred" }, other]],
        ["a missing current id", { provider: "p" }, [model]],
        ["a missing current provider", { id: "ok" }, [model]],
        ["a coercible current id", { provider: "p", id: 42 }, [model]],
        ["a whitespace-only current provider", { provider: " ", id: "ok" }, [model]],
        ["a whitespace-only current id", { provider: "p", id: " " }, [model]],
        ["a current provider containing a separator", { provider: "p/q", id: "ok" }, [model]],
        ["an invalid extended effort value", model, [{ ...model, thinkingLevelMap: { xhigh: 42 } }, other]],
        ["an invalid ordinary effort value", model, [model, { ...other, thinkingLevelMap: { low: false } }]],
        ["an array instead of an effort map", model, [{ ...model, thinkingLevelMap: [] }]],
        ["a Map instead of an effort map", model, [{ ...model, thinkingLevelMap: new Map([["xhigh", 42]]) }]],
        ["null instead of an effort map", model, [{ ...model, thinkingLevelMap: null }]],
        ["a string instead of an effort map", model, [{ ...model, thinkingLevelMap: "high" }]],
        ["an undeclared effort level", model, [{ ...model, thinkingLevelMap: { higher: "higher" } }]],
        ["a missing list element", model, Array(1).concat(other)],
    ] as const) {
        test(`${name} rejects ${caseName} during capture`, async () => {
            await assert.rejects(capture(current, available), captureError);
        });
    }

    test(`${name} rejects malformed identity and effort in received grants`, async () => {
        const { readForegroundModels } = await implementation;
        const row = { provider: "p", id: "preferred", reasoning: true, virtual: false };
        for (const current of [undefined, 42, "p", "p/", " /ok", "p/ "]) {
            assert.throws(() => readForegroundModels({ current, available: [row] }), wireError, JSON.stringify({ current }));
        }
        for (const invalid of [
            { ...row, id: 42 }, { ...row, provider: "p/q" }, { ...row, reasoning: undefined },
            { ...row, thinkingLevelMap: { xhigh: 42 } }, { ...row, thinkingLevelMap: { low: false } },
            { ...row, thinkingLevelMap: [] }, { ...row, thinkingLevelMap: null }, { ...row, thinkingLevelMap: new Map() },
        ]) {
            assert.throws(() => readForegroundModels({ current: null, available: [row, invalid] }), wireError, JSON.stringify(invalid));
        }
    });

    test(`${name} round-trips qualified identity and optional SDK effort values`, async () => {
        const selected = { ...model, provider: "router-test", id: "upstream/team/model",
            thinkingLevelMap: { off: null, low: "", high: undefined, xhigh: "extra", max: "maximum" },
            headers: { Authorization: "fixture-only" }, baseUrl: "https://offline.invalid" };
        const { readForegroundModels } = await implementation;
        const view = await capture(selected, [selected, other]);
        assert.deepEqual(readForegroundModels(JSON.parse(JSON.stringify(view))), {
            current: "router-test/upstream/team/model",
            available: [
                { provider: "router-test", id: "upstream/team/model", reasoning: true, virtual: true,
                    thinkingLevelMap: { off: null, low: "", xhigh: "extra", max: "maximum" } },
                { ...other, virtual: false },
            ],
        });
        for (const unset of [undefined, null]) {
            assert.deepEqual(readForegroundModels(await capture(unset, [])), { current: null, available: [] });
        }
    });
}

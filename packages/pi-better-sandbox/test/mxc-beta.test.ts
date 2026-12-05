import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { exerciseMxc, mxcBetaControl, type MxcApi } from "../mxc-beta.ts";

function api(): MxcApi {
    return {
        getPlatformSupport: () => ({ isSupported: true, availableMethods: ["processcontainer"] }),
        probe: () => ({ tier: "base-container", warnings: [],
            probes: { baseContainerApiPresent: true, baseContainerSupportsDenyPaths: true } }),
        spawn: async request => {
            assert.equal(request.containment.type, "processcontainer");
            assert.equal(readFileSync(request.filesystem.deniedPaths[0]!, "utf8"), "protected");
            writeFileSync(join(request.workingDirectory, "allowed"), "written");
            const pipe = new PassThrough();
            return { standardInput: pipe, standardOutput: pipe, standardError: Readable.from(["checked"]),
                wait: async () => ({ exitCode: 37, timedOut: false }), dispose() {} };
        },
    };
}

test("off, status and an unsupported platform never load the SDK", async () => {
    const control = mxcBetaControl("linux", async () => { throw Error("unexpected SDK load"); });
    assert.match(await control("status"), /off/);
    assert.match(await control("off"), /off/);
    await assert.rejects(control("on"), /requires Windows/);
    await assert.rejects(control("verify"), /requires Windows/);
});

test("on requires a successful native launch and re-verification failure clears the trial", async () => {
    const stub = api();
    const control = mxcBetaControl("win32", async () => stub);
    assert.match(await control("on"), /passed/);
    assert.match(await control("verify"), /passed/);
    stub.spawn = async () => { throw Error("launch denied"); };
    await assert.rejects(control("verify"), /launch denied/);
    assert.match(await control("status"), /off/);
});

test("an unsupported request never spawns and its temporary files are removed", async () => {
    const stub = api();
    let directory = "";
    stub.probe = request => {
        directory = request.workingDirectory;
        return { tier: "base-container", warnings: ["degraded"],
            probes: { baseContainerApiPresent: true, baseContainerSupportsDenyPaths: false } };
    };
    stub.spawn = async () => { throw Error("unexpected launch"); };
    await assert.rejects(exerciseMxc(stub), /degraded/);
    assert.ok(directory && !existsSync(directory));
});

test("off while loading supersedes activation", async () => {
    let complete!: (api: MxcApi) => void;
    const pending = new Promise<MxcApi>(resolve => { complete = resolve; });
    const control = mxcBetaControl("win32", () => pending, async () => { throw Error("unexpected launch"); });
    const activation = control("on");
    assert.match(await control("status"), /checking/);
    await control("off");
    complete(api());
    assert.match(await activation, /superseded/);
    assert.match(await control("status"), /off/);
});

test("a Windows loader failure is reported and the beta stays off", async () => {
    const stub = api();
    const spawn = stub.spawn;
    stub.spawn = async request => {
        const child = await spawn(request);
        return { ...child, standardOutput: Readable.from([]), standardInput: new PassThrough({ highWaterMark: 512 * 1024 }),
            wait: async () => ({ exitCode: -1073741502, timedOut: false }) };
    };
    const control = mxcBetaControl("win32", async () => stub);
    await assert.rejects(control("on"), /0xC0000142.*0 of 262144/);
    assert.match(await control("status"), /off/);
});

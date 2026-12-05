import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getPlatformSupport, probe, spawn } from "@microsoft/mxc-sdk/v1";
import { exerciseMxc } from "./mxc-beta.ts";

const groups = execFileSync("whoami", ["/groups", "/fo", "csv"], { encoding: "utf8" });
assert.match(groups, /S-1-16-8192\b/);
const filteredDesktop = process.argv.includes("--filtered-desktop");
assert.equal(/S-1-5-32-544\b/.test(groups), filteredDesktop);
console.log("Node entry control", process.arch, process.version, filteredDesktop ? "filtered desktop" : "standard account");
assert.ok(getPlatformSupport().availableMethods.includes("processcontainer"));
let passed = 0;
for (const flags of ["", "--preserve-symlinks-main", "--preserve-symlinks-main --preserve-symlinks"]) {
    for (const sibling of [false, true]) {
        const requestFor = request => ({
            ...request,
            ui: {disable: false},
            command: `"${process.execPath}" ${flags} "${join(request.workingDirectory, "check.cjs")}"`,
        });
        try {
            await exerciseMxc({
                getPlatformSupport,
                probe: request => probe(requestFor(request)),
                spawn: request => {
                    if (sibling) {
                        writeFileSync(join(request.workingDirectory, "sibling.cjs"), "module.exports = 42;");
                        appendFileSync(join(request.workingDirectory, "check.cjs"), "\nassert.equal(require('./sibling.cjs'), 42);");
                    }
                    return spawn(requestFor(request));
                },
            });
            console.log(JSON.stringify({flags, sibling, result:"pass"}));
            if (sibling) passed++;
        } catch (error) {
            console.log(JSON.stringify({flags, sibling, result:"failed", detail:String(error).slice(0, 650)}));
        }
    }
}
assert.ok(passed > 0, "No on-disk entry point could also load its sibling and pass the pipe/file controls");

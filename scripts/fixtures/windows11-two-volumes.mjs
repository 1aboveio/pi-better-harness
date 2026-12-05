import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { buffer } from "node:stream/consumers";
import { probe, spawn } from "@microsoft/mxc-sdk/v1";

const groups = execFileSync("whoami", ["/groups", "/fo", "csv"], {encoding:"utf8"});
assert.doesNotMatch(groups, /S-1-5-32-544\b/);
assert.match(groups, /S-1-16-8192\b/);
const bases = [process.cwd(), readFileSync("second-volume.txt","utf8").trim()];
const roots = bases.map(base => parse(base).root);
assert.notEqual(roots[0].toLowerCase(), roots[1].toLowerCase());
const outside = bases.map(base => join(base, "outside.txt"));
const contents = "public test marker";
for (const marker of outside) {
    assert.equal(readFileSync(marker, "utf8").trim(), contents);
    writeFileSync(marker, "unconfined write control\r\n");
    assert.equal(readFileSync(marker, "utf8").trim(), "unconfined write control");
    writeFileSync(marker, contents + "\r\n");
}

async function check(project, outsideRead) {
    const result = join(project, "result.txt");
    rmSync(result, {force:true});
    const commands = [
        "@echo off",
        ">result.txt echo ok",
        "if errorlevel 1 exit /b 10",
        "type .\\RESULT.txt >nul",
        "if errorlevel 1 exit /b 11",
    ];
    for (const marker of outside) {
        if (outsideRead) {
            commands.push(`type "${marker}"`, "if errorlevel 1 exit /b 12");
        } else {
            commands.push(`type "${marker}" >nul 2>&1`, "if not errorlevel 1 exit /b 13");
        }
        commands.push(`copy /y result.txt "${marker}" >nul 2>&1`, "if not errorlevel 1 exit /b 14");
    }
    commands.push("echo checks complete", "exit /b 0");
    writeFileSync(join(project, "check.cmd"), commands.join("\r\n"));
    const system = join(process.env.SystemRoot, "System32");
    const request = {
        containment:{type:"processcontainer"}, ui:{disable:false}, workingDirectory:project,
        command:`"${process.env.ComSpec}" /d /q /c check.cmd`,
        filesystem:{
            readonlyPaths:outsideRead ? [system, ...roots] : [system],
            readwritePaths:[project],
            deniedPaths:outsideRead ? [] : roots,
        },
        network:{egress:{default:"deny"},ingress:{default:"deny",hostLoopback:"deny"}}, timeoutMs:10000,
    };
    const facts = probe(request);
    assert.equal(facts.tier, "base-container");
    assert.ok(!facts.error && !facts.needsDaclAugmentation && !facts.warnings.length);
    const child = await spawn(request);
    try {
        const [out, err, status] = await Promise.all([buffer(child.standardOutput), buffer(child.standardError), child.wait()]);
        console.log("workspace", parse(project).root, "outside", outsideRead ? "read" : "off", process.arch, status, out.toString(), err.toString().slice(0,700));
        assert.equal(status.exitCode, 0);
        assert.equal(status.timedOut, false);
        const expected = outsideRead ? [contents, contents, "checks complete"] : ["checks complete"];
        assert.deepEqual(out.toString().trim().split(/\r?\n/), expected);
        assert.equal(readFileSync(result, "utf8").trim(), "ok");
        for (const marker of outside) assert.equal(readFileSync(marker, "utf8"), contents + "\r\n");
    } finally {
        child.dispose();
    }
}

for (const base of bases) {
    for (const outsideRead of [false, true]) await check(join(base, "project"), outsideRead);
}

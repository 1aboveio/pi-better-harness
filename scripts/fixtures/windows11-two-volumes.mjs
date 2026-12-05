import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { buffer } from "node:stream/consumers";
import { probe, spawn } from "@microsoft/mxc-sdk/v1";

const groups = execFileSync("whoami", ["/groups", "/fo", "csv"], {encoding:"utf8"});
assert.doesNotMatch(groups, /S-1-5-32-544\b/);
assert.match(groups, /S-1-16-8192\b/);
const bases = [process.cwd(), readFileSync("second-volume.txt","utf8").trim()];
const roots = bases.map(base => parse(base).root);
assert.notEqual(roots[0].toLowerCase(), roots[1].toLowerCase());
const outside = bases.map(base => join(base,"outside.txt"));
for (const marker of outside) assert.equal(readFileSync(marker,"utf8").trim(),"public test marker");
for (const base of bases) {
    const project = join(base, "project");
    const file = join(project, "check.cmd");
    const program = [
        "@echo off",
        ">result.txt echo ok",
        "if errorlevel 1 exit /b 10",
        "type .\\RESULT.txt >nul",
        "if errorlevel 1 exit /b 11",
        ...outside.flatMap(marker => [`type "${marker}" >nul 2>&1`, "if not errorlevel 1 exit /b 12"]),
        "echo both outside reads denied",
        "exit /b 0",
    ];
    writeFileSync(file,program.join("\r\n"));
    const req = {
        containment:{type:"processcontainer"}, ui:{disable:false}, workingDirectory:project,
        command:`"${process.env.ComSpec}" /d /q /c check.cmd`,
        filesystem:{readonlyPaths:[join(process.env.SystemRoot,"System32")],readwritePaths:[project],deniedPaths:roots},
        network:{egress:{default:"deny"},ingress:{default:"deny",hostLoopback:"deny"}}, timeoutMs:10000,
    };
    const facts = probe(req);
    assert.equal(facts.tier,"base-container");
    assert.ok(!facts.error && !facts.needsDaclAugmentation && !facts.warnings.length);
    const child = await spawn(req);
    try {
        const [out,err,status] = await Promise.all([buffer(child.standardOutput),buffer(child.standardError),child.wait()]);
        console.log("workspace volume", parse(project).root, process.arch, status, out.toString(),err.toString().slice(0,700));
        assert.equal(status.exitCode,0);
        assert.equal(status.timedOut,false);
        assert.equal(out.toString().trim(),"both outside reads denied");
        assert.equal(readFileSync(join(project,"result.txt"),"utf8").trim(),"ok");
    } finally { child.dispose(); }
}

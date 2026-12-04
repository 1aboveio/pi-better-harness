// Print the disposable, operator-supplied Windows fixture for an existing winvm.
import { readFileSync } from "node:fs";
import { join } from "node:path";
const load = path => readFileSync(new URL(path, import.meta.url), "utf8");
const utf8 = text => Buffer.from(text).toString("base64");
const files = ["entry.cjs", "runner.mjs", "payload.mjs", "owner.ps1", "launch.mjs"].map(name => [name, load(name)]);
const artifacts = files.map(([name, text]) => [name, utf8(text)]);
if (process.argv[2]) {
    for (const name of ["kernel.exe", "user32.exe", "node-imports.txt"]) {
        artifacts.push([name, readFileSync(join(process.argv[2], name)).toString("base64")]);
    }
}
const sources = artifacts.map(([name, data]) =>
    `[IO.File]::WriteAllBytes("$root\\runtime\\${name}",[Convert]::FromBase64String('${data}'))`).join("\n");
const ordinary = load("../../winvm/user.ps1") + '\n& "__ROOT__\\runtime\\owner.ps1" -Root "__ROOT__"\nexit $LASTEXITCODE';
const wrapper = load("../../winvm/user-task.ps1").replaceAll("__SECONDS__", "240").replace("__CWD__", "C:\\winvm-work");
const invocation = [
    `$body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${utf8(ordinary)}')).Replace('__ROOT__',$root)`,
    `$wrapper = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${utf8(wrapper)}'))`,
    "$payload = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(([char]0xfeff + $body)))",
    `[IO.File]::WriteAllText("$root\\dispatch.ps1",$wrapper.Replace('__PAYLOAD__',$payload))`,
    '& "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$root\\dispatch.ps1"',
].join("\n");
process.stdout.write(load("setup.ps1").replace("# FIXTURE_SOURCES", () => sources)
    .replace("# ORDINARY_INVOCATION", () => invocation));

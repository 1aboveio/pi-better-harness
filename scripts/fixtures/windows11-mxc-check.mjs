import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { getPlatformSupport } from "@microsoft/mxc-sdk/v1";
import { mxcBetaControl } from "./mxc-beta.ts";

assert.equal(userInfo().username.toLowerCase(), "pimxcuser");
const groups = execFileSync("whoami", ["/groups", "/fo", "csv"], { encoding: "utf8" });
assert.doesNotMatch(groups, /S-1-5-32-544\b/);
console.log("Ordinary Windows user", userInfo().username, process.arch, process.version);
const control = mxcBetaControl();
assert.equal(await control("status"), "MXC Beta: off.");
const support = getPlatformSupport();
console.log("SDK support", JSON.stringify(support));
if (support.availableMethods.includes("processcontainer")) {
    console.log(await control("on"));
    console.log(await control("off"));
} else {
    await assert.rejects(() => control("on"));
    assert.equal(await control("status"), "MXC Beta: off.");
    console.log("ProcessContainer absent; activation refused.");
}

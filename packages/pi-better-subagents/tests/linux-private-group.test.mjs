import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { createPrivateGroupCheck } from "../linux-private-group.ts";

const localNss = "passwd: files\ngroup:\tfiles # local groups\n";
const owner = "worker:x:17001:18001::/home/worker:/bin/sh\n";
const other = "other:x:17002:18002::/home/other:/bin/sh\n";
const ownGroup = "worker:x:18001:\n";
const otherGroup = "other:x:18002:\n";

function replaceProcessProperty(t, key, value) {
    const original = Object.getOwnPropertyDescriptor(process, key);
    Object.defineProperty(process, key, { configurable: true, value });
    t.after(() => {
        if (original) Object.defineProperty(process, key, original);
        else delete process[key];
    });
}

function fixture(t, { nss = localNss, passwd = owner + other, group = ownGroup + otherGroup, platform = "linux" } = {}) {
    replaceProcessProperty(t, "platform", platform);
    replaceProcessProperty(t, "getuid", () => 17001);
    const files = new Map([
        ["/etc/nsswitch.conf", nss],
        ["/etc/passwd", passwd],
        ["/etc/group", group],
    ]);
    const reads = [];
    const read = fs.readFileSync;
    const mock = t.mock.method(fs, "readFileSync", (path, ...args) => {
        if (!files.has(path)) return read(path, ...args);
        reads.push(path);
        const text = files.get(path);
        if (text === null) throw Object.assign(new Error(`Missing fixture ${path}`), { code: "ENOENT" });
        return text;
    });
    syncBuiltinESMExports();
    t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
    });
    return { files, reads };
}

test("Linux accepts a private primary group using one local snapshot per launch", t => {
    const { files, reads } = fixture(t);
    const check = createPrivateGroupCheck();
    assert.deepEqual(reads, []);
    assert.equal(check(18002), false);
    assert.equal(check(18001), true);
    assert.deepEqual(reads, ["/etc/nsswitch.conf", "/etc/passwd", "/etc/group"]);

    files.set("/etc/group", "worker:x:18001:other\n" + otherGroup);
    assert.equal(check(18001), true);
    assert.equal(createPrivateGroupCheck()(18001), false);
    assert.equal(reads.length, 6);
});

test("Linux accepts the owner as the only named member under files-only initgroups", t => {
    fixture(t, { nss: localNss + "initgroups: files\n", group: "worker:x:18001:worker\n" + otherGroup });
    assert.equal(createPrivateGroupCheck()(18001), true);
});

for (const [reason, options] of [
    ["another named member", { group: "worker:x:18001:worker,other\n" + otherGroup }],
    ["another primary member", { passwd: owner + "other:x:17002:18001::/home/other:/bin/sh\n" }],
    ["an unknown UID", { passwd: other }],
    ["a different primary group", { passwd: "worker:x:17001:18002::/home/worker:/bin/sh\n" }],
    ["a group name mismatch", { group: "shared:x:18001:\n" + otherGroup }],
    ["an ambiguous GID", { group: ownGroup + "shared:x:18001:\n" }],
    ["an ambiguous UID", { passwd: owner + "alias:x:17001:18002::/home/alias:/bin/sh\n" }],
    ["a malformed account record", { passwd: owner + "other:x:17002:+18001::/home/other:/bin/sh\n" }],
    ["a legacy NIS directive", { group: ownGroup + "+:::\n" }],
    ["a missing account file", { passwd: null }],
    ["a missing NSS configuration", { nss: null }],
    ["an implicit group source", { nss: "passwd: files\n" }],
    ["a duplicate NSS rule", { nss: localNss + " group: files\n" }],
    ["a nonlocal passwd source", { nss: "passwd: files systemd\ngroup: files\n" }],
    ["a nonlocal group source", { nss: "passwd: files\ngroup: files sss\n" }],
    ["a nonlocal supplementary source", { nss: localNss + "initgroups: sss\n" }],
]) {
    test(`Linux refuses private-group exceptions with ${reason}`, t => {
        const { reads } = fixture(t, options);
        const check = createPrivateGroupCheck();
        assert.equal(check(18001), false);
        const count = reads.length;
        assert.equal(check(18001), false);
        assert.equal(reads.length, count);
    });
}

test("non-Linux platforms skip account files", t => {
    const { reads } = fixture(t, { platform: "darwin" });
    assert.equal(createPrivateGroupCheck()(18001), false);
    assert.deepEqual(reads, []);
});

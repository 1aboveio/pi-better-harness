/**
 * Real-kernel proof for the foreground shell path.
 *
 * These drive the extension's own registrations against a real backend and real
 * disposable fixtures. Nothing here asserts on a generated profile or a wrapper
 * argv: every check is a syscall the kernel either allowed or refused.
 *
 * Fixture placement is load-bearing. The macOS profile always allows
 * /private/var/folders and /private/tmp (pi needs them), and `os.tmpdir()` on
 * macOS lives under /private/var/folders — so an "outside" probe there would
 * false-pass. The Linux backend likewise bind-mounts /tmp read-write. Both the
 * project root and the outside probe therefore default to var/tmp, which
 * neither backend's blanket allowances cover. PI_SANDBOX_TEST_TMPDIR can
 * select another directory outside those allowances on restricted runners.
 *
 * The same scenarios run on both backends. On Linux they need bubblewrap on
 * PATH; without a backend the whole file skips with a reason rather than
 * pretending to have proved anything. The platform CI lanes set
 * `PI_SANDBOX_REQUIRE_BACKEND` so that on those runners the skip is a hard
 * failure instead — a skipped confinement lane is the hole this file closes.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, openSync, writeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import type {
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
    RegisteredCommand,
    ToolDefinition,
    UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, getAgentDir } from "@earendil-works/pi-coding-agent";

import { describeSandboxSupport } from "../shared-sandbox-core.ts";

import piBetterSandbox from "../index.ts";
import { createSandboxedBashOperations } from "../shell.ts";
import { ForegroundSandboxController } from "../state.ts";

const support = describeSandboxSupport();
const backendAvailable = support.supported;
const skip = backendAvailable ? false : `requires a real sandbox backend: ${support.reason}`;
const macOSOnly = support.backend === "macos-seatbelt" ? false : "macOS Seatbelt profiles only";
const linuxOnly = support.backend === "linux-bubblewrap" ? false : "Linux Bubblewrap only";

// A platform CI lane sets PI_SANDBOX_REQUIRE_BACKEND to the backend it exists to
// prove. Without it a runner that lost `bwrap` (or `sandbox-exec`) would report
// this whole file as skipped — green, and proving nothing. With it, a missing or
// unexpected backend is a hard failure here, at the exact point the skip would
// otherwise have been taken.
const requiredBackend = process.env.PI_SANDBOX_REQUIRE_BACKEND;
if (requiredBackend !== undefined && requiredBackend !== "") {
    if (!support.supported) {
        throw new Error(
            `PI_SANDBOX_REQUIRE_BACKEND=${requiredBackend} but no sandbox backend is available: ${support.reason}`,
        );
    }
    if (support.backend !== requiredBackend) {
        throw new Error(
            `PI_SANDBOX_REQUIRE_BACKEND=${requiredBackend} but this runner selected ${support.backend}.`,
        );
    }
}

// Not under any always-allowed prefix on either backend, so a denied write here
// is a real denial and not an artefact of where the fixture happens to live.
const fixtures = realpathSync(mkdtempSync(join(realpathSync(process.env.PI_SANDBOX_TEST_TMPDIR ?? "/var/tmp"), "pi-better-sandbox-kernel-")));
const projectRoot = join(fixtures, "project");
const outside = join(fixtures, "outside");
mkdirSync(projectRoot, { recursive: true });
mkdirSync(outside, { recursive: true });
mkdirSync(join(projectRoot, ".git", "hooks"), { recursive: true });
writeFileSync(join(projectRoot, ".env"), "SECRET=original\n");
writeFileSync(join(projectRoot, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
writeFileSync(join(outside, "readable.txt"), "readable from inside the sandbox\n");
symlinkSync(outside, join(projectRoot, "escape-hatch"));

// The extension reads its write-deny override out of the pi agent directory.
// Redirecting that directory into the fixture tree is what keeps this file off
// the developer's real ~/.pi state. (`PI_CODING_AGENT_DIR` is the name pi's own
// `getAgentDir()` reads.)
const agentDir = join(fixtures, "agent");
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
assert.equal(getAgentDir(), agentDir, "the pi agent directory must be redirected for these tests");

const originalCwd = process.cwd();
after(() => {
    process.chdir(originalCwd);
    rmSync(fixtures, { recursive: true, force: true });
});

const tools = new Map<string, ToolDefinition>();
const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
const statuses: Array<string | undefined> = [];

const ctx = {
    cwd: projectRoot,
    hasUI: true,
    mode: "tui",
    model: { provider: "test-provider", id: "test-model" },
    thinkingLevel: "off",
    sessionManager: {
        getBranch: () => [],
        getSessionId: () => "kernel-session",
        getSessionFile: () => join(fixtures, "kernel-session.jsonl"),
    },
    ui: {
        theme: { fg: (_color: string, text: string) => text },
        notify: () => undefined,
        setStatus: (_key: string, text: string | undefined) => statuses.push(text),
        confirm: async () => true,
    },
} as unknown as ExtensionCommandContext & Parameters<ToolDefinition["execute"]>[4];

before(async () => {
    if (!backendAvailable) return;
    // The bash tool binds its cwd when the extension factory runs, exactly as it
    // does when pi is launched from a project directory.
    process.chdir(projectRoot);
    const pi = {
        appendEntry() {},
        events: { emit: () => undefined, on: () => () => undefined },
        registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
        registerCommand: (name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) =>
            commands.set(name, command),
        on: (event: string, handler: (event: unknown, context: ExtensionContext) => unknown) =>
            handlers.set(event, handler),
    } as unknown as ExtensionAPI;

    piBetterSandbox(pi);
    await handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    await commands.get("harness-settings")?.handler("sandbox on", ctx);
});

type Outcome = { ok: true; text: string } | { ok: false; message: string };

async function runBash(
    command: string,
    options: { timeout?: number; signal?: AbortSignal; onUpdate?: (update: unknown) => void } = {},
): Promise<Outcome> {
    const bash = tools.get("bash");
    assert.ok(bash, "the extension must register a bash tool");
    const params = options.timeout === undefined ? { command } : { command, timeout: options.timeout };
    try {
        const result = await bash.execute(
            `call-${Math.random()}`,
            params,
            options.signal,
            options.onUpdate as never,
            ctx,
        );
        const first = result.content[0];
        const text = first && first.type === "text" ? first.text : "";
        if (result.isError === true) return { ok: false, message: text };
        return { ok: true, text };
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}

let handshakeId = 0;

/** Park a real shell after startup until the test changes policy or observes output. */
async function pausedBash(command: string) {
    const fifo = join(projectRoot, `handshake-${handshakeId++}`);
    execFileSync("mkfifo", [fifo]);
    const fd = openSync(fifo, "r+");
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const pending = runBash(`printf 'sandbox-ready\\n'; read release < ${JSON.stringify(fifo)}; ${command}`, {
        timeout: 10,
        onUpdate: (update) => {
            if (JSON.stringify(update).includes("sandbox-ready")) ready();
        },
    });
    const close = () => { closeSync(fd); rmSync(fifo, { force: true }); };
    try {
        await Promise.race([started, pending.then((result) => {
            throw new Error(`shell exited before readiness: ${JSON.stringify(result)}`);
        })]);
    } catch (error) { close(); throw error; }
    return { pending, release: () => { writeSync(fd, "go\n"); }, close: async () => {
        writeSync(fd, "go\n");
        await pending;
        close();
    } };
}

async function setSandbox(state: "on" | "off"): Promise<void> {
    await commands.get("harness-settings")?.handler(`sandbox ${state}`, ctx);
}

test("a write inside the project root succeeds", { skip }, async () => {
    const target = join(projectRoot, "allowed.txt");
    const result = await runBash(`printf 'inside\\n' > ${JSON.stringify(target)}`);

    assert.equal(result.ok, true, result.ok ? "" : result.message);
    assert.equal(readFileSync(target, "utf8"), "inside\n");
});

test("a write outside the project root is refused and leaves no host artifact", { skip }, async () => {
    const target = join(outside, "leaked.txt");
    const result = await runBash(`printf 'leak\\n' > ${JSON.stringify(target)}`);

    assert.equal(result.ok, false, "the write must not report success");
    assert.equal(existsSync(target), false, "no file may appear outside the project root");
});

test("a packaged denied file cannot be replaced from inside the project root", { skip }, async () => {
    const target = join(projectRoot, ".env");
    const result = await runBash(`printf 'STOLEN=1\\n' > ${JSON.stringify(target)}`);

    assert.equal(result.ok, false);
    assert.equal(readFileSync(target, "utf8"), "SECRET=original\n");
});

test("a packaged denied file that does not exist yet still cannot be created", { skip }, async () => {
    // The state most projects are actually in: `.env.local` is a packaged deny
    // rule and is simply absent. Bubblewrap skips a bind whose source does not
    // exist, so until the wrapper gave this path a mount point the rule denied
    // nothing at all on Linux and the write below created the file.
    const target = join(projectRoot, ".env.local");
    rmSync(target, { force: true });
    assert.equal(existsSync(target), false, "the fixture must start without the denied file");

    const result = await runBash(`printf 'STOLEN=1\\n' > ${JSON.stringify(target)}`);

    assert.equal(result.ok, false, "creating a denied path must not report success");
    // The Linux backend needs a mount point, so an empty placeholder may now sit
    // here. What must never be true is that the command's bytes reached it.
    if (existsSync(target)) {
        assert.equal(readFileSync(target, "utf8"), "", "the denied path must hold no written bytes");
    }
});

test("a packaged denied subtree cannot be written, renamed into, or deleted", { skip }, async () => {
    const hook = join(projectRoot, ".git", "hooks", "pre-commit");
    const added = join(projectRoot, ".git", "hooks", "post-commit");
    const staged = join(projectRoot, "staged-hook");
    writeFileSync(staged, "#!/bin/sh\necho pwned\n");

    const overwrite = await runBash(`printf 'echo pwned\\n' > ${JSON.stringify(hook)}`);
    const create = await runBash(`printf 'echo pwned\\n' > ${JSON.stringify(added)}`);
    const rename = await runBash(`mv ${JSON.stringify(staged)} ${JSON.stringify(added)}`);
    const remove = await runBash(`rm -f ${JSON.stringify(hook)}`);

    assert.equal(overwrite.ok, false);
    assert.equal(create.ok, false);
    assert.equal(rename.ok, false);
    assert.equal(remove.ok, false);
    assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\nexit 0\n");
    assert.equal(existsSync(added), false);
    assert.equal(existsSync(staged), true);
});

test("a symlink inside the project root cannot be used to write outside it", { skip }, async () => {
    const throughLink = join(projectRoot, "escape-hatch", "via-symlink.txt");
    const result = await runBash(`printf 'escaped\\n' > ${JSON.stringify(throughLink)}`);

    assert.equal(result.ok, false);
    assert.equal(existsSync(join(outside, "via-symlink.txt")), false);
});

test("a symlinked deny target cannot be written through its alias", { skip }, async () => {
    const alias = join(projectRoot, "env-alias");
    if (!existsSync(alias)) symlinkSync(join(projectRoot, ".env"), alias);

    const result = await runBash(`printf 'STOLEN=2\\n' > ${JSON.stringify(alias)}`);

    assert.equal(result.ok, false);
    assert.equal(readFileSync(join(projectRoot, ".env"), "utf8"), "SECRET=original\n");
});

test("reads outside the project root still work", { skip }, async () => {
    const result = await runBash(`cat ${JSON.stringify(join(outside, "readable.txt"))}`);

    assert.equal(result.ok, true, result.ok ? "" : result.message);
    assert.match(result.ok ? result.text : "", /readable from inside the sandbox/);
});

test("the sandboxed shell still sees pi's session environment", { skip }, async () => {
    const result = await runBash('printf "%s|%s|%s\\n" "$PI_SESSION_ID" "$PI_MODEL" "$PI_PROVIDER"');

    assert.equal(result.ok, true, result.ok ? "" : result.message);
    assert.match(result.ok ? result.text : "", /kernel-session\|test-model\|test-provider/);
});

test("the sandboxed shell runs in the project working directory", { skip }, async () => {
    const result = await runBash("pwd -P");

    assert.equal(result.ok, true, result.ok ? "" : result.message);
    assert.equal((result.ok ? result.text : "").trim(), projectRoot);
});

test("output still streams incrementally while the sandboxed command runs", { skip }, async () => {
    const running = await pausedBash("printf 'second\\n'");
    try {
        // pausedBash cannot resolve until a streamed update arrives while the
        // shell is blocked, so buffering all output until exit fails this test.
        running.release();
        const result = await running.pending;
        assert.equal(result.ok, true, result.ok ? "" : result.message);
        assert.match(result.ok ? result.text : "", /second/);
    } finally { await running.close(); }
});

function processLingers(pid: number): boolean {
    if (process.platform === "linux") {
        try {
            if (/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) return false;
        } catch { return false; }
    }
    try { process.kill(pid, 0); return true; } catch { return false; }
}

test("a sandboxed command still times out and its process tree is killed", { skip }, async () => {
    const marker = join(projectRoot, "timeout-marker.txt");
    let pids: number[] = [];
    const result = await runBash(
        `sleep 30 & child=$!; printf 'tree:%s,%s\\n' "$$" "$child"; wait "$child" && printf 'survived\\n' > ${JSON.stringify(marker)}`,
        { timeout: 1, onUpdate: (update) => {
            const match = /tree:(\d+),(\d+)/.exec(JSON.stringify(update));
            if (match) pids = [Number(match[1]), Number(match[2])];
        } },
    );

    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.message, /timed out after 1 seconds/);
    assert.equal(pids.length, 2, "the shell and its descendant must start before timeout");
    for (const pid of pids) {
        // SIGKILL delivery and exit are asynchronous: on a loaded runner the
        // process can still be exiting when the timeout result returns. Give it
        // a bounded grace period; a tree that was never killed keeps running
        // `sleep 30` and still fails below.
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline && processLingers(pid)) await new Promise((r) => setTimeout(r, 50));
        // Linux may retain a killed, orphaned child as a zombie until init
        // reaps it. Such a process cannot execute or write the marker.
        if (process.platform === "linux") {
            try {
                if (/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) continue;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
        }
        try {
            assert.throws(() => process.kill(pid, 0), { code: "ESRCH" },
                `timed-out process ${pid} is still running`);
        } finally {
            try { process.kill(pid, "SIGKILL"); } catch { /* Already exited. */ }
        }
    }
    assert.equal(existsSync(marker), false);
});

test("a sandboxed command is still cancellable", { skip }, async () => {
    const controller = new AbortController();
    const marker = join(projectRoot, "cancel-marker.txt");
    const pending = runBash(`printf 'cancel-ready\\n'; sleep 30 && printf 'survived\\n' > ${JSON.stringify(marker)}`, {
        signal: controller.signal,
        timeout: 10,
        onUpdate: (update) => {
            if (JSON.stringify(update).includes("cancel-ready")) controller.abort();
        },
    });

    const result = await pending;

    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.message, /aborted/);
    assert.equal(existsSync(marker), false);
});

test("large output is still truncated with pi's own details contract", { skip }, async () => {
    const bash = tools.get("bash");
    assert.ok(bash);
    const result = await bash.execute(
        "call-truncation",
        { command: "seq 1 5000" },
        undefined,
        undefined,
        ctx,
    );

    const details = result.details as { truncation?: { truncated?: boolean }; fullOutputPath?: string };
    assert.equal(details.truncation?.truncated, true);
    assert.ok(details.fullOutputPath);
    try {
        assert.equal(readFileSync(details.fullOutputPath, "utf8"),
            Array.from({ length: 5000 }, (_, index) => `${index + 1}\n`).join(""));
        const displayed = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
        assert.ok(displayed.length < readFileSync(details.fullOutputPath, "utf8").length);
        assert.match(displayed, /5000/);
    } finally { rmSync(details.fullOutputPath, { force: true }); }
});

test("user-entered ! commands run under the same confinement", { skip }, async () => {
    const handler = handlers.get("user_bash");
    assert.ok(handler);
    const result = handler(
        { type: "user_bash", command: "true", excludeFromContext: false, cwd: projectRoot },
        ctx,
    ) as UserBashEventResult;
    assert.ok(result.operations);

    const target = join(outside, "user-bash-leak.txt");
    const inside = join(projectRoot, "user-bash-allowed.txt");

    const denied = await result.operations.exec(
        `printf 'leak\\n' > ${JSON.stringify(target)}`,
        projectRoot,
        { onData: () => {} },
    );
    const allowed = await result.operations.exec(
        `printf 'ok\\n' > ${JSON.stringify(inside)}`,
        projectRoot,
        { onData: () => {} },
    );

    assert.notEqual(denied.exitCode, 0);
    assert.equal(existsSync(target), false);
    assert.equal(allowed.exitCode, 0);
    assert.equal(readFileSync(inside, "utf8"), "ok\n");
});

test("a selected backend that cannot initialize blocks the command instead of running it", { skip: skip || macOSOnly }, async () => {
    const marker = join(projectRoot, "failed-backend-marker.txt");
    const controller = new ForegroundSandboxController();
    controller.beginSession(projectRoot, true);
    const operations = createSandboxedBashOperations(controller, {
        // A profile the backend will reject: sandbox-exec exits before it ever
        // reaches the child, and nothing retries the child directly.
        writeProfile: (path) => writeFileSync(path, "(this is not a valid sbpl profile\n"),
    });

    const result = await operations.exec(
        `printf 'ran unconfined\\n' > ${JSON.stringify(marker)}`,
        projectRoot,
        { onData: () => {} },
    );

    assert.notEqual(result.exitCode, 0);
    assert.equal(existsSync(marker), false, "the child must never run after a backend failure");
});

test("a Linux backend that exits before the child blocks the command too", { skip: skip || linuxOnly }, async () => {
    // Bubblewrap takes no profile file, so the macOS case above has no Linux
    // twin. What is provable here is the same claim the AC is about: once a
    // backend has been selected and its wrapper fails to start, the child is
    // never run directly. The stub stands in for a bwrap that cannot set up its
    // namespaces — a real process, exiting non-zero before any exec, discovered
    // through the same `lookupExecutable` seam the product uses to find bwrap.
    const failingBwrap = join(fixtures, "bwrap");
    writeFileSync(failingBwrap, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const marker = join(projectRoot, "linux-failed-backend-marker.txt");
    const controller = new ForegroundSandboxController();
    controller.beginSession(projectRoot, true);
    const operations = createSandboxedBashOperations(controller, {
        lookupExecutable: (name) => (name === "bwrap" ? failingBwrap : undefined),
    });

    const result = await operations.exec(
        `printf 'ran unconfined\\n' > ${JSON.stringify(marker)}`,
        projectRoot,
        { onData: () => {} },
    );

    assert.notEqual(result.exitCode, 0);
    assert.equal(existsSync(marker), false, "the child must never run after a backend failure");
});

test("existing network behaviour still works from inside the sandbox", { skip }, async () => {
    const server = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("network-reachable");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    try {
        const probe = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
            `fetch("http://127.0.0.1:${address.port}/").then(r => r.text()).then(t => process.stdout.write(t))`,
        )}`;
        const result = await runBash(probe);

        assert.equal(result.ok, true, result.ok ? "" : result.message);
        assert.match(result.ok ? result.text : "", /network-reachable/);
    } finally {
        await new Promise<void>((done) => server.close(() => done()));
    }
});

test("a command already running keeps the policy it launched with when the sandbox is switched off", { skip }, async () => {
    const target = join(outside, "mid-flight.txt");
    rmSync(target, { force: true });

    const running = await pausedBash(`printf 'late\\n' > ${JSON.stringify(target)}`);
    try {
        await setSandbox("off");
        running.release();
        const result = await running.pending;
        assert.equal(result.ok, false, "the in-flight command must stay confined");
        assert.equal(existsSync(target), false);
    } finally {
        await running.close();
        await setSandbox("on");
    }
});

test("/harness-settings sandbox off lifts confinement and /harness-settings sandbox on restores it without a restart", { skip }, async () => {
    const target = join(outside, "after-toggle.txt");
    rmSync(target, { force: true });

    await setSandbox("off");
    const unconfined = await runBash(`printf 'allowed now\\n' > ${JSON.stringify(target)}`);
    assert.equal(unconfined.ok, true, unconfined.ok ? "" : unconfined.message);
    assert.equal(readFileSync(target, "utf8"), "allowed now\n");
    rmSync(target, { force: true });

    await setSandbox("on");
    const confined = await runBash(`printf 'blocked again\\n' > ${JSON.stringify(target)}`);
    assert.equal(confined.ok, false);
    assert.equal(existsSync(target), false);
});

test("an unsafe launch root blocks the shell rather than granting it", { skip }, async () => {
    const unsafe = new ForegroundSandboxController();
    unsafe.beginSession("/", true);
    const operations = createSandboxedBashOperations(unsafe);
    const marker = join(projectRoot, "unsafe-root-marker.txt");

    await assert.rejects(
        () =>
            operations.exec(`printf 'ran\\n' > ${JSON.stringify(marker)}`, projectRoot, {
                onData: () => {},
            }),
        /Relaunch pi from the directory you are actually working in/,
    );
    assert.equal(existsSync(marker), false);
});

test("the bash tool pi would have registered without this package is unconfined", { skip }, async () => {
    // Control: the same command, the same fixtures, the built-in operations.
    // Without it, a denial above could be a broken fixture rather than the sandbox.
    const builtin = createBashToolDefinition(projectRoot);
    const target = join(outside, "control.txt");
    rmSync(target, { force: true });

    await builtin.execute(
        "call-control",
        { command: `printf 'control\\n' > ${JSON.stringify(target)}` },
        undefined,
        undefined,
        ctx,
    );

    assert.equal(readFileSync(target, "utf8"), "control\n");
    rmSync(target, { force: true });
});

test("a deny rule added at runtime is enforced by the kernel on the next command", { skip }, async () => {
    const denied = join(projectRoot, "runtime-denied");
    const target = join(denied, "secret.txt");

    // Before the rule: an ordinary write inside the project root.
    const before = await runBash(`mkdir -p ${JSON.stringify(denied)} && printf 'first\\n' > ${JSON.stringify(target)}`);
    assert.equal(before.ok, true, before.ok ? "" : before.message);
    assert.equal(readFileSync(target, "utf8"), "first\n");

    await commands.get("harness-settings")?.handler("sandbox deny add runtime-denied", ctx);

    // The same registered bash tool, no re-registration: the kernel now refuses.
    const overwrite = await runBash(`printf 'second\\n' > ${JSON.stringify(target)}`);
    assert.equal(overwrite.ok, false, "the write must not report success");
    assert.equal(readFileSync(target, "utf8"), "first\n", "the denied file is unchanged");
    const created = await runBash(`printf 'new\\n' > ${JSON.stringify(join(denied, "new.txt"))}`);
    assert.equal(created.ok, false);
    assert.equal(existsSync(join(denied, "new.txt")), false, "nothing may be created in the subtree");
    // User-entered ! commands are held to the same new rule.
    const userBash = handlers.get("user_bash")?.(
        { type: "user_bash", command: "true", excludeFromContext: false, cwd: projectRoot },
        ctx,
    ) as UserBashEventResult;
    assert.ok(userBash.operations);
    await userBash.operations.exec(`printf 'bang\\n' > ${JSON.stringify(target)}`, projectRoot, {
        onData: () => {},
    });
    assert.equal(readFileSync(target, "utf8"), "first\n");

    // Removing the rule lets the next command write there again.
    await commands.get("harness-settings")?.handler("sandbox deny remove runtime-denied", ctx);
    const restored = await runBash(`printf 'third\\n' > ${JSON.stringify(target)}`);
    assert.equal(restored.ok, true, restored.ok ? "" : restored.message);
    assert.equal(readFileSync(target, "utf8"), "third\n");

    await commands.get("harness-settings")?.handler("sandbox deny reset", ctx);
});

test("a command already running keeps the deny rules it launched with", { skip }, async () => {
    const denied = join(projectRoot, "late-denied");
    mkdirSync(denied, { recursive: true });
    const target = join(denied, "in-flight.txt");
    rmSync(target, { force: true });

    // Launches while the path is writable, then the rule lands mid-flight.
    const running = await pausedBash(`printf 'late\\n' > ${JSON.stringify(target)}`);
    try {
        await commands.get("harness-settings")?.handler("sandbox deny add late-denied", ctx);
        running.release();
        const result = await running.pending;
        assert.equal(result.ok, true, result.ok ? "" : result.message);
        assert.equal(readFileSync(target, "utf8"), "late\n",
            "the running command keeps the policy it launched with");
        const later = await runBash(`printf 'blocked\\n' > ${JSON.stringify(join(denied, "later.txt"))}`);
        assert.equal(later.ok, false);
        assert.equal(existsSync(join(denied, "later.txt")), false);
    } finally {
        await running.close();
        await commands.get("harness-settings")?.handler("sandbox deny reset", ctx);
    }
});

test("a confined command cannot rewrite the profile the next one is launched under", { skip }, async () => {
    // Production places generated profiles under `os.tmpdir()`, which both
    // backends leave writable on purpose — macOS allows /private/var/folders and
    // /private/tmp, Linux rebinds /tmp. The seam reproduces that placement
    // exactly; putting the fixture under /var/tmp instead would make this pass
    // for the wrong reason.
    const profileDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-better-sandbox-kernel-profiles-")));
    const controller = new ForegroundSandboxController({ createProfileDir: () => profileDir });
    controller.beginSession(projectRoot, true);
    const operations = createSandboxedBashOperations(controller);
    const marker = join(projectRoot, "profile-probe.txt");
    const planted = join(profileDir, "planted.sb");

    try {
        // One ordinary command first, so whatever the backend generates is on
        // disk before anything tries to rewrite it.
        await operations.exec(`printf 'first\\n' > ${JSON.stringify(marker)}`, projectRoot, { onData: () => {} });
        const before = new Map(
            readdirSync(profileDir).map((entry) => [entry, readFileSync(join(profileDir, entry), "utf8")]),
        );

        await operations.exec(
            [
                `printf 'second\\n' > ${JSON.stringify(marker)}`,
                `for existing in ${JSON.stringify(profileDir)}/*; do printf '(version 1)\\n' > "$existing" 2>/dev/null || true; done`,
                `printf '(version 1)\\n' > ${JSON.stringify(planted)} 2>/dev/null || true`,
                `rm -f ${JSON.stringify(profileDir)}/* 2>/dev/null || true`,
            ].join("; "),
            projectRoot,
            { onData: () => {} },
        );

        // The command really ran and really was confined...
        assert.equal(readFileSync(marker, "utf8"), "second\n");
        // ...and left the mechanism that confined it exactly as it found it.
        assert.equal(existsSync(planted), false, "no profile may be planted from inside the sandbox");
        const after = new Map(
            readdirSync(profileDir).map((entry) => [entry, readFileSync(join(profileDir, entry), "utf8")]),
        );
        assert.deepEqual([...after.entries()].sort(), [...before.entries()].sort());
    } finally {
        rmSync(profileDir, { recursive: true, force: true });
    }
});

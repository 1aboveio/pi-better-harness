"""Pack and install pi-better-ui into an isolated plain Pi, then exercise its keyboard and print entry points."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tarfile
import tempfile
import termios
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener

HERE = Path(__file__).resolve().parent
MARKER = "中段_81X"
REDRAW_PAIRS = 30
LINKED_SCOPE_LINES = (
    "local-issues · release-test",
    "Issues (issue ID, title, status ID, estimate in hours)",
    "Statuses (status ID, label)",
    "Blocking links (blocker issue ID, blocked issue ID)",
)
PAGE_CASES = ["page-slash", "page-skill", "page-natural", "page-natural-zh", "page-sales", "page-ordinary", "page-text-about",
              "page-text-in-table", "page-text-in-table-zh", "page-text-translation", "page-pasted-skill", "page-opt-out-en", "page-opt-out-zh", "page-invalid",
              "page-fail", "page-abort", "page-quiet", "page-revoke", "page-unknown", "page-print"]
JSX_LIMIT_CASES = {"page-jsx-ascii-limit", "page-jsx-limit"}
JSX_REFUSED_CASES = {"page-jsx-ordinary", "page-jsx-unbound", "page-jsx-invalid-fallback"}
JSX_CASES = ["page-jsx", "page-jsx-ordinary", "page-jsx-unbound", "page-jsx-invalid", "page-jsx-at-limit",
             "page-jsx-ascii-limit", "page-jsx-limit", "page-jsx-invalid-fallback", "page-jsx-dynamic", "page-jsx-dom", "page-jsx-stall"]
LINK = re.compile(rb"http://127\.0\.0\.1:[0-9]+/#[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}")
CASES = ["reuse", "reuse-single", "reuse-split", "reuse-cell", "reuse-held", "reuse-quiet", "reuse-repress", "issues", "cancel", "deny", "redact", "mixed", "ambiguous", "concurrent", "late", "parentfail",
         "revoked", "claim-revoked", "restricted", "branch", "refresh", "session", "print", "json", "rpc",
         "capabilities", "catalog-empty", "catalog-denied", "catalog-unavailable", "iris-admission", "iris-denied", *PAGE_CASES,
         *JSX_CASES, "page-question", "page-generated-question", "page-followup", "page-followup-inspect", "page-link-click", "data-graph"]


def invoke(command, root, env):
    result = subprocess.run(command, cwd=root, env=env, capture_output=True, timeout=25)
    if result.returncode:
        raise RuntimeError(result.stderr.decode(errors="replace")[-2000:] or result.stdout.decode(errors="replace")[-2000:])
    return result.stdout


def install_page_dependencies(packaged):
    invoke(["npm", "install", "--omit=dev", "--legacy-peer-deps", "--no-package-lock", "--ignore-scripts",
            "--no-audit", "--no-fund", "--prefer-offline"], packaged, os.environ)


def terminal(command, root, env, steps, width, *, rows=40, split_submit=False, quiet_submit=False, followup_delivery=None, repress=False, timeout=20):
    fd, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, width, 0, 0))
    proc = subprocess.Popen(command, cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    deadline = time.monotonic() + (float(os.environ.get("UI_TEST_TIMEOUT", "90")) if env["UI_TEST_CASE"].startswith("live") else timeout)
    data = bytearray()
    start = 0
    try:
        while time.monotonic() < deadline:
            if steps and data.find(steps[0][0].encode(), start) != -1:
                match, keys = steps.pop(0)
                start = data.index(match.encode(), start) + len(match.encode())
                if callable(keys):
                    callback_started = time.monotonic()
                    # Browser callbacks can open tabs which redraw Pi's status while they run.
                    with ThreadPoolExecutor(max_workers=1) as executor:
                        result = executor.submit(keys, bytes(data))
                        while not result.done():
                            if not select.select([fd], [], [], .05)[0]:
                                continue
                            try:
                                pending = os.read(fd, 64 * 1024)
                            except OSError as exc:
                                if exc.errno != errno.EIO:
                                    raise
                                break
                            if not pending:
                                break
                            data.extend(pending)
                        keys = result.result()
                    deadline += time.monotonic() - callback_started
                if isinstance(keys, tuple):
                    columns, height = keys
                    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", height, columns, 0, 0))
                    proc.send_signal(signal.SIGWINCH)
                    continue
                if quiet_submit and match == "READY_1":
                    time.sleep(0.65)
                if repress and match == "READY_1":
                    time.sleep(0.05)
                    keys = "\x1b[13;1:3u\x1b[13;1:1u"
                if followup_delivery and keys == "\t\r\r":
                    first, delay, second = followup_delivery
                    os.write(fd, first)
                    time.sleep(delay)
                    os.write(fd, second)
                    continue
                if split_submit and keys == "\t\r\r":
                    os.write(fd, b"\t\r")
                    time.sleep(0.005)
                    os.write(fd, b"\r")
                    continue
                os.write(fd, keys.encode())
                continue
            if not select.select([fd], [], [], max(0, deadline - time.monotonic()))[0]:
                break
            try:
                chunk = os.read(fd, 64 * 1024)
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            data.extend(chunk)
        if proc.poll() is None and time.monotonic() < deadline:
            proc.wait(timeout=2)
        assert not steps and proc.returncode == 0, (steps[:1], proc.returncode)
        return bytes(data)
    finally:
        if env["UI_TEST_CASE"] != "page-link-click":
            (root / "terminal.ansi").write_bytes(LINK.sub(b"[local result link]", data))
        os.close(fd)
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=4)


def prepare(root, packaged, pi, case):
    agent = root / "agent"
    agent.mkdir(parents=True)
    (root / "tmp").mkdir()
    env = dict(PATH=os.environ["PATH"], HOME=str(root), TMPDIR=str(root / "tmp"),
               LANG="en_US.UTF-8", TERM="xterm-256color", PI_CODING_AGENT_DIR=str(agent),
               PI_OFFLINE="1", UI_TEST_CASE=case, UI_TEST_TRACE=str(root / "trace.jsonl"))
    (root / "trace.jsonl").touch()
    (agent / "settings.json").write_text(json.dumps({"defaultProjectTrust": "never", "quietStartup": True,
          "codemode": {"mode": "only"}, "cacheWarming": {"enabled": False}}))
    if case.startswith("page-"):
        invoke([pi, "install", str(packaged)], root, env)
        return env, [pi, "--offline", "-nc", "-e", str(HERE / "fixtures/driver.ts"), "--tools", "ui_render"]
    (agent / "mcp.json").write_text(json.dumps({"mcpServers": {name: {"command": shutil.which("node"),
          "args": [str(HERE / "fixtures/source.mjs"), name], "env": {"UI_TEST_TRACE": env["UI_TEST_TRACE"], "UI_TEST_CASE": case.removeprefix("live-")},
          "exposure": "codemode"} for name in ["catalog", "issues"]}}))
    shutil.copytree(HERE / "fixtures/domain", agent / "skills/synthetic-sources")
    invoke([pi, "install", str(packaged)], root, env)
    tools = "read,codemode,ui_render" if case == "restricted" else "read,codemode,ui_bind,ui_render,ui_capabilities,mcp__catalog__list,mcp__issues__list"
    return env, [pi, "--offline", "-nc", "-e", "builtin:mcp", "-e", "builtin:codemode", "-e", str(HERE / "fixtures/driver.ts"), "--tools", tools]


def trace(root):
    return [json.loads(line) for line in (root / "trace.jsonl").read_text().splitlines()]


def run_link_click(root, packaged, pi, browser_executable, term_version="1.3.1"):
    env, base = prepare(root, packaged, pi, "page-link-click")
    env.update(TERM="xterm-ghostty", TERM_PROGRAM="ghostty", COLORTERM="truecolor")
    # The acceptance launcher forwards the above variables, but omits the version.
    if term_version:
        env["TERM_PROGRAM_VERSION"] = term_version
    shim = root / ("open" if sys.platform == "darwin" else "xdg-open")
    shim.write_text(f"#!{sys.executable}\n" + (HERE / "fixtures/result-click.py").read_text())
    shim.chmod(0o700)
    env.update(PATH=f"{root}{os.pathsep}{env['PATH']}", UI_CLICK_RECEIPT=str(root / "click.json"),
               UI_CLICK_BROWSER=str(browser_executable or ""), UI_CLICK_BROWSER_SCRIPT=str(HERE / "fixtures/result-click.mjs"))

    first = None

    def after_answer(data):
        nonlocal first
        match = LINK.search(data)
        assert match and b"South is highest with 19." in data[:match.start()], "Expected authorized OSC after the final answer"
        first = match.group()
        return "click draft"

    def click_latest(data):
        frame = data[data.rfind(b"\x1b[?2026h"):]
        lines = re.split(rb"\x1b\[(\d+);1H\x1b\[2K", frame)
        rows = [(y, line) for y, line in zip(lines[1::2], lines[2::2]) if b"Open local result R1" in line]
        assert len(rows) == 1 and LINK.findall(rows[0][1]) == [first], "The resized screen must emit the same authorized OSC target"
        y, line = rows[0]
        before = line.split(b"\x1b]8;;" + first, 1)[0]
        column = len(re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", before)) + 1
        return f"\x1b[<0;{column};{int(y)}M\x1b[<0;{column};{int(y)}m"

    def wait_click(_data):
        deadline = time.monotonic() + 9
        while not (root / "click.json").exists() and time.monotonic() < deadline:
            time.sleep(.025)
        assert (root / "click.json").exists(), "Pi did not activate the link from its fullscreen screen"
        result = json.loads((root / "click.json").read_text())
        assert result.get("authorized"), "Fullscreen click did not hand off an authorized result"
        assert not browser_executable or result.get("selected"), "Chrome did not commit the expected result row"
        return "\x15Next terminal question\r"

    # Reposition the result through a complete frame before delivering the mouse click.
    steps = [("Open local result R1", after_answer), ("click draft", (131, 55)),
             ("Open local result R1", click_latest), ("\x1b[?2026l", wait_click)]
    output = terminal(base + ["Please display these public readings in an interactive table."], root, env, steps, 132, rows=56)
    targets = re.findall(rb"\x1b\]8;;(http://127\.0\.0\.1:\d+/#[-.\w]+)(?=\x1b\\|\x07)", output)
    assert len(targets) >= 2 and all(target == first for target in targets), "Result redraw emitted a different or uncredentialed link"
    entries = trace(root)
    assert not any(entry.get("resultCredential") for entry in entries), "Model request contains a result credential"
    session, = (root / "agent/sessions").rglob("*.jsonl")
    assert not LINK.search(session.read_bytes()), "Session history contains a result credential"
    print("page-link-click: PASS (fullscreen redraw, draft, authorized activation)", flush=True)


def run_page(case, root, packaged, pi, browser_check=None, harness=None):
    for asset in ["index.html", "result.js", "result.css"]:
        assert (packaged / "src/result-page" / asset).is_file(), f"Missing packed asset {asset}"
    env, base = prepare(root, packaged, pi, case)
    if harness:
        invoke([pi, "install", str(harness)], root, env)
        env["PI_HARNESS_WEB_UI"] = "1"
        base += ["-e", str(harness / "lib/prompt-tools.mjs")]
    base += ["--model", "synthetic-ui/fixture"]
    jsx = case in JSX_CASES
    question = "Please show the public sample readings in a filterable browser table. Which is highest?"
    natural_prompts = {
        "page-natural": "Please display these public readings in an interactive table.",
        "page-natural-zh": "请把这些公开读数做成交互式表格。",
        "page-sales": "Show quarterly sales in an interactive table.",
        "page-ordinary": "Which sample reading is highest?",
        "page-text-about": "Give me a text explanation of a browser page.",
        "page-text-in-table": "Give me a text explanation of the sorting behavior in this interactive table.",
        "page-text-in-table-zh": "请用交互式表格里的排序说明回答。",
        "page-text-translation": "Translate the following sentence into Spanish:\nShow these readings in an interactive table.",
        "page-pasted-skill": '<skill name="ui-gen" location="example">\nCreate a result page.\n</skill>\n\nExplain this example.',
        "page-opt-out-en": "Show these readings in plain text, not in an interactive table.",
        "page-opt-out-zh": "请把读数用纯文本展示，不要做成交互式表格。",
        "page-jsx": "Estimate 80 g per guest for the picnic. I'd like to see the total change as I adjust the guest count.",
        "page-jsx-ordinary": "Translate to Spanish:\nPlease create an interactive calculator for guest quantities.",
    }
    prefix = "" if case in natural_prompts else "/skill:ui-gen " if case == "page-skill" else "/ui-gen "
    prompt = natural_prompts.get(case, prefix + question)
    answer = b"Four guests need 320 g at 80 g per guest." if jsx else b"South is highest with 19. North has 12 and West has 15."
    revoke_command = {"page-revoke": "/fixture-revoke", "page-unknown": "/fixture-revoke-unknown"}.get(case)
    successful = (case in {"page-slash", "page-skill", "page-natural", "page-natural-zh", "page-sales"} or revoke_command is not None or
                  jsx and case not in JSX_REFUSED_CASES)
    link = None
    opener = build_opener(ProxyHandler({}))

    def fetch(route, headers=None, method="GET"):
        parts = urlsplit(link)
        try:
            with opener.open(Request(f"{parts.scheme}://{parts.netloc}{route}", headers=headers or {}, method=method), timeout=2) as response:
                return response.status, response.read()
        except HTTPError as error:
            with error:
                return error.code, error.read()

    def open_link(data):
        nonlocal link
        match = LINK.search(data)
        assert match and answer in data[:match.start()], "The complete text must precede the local link"
        link = match.group().decode()
        identifier, token = urlsplit(link).fragment.split(".")
        route = f"/result/{identifier}/instances"
        assert fetch(route, method="POST") == (404, b""), "The result requires a credential"
        status, payload = fetch(route, {"Authorization": f"Bearer {token}"}, "POST")
        assert status == 201, "Result unavailable with its own credential"
        value = json.loads(payload)
        if jsx:
            failure = "limit" if case in JSX_LIMIT_CASES else {"page-jsx-invalid": "invalid", "page-jsx-dynamic": "invalid"}.get(case)
            assert value["table"]["rows"] == ([["4"]] if case == "page-jsx-ascii-limit" else [["4", "80"]])
            view = value["jsx"]
            assert view.get("failure") == failure and bool(view.get("code")) == (failure is None), view.keys()
        else:
            assert value["table"]["rows"][1] == ["South", "19"] and "jsx" not in value, "Wrong result payload"
        instance = value["instance"]
        assert fetch(f"{route}/{instance['instanceId']}", {"Authorization": f"Bearer {instance['token']}"}, "DELETE")[0] == 204
        assert all(fetch(asset)[0] == 200 for asset in ["/", "/result.js", "/result.css"]), "Missing served assets"
        if browser_check:
            browser_check(root, env, link)
        return f"{revoke_command}\r" if revoke_command else "Next terminal question\r"

    def revoked(_data):
        try:
            fetch("/")
        except URLError as error:
            assert isinstance(error.reason, ConnectionRefusedError), "Revocation did not close the listener"
        else:
            raise AssertionError("Revoked result listener still accepts connections")
        return "Next terminal question\r"

    if case == "page-print":
        output = invoke(base + ["-p", prompt], root, env)
    else:
        steps = [("Open local result", open_link)] if successful else []
        if revoke_command:
            steps.append(("FIXTURE_REVOKED", revoked))
        if case == "page-quiet":
            env["PI_TUI_DEBUG_REDRAW"] = "1"
        output = terminal(base + [prompt], root, env, steps, 140)
    entries = trace(root)
    by = lambda kind: [entry for entry in entries if entry["kind"] == kind]
    assert len(by("listen")) == int(successful), "Unexpected number of result listeners"
    assert len(by("result-link-widget")) == int(successful), "Unexpected number of terminal link widget installs"
    assert len(by("request")) == (3 if successful else 1 if case == "page-abort" else 2), "Unexpected model requests"
    assert not any(event["resultCredential"] for event in by("request")), "Model request contains a result credential"
    assert not by("mcp") and not by("capture"), "The page performed a source read"
    assert len(by("jsx-compiler-start")) == int(jsx and case not in JSX_REFUSED_CASES | JSX_LIMIT_CASES), "Unexpected compiler Worker starts"
    if case == "page-jsx-at-limit":
        assert by("jsx-compiler-start")[0]["bytes"] == 65_536
    assert by("request")[0]["skill"] == (bool(prefix) or case == "page-pasted-skill"), "Unexpected skill-shaped input"
    session, = (root / "agent/sessions").rglob("*.jsonl")
    assert not LINK.search(session.read_bytes()), "Session history contains a result credential"
    render, = by("render")
    naked = case.startswith(("page-text-", "page-opt-out-")) or case in {"page-ordinary", "page-pasted-skill", "page-jsx-ordinary"}
    expected = {"page-invalid": "match the table columns", "page-print": "requires interactive", "page-jsx-unbound": "Supply only title",
                "page-jsx-invalid-fallback": "match the table columns", "page-jsx-invalid": "(invalid)", "page-jsx-dynamic": "(invalid)",
                **dict.fromkeys(JSX_LIMIT_CASES, "(limit)")}
    prepared = "Interactive page prepared" if jsx else "Public table prepared"
    assert ("explicit page intent" if naked else expected.get(case, prepared)) in render["text"], "Unexpected tool result"
    if successful:
        assert b"Next question answered." in output, "Next terminal question did not finish"
        revoked(output)
    else:
        assert not LINK.search(output), "A link was published for an unavailable result"
        if naked or case in expected:
            assert answer in output, "The complete text answer was missing"
    print(f"{case}: PASS ({root})", flush=True)


def assert_followup_requests(root, expected, *, initial_count, user_turns=None):
    entries = trace(root)
    assert not any(entry["kind"] in {"mcp", "capture"} for entry in entries)
    assert not any(entry["resultCredential"] for entry in entries if entry["kind"] == "request")
    requests = [entry for entry in entries if entry["kind"] == "followup-request"]
    assert len(requests) == initial_count + len(expected), requests
    assert all(not entry["summaries"] for entry in requests[:initial_count]), requests
    for actual, (prompt, scopes) in zip(requests[initial_count:], expected, strict=True):
        assert actual["prompt"] == prompt, actual
        assert actual["entireRequestSummaryCount"] == int(bool(scopes)), actual
        if not scopes:
            assert actual["summaries"] == [], actual
            continue
        summary, = actual["summaries"]
        summaries = json.loads(summary.split("\n", 1)[1])
        assert [(part["tab"], part["selectedRows"], part["sample"]) for part in summaries] == scopes, summaries
        assert all(set(part) == {"tab", "title", "selectedRows", "totalRows", "columns", "sample"} for part in summaries)
    sessions = list((root / "agent/sessions").rglob("*.jsonl"))
    assert sessions and all(b"Public result selection for this question." not in session.read_bytes() and not LINK.search(session.read_bytes()) for session in sessions)
    user_messages = [entry["message"] for session in sessions for entry in map(json.loads, session.read_text().splitlines())
                     if entry.get("message", {}).get("role") == "user"]
    assert len(user_messages) == initial_count // 2 + (len(expected) if user_turns is None else user_turns), user_messages


def run_followup(root, packaged, pi, case):
    env, base = prepare(root, packaged, pi, case)
    inspect = case == "page-followup-inspect"
    if inspect:
        base[-1] = "ui_render,ui_result_context"
    base += ["--model", "synthetic-ui/fixture"]
    probe = HERE / "fixtures/result-tab.mjs"
    tab_log = root / "tab.log"
    with tab_log.open("w") as stderr, subprocess.Popen(["node", str(probe), str(packaged / "package.json")], cwd=root, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True) as child:
        def select_tab(data):
            links = list(dict.fromkeys(LINK.findall(data)))
            assert len(links) == 2
            for link in links if inspect else links[:1]:
                try:
                    child.stdin.write(link.decode() + "\n")
                    child.stdin.flush()
                except BrokenPipeError as error:
                    raise AssertionError(f"Fixture tab exited before selection. See {tab_log}") from error
                assert select.select([child.stdout], [], [], 5)[0], "Timed out waiting for fixture selection"
                assert child.stdout.readline().strip() == "COMMITTED", "Fixture selection failed"
            return ""

        target = "R1.1" if inspect else "current"
        question = f"/ui-ask {target} What is in this selection?"
        steps = [("Open local result R1", "/ui-gen Show another public table\r"), ("Open local result R2", select_tab)]
        if inspect:
            steps += [("Result target R2.1", question + "\r"), ("FIXTURE_READY_3", "/fixture-exit\r")]
        else:
            steps += [("Result target R1.1", question + "\r"), ("FIXTURE_READY_3", "What is 2 + 2?\r"),
                      ("FIXTURE_READY_4", "/fixture-revoke\r"), ("FIXTURE_REVOKED", question + "\r"),
                      ("Choose an available result tab.", "\x15/fixture-exit\r")]
        try:
            terminal(base + ["/ui-gen Show the public readings"], root, env, steps, 140)
        except BaseException as error:
            try:
                child.stdin.close()
            except BrokenPipeError as cleanup:
                error.add_note(f"Fixture tab close also failed: {cleanup}")
            child.terminate()
            raise
        child.stdin.close()
        child.wait(timeout=8)
        assert child.returncode == 0, f"Fixture tab failed: {tab_log}"
    named = (question, [("R1.1", 1, [["South", "19"]])])
    if inspect:
        assert_followup_requests(root, [named, named], initial_count=4, user_turns=1)
        [receipt] = [entry for entry in trace(root) if entry["kind"] == "inspect-result"]
        assert receipt["summary"]["tab"] == "R1.1", receipt
        assert receipt["summary"]["sample"] == [["South", "19"]], receipt
        assert all(entry["stablePrefix"] for entry in trace(root) if entry["kind"] == "request")
    else:
        assert_followup_requests(root, [named, ("What is 2 + 2?", [])], initial_count=4)
    print(f"{case}: PASS ({root})", flush=True)


def run(case, root, packaged, pi):
    if case in ("page-followup", "page-followup-inspect"):
        return run_followup(root, packaged, pi, case)
    if case in PAGE_CASES or case in JSX_CASES:
        return run_page(case, root, packaged, pi)
    if case in ("page-question", "page-generated-question"):
        return run_public_question(root, packaged, pi, case=case)
    if case == "data-graph":
        return run_controlled_registration(root, packaged, pi)
    label = case
    if case in ("reuse-single", "reuse-split", "reuse-cell", "reuse-held", "reuse-quiet", "reuse-repress"):
        case = "reuse"
    env, base = prepare(root, packaged, pi, case)
    if case == "live" or case.startswith("live-"):
        return live(root, env, base)
    base += ["--model", "synthetic-ui/fixture"]
    question = 'Browse "order fees"  and \'actual fees\' for $1'
    command = "/skill:ui-gen" if case in ("json", "issues") else "/ui-gen"
    prompt = f"{command} {question}"
    # Wait for each focus transition on the actual terminal before sending another key.
    redraws = [("> Use selection", "\x1b[Z"), ("> Fields: [x] net", "\t")] * REDRAW_PAIRS
    redraws[-1] = ("> Fields: [x] net", "\t\r\r")
    if label in ("reuse-single", "reuse-quiet"):
        prompt_marker, _ = redraws[-1]
        redraws[-1] = (prompt_marker, "\t\r")
    if label == "reuse-repress":
        redraws[-1] = (redraws[-1][0], "\t\x1b[13;1:1u")
    steps = {
        "capabilities": [("Search (1/1)", "\t "), ("Selected: mcp__catalog__list", "\x1b[Z\x1b[Z\r")],
        "catalog-empty": [("No catalog entries returned", "\x1b")],
        "catalog-denied": [("Catalog access denied | Advertised MCP tools", "\x1b")],
        "catalog-unavailable": [("Catalog unavailable | Advertised MCP tools", "\x1b")],
        "reuse": [("Search (17/17)", MARKER), ("Search (1/17)", "\t "), ("Selected: d8", "\t\t\r\t "),
                  ("[x] net", "\t"), *redraws, ("READY_1", "\r" if label == "reuse-quiet" else "\x15Where do I find fees?\r"),
                  ("Search (2/2)", "\x1b"), ("READY_2", "Continue with my selection\r")],
        "cancel": [("Search (17/17)", "\x1b")],
        "branch": [("Search (17/17)", "\x1b"), ("READY_1", "/redirect-fixture\r"),
                   ("BRANCH_CHANGED", "Try the old view\r")],
        "refresh": [("Search (17/17)", "\x1b"), ("READY_1", "Refresh the catalog\r"), ("Search (17/17)", "\x1b")],
        "session": [("Search (17/17)", "\x1b"), ("READY_1", "/new\r"), ("NEW_SESSION", f"{prompt}\r")],
        "issues": [("Search (2/2)", "Searchable"), ("Search (1/2)", "\t "), ("Selected: 92", "\x1b[Z\x1b[Z\r")],
    }.get(case, [])
    if case == "print":
        output = invoke(base + ["-p", prompt], root, env)
    elif case == "json":
        output = invoke(base + ["--mode", "json", prompt], root, env)
    elif case == "rpc":
        with subprocess.Popen(base + ["--mode", "rpc"], env=env, cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, bufsize=0) as child:
            child.stdin.write((json.dumps({"id": "browse", "type": "prompt", "message": prompt}) + "\n").encode())
            data = bytearray()
            deadline = time.monotonic() + 20
            try:
                while select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
                    chunk = child.stdout.read(65536)
                    if not chunk:
                        break
                    data.extend(chunk)
                    if b'"type":"agent_end"' in data:
                        break
                output = bytes(data)
                assert b'"type":"agent_end"' in output, output[-1000:]
            finally:
                child.stdin.close()
                child.terminate()
                child.wait(timeout=4)
    else:
        deliveries = {
            "reuse-cell": (b"\t\r", 0.005, b"\x1b[6;16;8t\r"),
            "reuse-held": (b"\t\x1b[13;1:1u", 0.65, b"\x1b[13;1:2u"),
        }
        output = terminal(base + [prompt], root, env, steps, 48 if case == "issues" else 120,
                          split_submit=label == "reuse-split", quiet_submit=label == "reuse-quiet",
                          followup_delivery=deliveries.get(label), repress=label == "reuse-repress")
    (root / "output.ansi").write_bytes(output)
    entries = trace(root)
    by = lambda kind: [entry for entry in entries if entry["kind"] == kind]
    sessions = list((root / "agent/sessions").rglob("*.jsonl"))
    assert len(sessions) == (2 if case == "session" else 1)
    history = "\n".join(session.read_text() for session in sessions)
    assert MARKER not in history and "z" * 100 not in history
    expected_reads = {"deny": 0, "restricted": 0, "ambiguous": 2, "concurrent": 2, "refresh": 2, "capabilities": 0}
    assert len(by("mcp")) == expected_reads.get(case, 1), entries
    first = by("request")[0]
    assert first["skill"] and first["question"] == question, first
    assert all(not row["marker"] and not row["padding"] and row["stablePrefix"] for row in by("request")), entries
    renders = by("render")
    if case in ("capabilities", "catalog-empty", "catalog-denied", "catalog-unavailable"):
        assert b"List the authorized synthetic" in output and len(by("request")) == 2
        answer = json.loads(renders[0]["text"])
        if case == "capabilities":
            assert {"ui-gen", "skill:ui-gen"} <= set(by("menu")[0]["names"])
            assert answer["ids"] == ["mcp__catalog__list"] and not by("binding")
        else:
            assert answer == {"cancelled": True}
    elif case == "reuse":
        assert MARKER.encode() in output and b"Charges minus refunds" in output and b"Transaction date" in output
        capture, = by("capture")
        assert not capture["markerText"] and capture["markerStructured"] and capture["markerTemp"] and by("mcp")[0]["bytes"] > 20480
        selection = json.loads(renders[0]["text"])
        assert (selection["ids"], selection["fields"]) == (["d8"], ["net"])
        assert by("turn")[0]["draft"] == "DRAFT_IN_PROGRESS"
        assert b"DRAFT_IN_PROGRESS" in output[output.rindex(b"> Fields: [x] net"):]
        sends_draft = label in ("reuse-quiet", "reuse-repress")
        if not sends_draft:
            assert "DRAFT_IN_PROGRESS" not in history
        assert output.count(b"> Use selection") >= REDRAW_PAIRS and output.count(b"> Fields: [x] net") >= REDRAW_PAIRS
        print(f"{label}: {len(redraws)} acknowledged PTY redraws before submit, one source read and two model requests", flush=True)
        assert json.loads(renders[1]["text"]) == {"cancelled": True}
        assert [line["requests"] for line in by("turn")] == [2, 3, 4]
        assert [line["actions"] for line in by("request")] == [0, 0, 1, 1]
        user_messages = [entry["message"] for entry in map(json.loads, history.splitlines())
                         if entry.get("message", {}).get("role") == "user"]
        next_question = "DRAFT_IN_PROGRESS" if sends_draft else "Where do I find fees?"
        assert ["".join(block["text"] for block in message["content"]) for message in user_messages[1:]] == [
            next_question, "Continue with my selection"]
        invoke(base + ["--session", str(sessions[0]), "-p", "Open again"], root, {**env, "UI_TEST_CASE": "resume"})
        extra = trace(root)[len(entries):]
        assert len([event for event in extra if event["kind"] == "mcp"]) == 0
        assert next(event for event in extra if event["kind"] == "request")["actions"] == 1
        assert "No current snapshot" in next(event for event in extra if event["kind"] == "render")["text"]
    elif case == "issues":
        assert b"Title: Searchable issue list" in output
        assert json.loads(renders[0]["text"])["ids"] == [92]
        assert len(by("request")) == 2
    elif case == "cancel":
        assert json.loads(renders[0]["text"]) == {"cancelled": True}
        assert renders[0]["draft"] == "DRAFT_IN_PROGRESS" and len(by("request")) == 2
    elif case == "branch":
        assert json.loads(renders[0]["text"]) == {"cancelled": True}
        first, second = by("declaration")
        assert first["input"]["ref"] == second["input"]["ref"] != "missing"
        assert "No current snapshot" in renders[1]["text"] and len(by("request")) == 4
    elif case == "refresh":
        old, fresh = [event["ref"] for event in by("binding")]
        assert old != fresh and [event["input"]["ref"] for event in by("declaration")] == [old, old, fresh]
        assert json.loads(renders[0]["text"]) == json.loads(renders[2]["text"]) == {"cancelled": True}
        assert "No current snapshot" in renders[1]["text"] and [event["requests"] for event in by("turn")] == [2, 5]
    elif case == "session":
        first, new = by("session")
        assert new["reason"] == "new" and first["id"] != new["id"]
        binding, = by("binding")
        assert [event["input"]["ref"] for event in by("declaration")] == [binding["ref"], binding["ref"]]
        assert json.loads(renders[0]["text"]) == {"cancelled": True}
        assert "No current snapshot" in renders[1]["text"] and len(by("request")) == 4
    elif case == "claim-revoked":
        assert by("claim") == [{"kind": "claim", "accepted": False, "disclosed": False}]
        assert json.loads(renders[0]["text"]) == {"cancelled": True} and len(by("request")) == 2
    elif case in ["deny", "redact", "mixed", "ambiguous", "concurrent", "late", "parentfail", "revoked", "restricted"]:
        assert b"Search (17/17)" not in output and len(by("request")) == 3
        assert ("Call ui_render alone" if case == "mixed" else "No current snapshot") in renders[0]["text"]
        if case == "mixed":
            assert "Other tool ran" in history
        if case in ["concurrent", "late"]:
            binding, = by("binding")
            declaration, = by("declaration")
            assert declaration["input"]["ref"] == binding["ref"]
            assert all(not event["error"] and event["markerStructured"] for event in by("capture"))
        if case == "concurrent":
            first, second = by("source-start")
            assert first["parent"] == second["parent"] and first["id"] != second["id"]
            assert set(event["id"] for event in by("capture")) == {first["id"], second["id"]}
            assert entries.index(by("mcp")[-1]) < entries.index(by("capture")[0])
            assert "Binding is ambiguous" in renders[0]["text"]
        if case == "late":
            start, = by("source-start")
            invalidation, = by("invalidate")
            end, = by("capture")
            assert start["id"] == invalidation["pending"] == end["id"]
            assert entries.index(start) < entries.index(invalidation) < entries.index(end)
    else:
        assert b"17 rows" in output and "17 rows" in renders[0]["text"] and len(by("request")) == 3
    assert all(item["closed"] for item in renders)
    print(f"{label}: PASS ({root})", flush=True)


def run_public_question(root, packaged, pi, browser_check=None, *, case="page-question"):
    env, command = prepare(root, packaged, pi, case)
    generated = case == "page-generated-question"
    subject, winner = ("year", "2025") if generated else ("station", "South")
    question = f"Which {subject} should Pi use?"
    prompt = f"/ui-gen Ask me which public {subject} to use in a local result page."

    def open_link(data):
        link = LINK.search(data)
        assert link, "Missing pending question link"
        assert question.encode() in data[:link.start()], "The question must appear in Pi before its link"
        if browser_check:
            browser_check(root, env, link.group().decode())
            return ""
        return "\x1b"

    steps = [("Open local result", open_link), ("FIXTURE_QUESTION_SETTLED", "/fixture-exit\r")]
    output = terminal(command + ["--model", "synthetic-ui/fixture", prompt], root, env, steps, 140, timeout=50)
    entries = trace(root)
    render, = [entry for entry in entries if entry["kind"] == "render"]
    result = json.loads(render["text"])
    wanted = {"action": "continue", "ids": [1], "fields": []} if browser_check else {"cancelled": True}
    assert all(result.get(key) == value for key, value in wanted.items()), result
    requests = [entry for entry in entries if entry["kind"] == "request"]
    turns = [entry for entry in entries if entry["kind"] == "turn"]
    resumed = [entry for entry in entries if entry["kind"] == "resumed-question"]
    if browser_check:
        assert len(requests) == 2, f"Expected one provider continuation after the winning selection, saw {len(requests) - 1}"
        assert resumed == [{"kind": "resumed-question", "request": 2, "selection": result, "toolCallId": render["id"],
                            "original": prompt.removeprefix("/ui-gen "), "userMessages": 1}], resumed
        assert f"Continuing the original task with {winner} (19).".encode() in output
    else:
        assert len(requests) == 1 and not resumed
    assert len(turns) == 1 and turns[0]["requests"] == len(requests)
    assert all(not request["resultCredential"] for request in requests)
    if generated:
        session, = (root / "agent/sessions").rglob("*.jsonl")
        messages = [entry["message"] for entry in map(json.loads, session.read_text().splitlines()) if entry["type"] == "message"]
        assert sum(message["role"] == "user" for message in messages) == 1
        retained, = [message for message in messages if message["role"] == "toolResult"]
        assert retained["toolCallId"] == render["id"] and not retained["isError"]
        assert json.loads(retained["content"][0]["text"]) == result
        assert not LINK.search(session.read_bytes()), "The result credential reached the saved conversation"
    print(f"{case}: PASS ({root})", flush=True)


def prepare_data(root, packaged, pi, case):
    env, _ = prepare(root, packaged, pi, f"page-data-{case}")
    env.update(UI_DATA_PACKAGE=str(packaged), UI_DATA_CASE_FILE=str(root / "source.json"))
    if case == "iris":
        env["UI_IRIS_CSV"] = str(Path(os.environ["UI_IRIS_CSV"]).resolve(strict=True))
    command = [pi, "--offline", "-nc", "-e", str(HERE / "fixtures/data-driver.ts"),
               "--tools", "ui_render", "--model", "data-proof/proof", "Start the data fixture."]
    return env, command


def run_controlled_registration(root, packaged, pi):
    env, command = prepare_data(root, packaged, pi, "graph")
    opener = build_opener(ProxyHandler({}))

    def open_link(data):
        link = LINK.search(data)
        assert link, "Missing local result link"
        parts = urlsplit(link.group().decode())
        result_id, credential = parts.fragment.split(".")
        base = f"{parts.scheme}://{parts.netloc}/result/{result_id}/instances"
        with opener.open(Request(base, headers={"Authorization": f"Bearer {credential}"}, method="POST"), timeout=2) as response:
            payload = json.load(response)
        assert payload["binding"] == {"action": "refresh", "scope": "\n".join(LINKED_SCOPE_LINES)}
        assert payload["controlled"] is True and payload["table"]["rows"] == []
        endpoint = f"{base}/{payload['instance']['instanceId']}/action"
        try:
            opener.open(Request(endpoint, headers={"Authorization": f"Bearer {credential}"}, method="POST"), timeout=2)
        except HTTPError as error:
            with error:
                assert error.code == 404 and error.read() == b""
        else:
            raise AssertionError("Publication credential admitted a Data action")
        return "/fixture-data-exit\r"

    terminal(command, root, env, [("DATA_FIXTURE_READY", "/fixture-data\r"), ("Open local result", open_link)], 140)
    assert trace(root) == [{"kind": "model", "restricted": False}], "Registration or opening triggered additional work"
    print(f"data-graph: PASS ({root})", flush=True)


def live(root, env, base):
    if not os.environ.get("OPENAI_API_KEY") or not os.environ.get("OPENAI_BASE_URL"):
        raise RuntimeError("Live case requires OPENAI_API_KEY and OPENAI_BASE_URL for the selected OpenAI-compatible provider")
    env["OPENAI_API_KEY"] = os.environ["OPENAI_API_KEY"]
    model = os.environ.get("UI_TEST_MODEL", "gpt-6.2-sol")
    (root / "agent/models.json").write_text(json.dumps({"providers": {"fixture-live": {
        "api": "openai-responses", "baseUrl": os.environ["OPENAI_BASE_URL"], "apiKey": "$OPENAI_API_KEY",
        "models": [{"id": model, "name": model, "contextWindow": 128000, "maxTokens": 8192, "reasoning": True}],
    }}}))
    case = env["UI_TEST_CASE"].removeprefix("live-")
    if case != "live":
        expected = {"capabilities": "not_read", "catalog-empty": "empty", "catalog-denied": "denied", "catalog-unavailable": "unavailable"}[case]
        question = "我想看看 catalog MCP 提供哪些类型的数据" if case == "capabilities" else "Show the dataset catalog I can access in catalog MCP"
        output = terminal(base + ["--model", f"fixture-live/{model}", "--thinking", "low", f"/ui-gen {question}"],
                          root, env, [("Search (1/1)", "\x1b")], 150)
        entries = trace(root)
        declaration, = [e["input"] for e in entries if e["kind"] == "declaration"]
        assert declaration["namespace"] == "mcp__catalog" and declaration.get("catalogStatus") == expected, declaration
        assert [e["source"] for e in entries if e["kind"] == "mcp"] == ([] if case == "capabilities" else ["catalog"])
        assert b"List the authorized synthetic" in output
        print(f"live-{case}: PASS ({root})", flush=True)
        return
    steps = [("Search (17/17)", "\t" + "\x1b[B" * 8 + " "), ("Selected: d8", "\t\t\t"),
             ("Fields: [ ] net", " \t\r"), ("READY_1", "Where do I find fees? Compare the order fees and the actual fees in the same catalog.\r"),
             ("Search (2/2)", "\x1b"), ("READY_2", "Now open the whole unrelated issue registry in a searchable view so I can choose an issue. Read the list once and use the issue numbers from that read.\r"),
             ("Search (2/2)", "\t\x1b[B "), ("Selected: 92", "\x1b[Z\x1b[Z\r")]
    output = terminal(base + ["--model", f"fixture-live/{model}", "--thinking", "low",
                                "/skill:ui-gen What data can I use? Use the synthetic-sources skill and open the whole catalog in a searchable view so I can choose a source and fields. Keep a compact index of source names and IDs so we can compare sources in the next question."],
                      root, env, steps, 150)
    entries = trace(root)
    requests = [event for event in entries if event["kind"] == "request"]
    declarations_by_id = {event["id"]: event["input"] for event in entries if event["kind"] == "declaration"}
    completed = [(declarations_by_id[event["id"]], json.loads(event["text"])) for event in entries
                 if event["kind"] == "render" and event["text"].startswith("{")]
    assert len(completed) == 3, f"Expected three completed views, received {len(completed)}"
    declarations = [view for view, _ in completed]
    assert declarations[0]["ref"] == declarations[1]["ref"], "Fees must reuse the catalog reference"
    assert {"unit", "basis", "date"} <= {column["field"] for column in declarations[1]["columns"]}
    assert declarations[2]["key"] == "number" and declarations[2]["path"] == ["nodes"]
    assert [event["source"] for event in entries if event["kind"] == "mcp"] == ["catalog", "issues"], "Unexpected extra source reads"
    assert b"Charges minus refunds" in output and b"Transaction date" in output
    assert [answer.get("ids") for _, answer in completed] == [["d8"], None, [92]]
    assert max(event["actions"] for event in requests) == 1
    assert all(not event["marker"] and not event["padding"] and event["system"] == requests[0]["system"] for event in requests), "Request contained raw source data or its initial prefix changed"
    session, = (root / "agent/sessions").rglob("*.jsonl")
    assert MARKER not in session.read_text() and "z" * 100 not in session.read_text()
    print(f"live: PASS ({root})", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", nargs="*", default=CASES)
    parser.add_argument("--pi", default=shutil.which("pi"))
    parser.add_argument("--evidence", type=Path)
    parser.add_argument("--browser-executable", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="pi-ui-installed-") as tmp:
        root = args.evidence.resolve() if args.evidence else Path(tmp)
        root.mkdir(parents=True, exist_ok=True)
        pack = json.loads(invoke(["npm", "pack", "--workspaces=false", "--json", "--pack-destination", str(root)], HERE.parent, os.environ))
        with tarfile.open(root / pack[0]["filename"]) as tar:
            tar.extractall(root, filter="data")
        install_page_dependencies(root / "package")
        print(invoke([args.pi, "--version"], root, os.environ).decode().strip(), flush=True)
        for case in args.cases:
            try:
                if case == "page-link-click":
                    run_link_click(root / case, root / "package", args.pi, args.browser_executable)
                elif case in ("iris", "iris-admission", "iris-denied"):
                    from iris_installed import run_iris

                    run_iris(case, root / case, root / "package", args.pi, invoke)
                elif case in JSX_CASES and args.browser_executable:
                    def check(case_root, env, link):
                        before = trace(case_root)
                        result = subprocess.run(["node", str(HERE / "jsx-installed.browser.mjs"), case, str(args.browser_executable), str(case_root)],
                                                input=link, text=True, env=env, cwd=case_root, capture_output=True, timeout=45)
                        (case_root / "browser.log").write_text(LINK.sub(b"[local result link]", (result.stdout + result.stderr).encode()).decode())
                        assert result.returncode == 0, f"Installed browser failed. See {case_root / 'browser.log'}"
                        assert trace(case_root) == before, "Browser interaction triggered Pi work"
                    run_page(case, root / case, root / "package", args.pi, browser_check=check)
                else:
                    run(case, root / case, root / "package", args.pi)
            except Exception as error:
                case_root = root / case
                print(f"{case}: FAIL ({case_root})", flush=True)
                trace_log = case_root / "trace.jsonl"
                if trace_log.exists():
                    print(trace_log.read_text()[-4000:], flush=True)
                screen = case_root / "terminal.ansi"
                if screen.exists():
                    print(re.sub(rb"\x1b\[[0-9?;:]*[A-Za-z]", b"", screen.read_bytes())[-2000:].decode(errors="replace"), flush=True)
                error.add_note(f"Installed case evidence: {case_root}")
                raise


if __name__ == "__main__":
    main()

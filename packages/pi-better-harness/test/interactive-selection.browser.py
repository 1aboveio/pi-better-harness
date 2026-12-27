"""Drive packaged local Conversation against installed Pi and two synthetic MCP sources."""
import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import pty
import re
import shutil
import signal
import struct
import subprocess
import tarfile
import tempfile
import termios
import time
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener

HARNESS = Path(__file__).resolve().parents[1]
ROOT = HARNESS.parents[1]
STANDALONE = HARNESS.parent / "pi-better-ui"
SPEC = importlib.util.spec_from_file_location("installed_ui", STANDALONE / "test/installed.py")
FIXTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FIXTURE)


def pack(package, dest):
    dest.mkdir()
    log = dest / "pack.log"
    result = subprocess.run(["npm", "pack", "--workspaces=false", "--json", "--pack-destination", str(dest)],
                            cwd=package, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=40)
    log.write_bytes(result.stderr)
    assert result.returncode == 0, f"npm pack failed: {log}"
    with tarfile.open(dest / json.loads(result.stdout)[0]["filename"]) as archive:
        archive.extractall(dest, filter="data")
    return dest / "package"


def until(check, label):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(.05)
    raise AssertionError(f"Timed out waiting for {label}")


def stop(proc):
    if proc.poll() is None:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=3)


def browser_environment(env, browser_tmp, executable):
    # Each case owns its browser socket and profile. Keep CI out of agent-browser's environment
    # so Chromium keeps its sandbox, and keep its temp path within the POSIX socket limit.
    browser_env = dict(env, TMPDIR=str(browser_tmp), AGENT_BROWSER_SOCKET_DIR=str(browser_tmp),
                       AGENT_BROWSER_PROFILE=str(browser_tmp / "profile"))
    browser_env["PLAYWRIGHT_BROWSERS_PATH"] = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / ".cache/ms-playwright"))
    browser_executable = executable or os.environ.get("AGENT_BROWSER_EXECUTABLE_PATH")
    if browser_executable:
        browser_env["AGENT_BROWSER_EXECUTABLE_PATH"] = browser_executable
    return browser_env


@contextmanager
def result_browser(root, env, executable, browser_tmp, *, init_script=None):
    (root / "browser.json").write_text("{}")
    browser_env = browser_environment(env, browser_tmp, executable)
    cli = ["agent-browser", "--config", str(root / "browser.json")]
    if init_script:
        cli.extend(["--init-script", str(init_script)])

    def browser(*args):
        try:
            result = subprocess.run([*cli, *args], cwd=root,
                                    env=browser_env, capture_output=True, text=True, timeout=20)
        except subprocess.TimeoutExpired:
            raise AssertionError(f"Result browser {args[0]} timed out after 20 seconds") from None
        if result.returncode:
            error = FIXTURE.LINK.sub(b"[local result link]", (result.stderr or result.stdout).encode()).decode()
            raise AssertionError(f"Result browser {args[0]} failed: {error}")
        return result.stdout.strip()

    try:
        yield browser
    except BaseException as error:
        try:
            browser("close", "--all")
        except Exception as cleanup:
            error.add_note(f"Browser cleanup failed: {cleanup}")
        raise
    else:
        browser("close", "--all")


def run_result_page(root, standalone, pi, executable, entry, browser_tmp, harness=None):
    def check(root, env, link):
        browser = stack.enter_context(result_browser(root, env, executable, browser_tmp))
        requests_before = FIXTURE.trace(root)
        browser("open", link)
        browser("wait", "--fn", "document.querySelector('#status').textContent !== 'Loading result…'")
        if browser("get", "text", "#status") != "3 of 3 rows":
            errors = FIXTURE.LINK.sub(b"[local result link]", browser("console").encode()).decode()
            resources = browser("eval", "performance.getEntriesByType('resource').map(r => [new URL(r.name).pathname, r.responseStatus])")
            raise AssertionError(f"Result page did not connect: {errors}\nResources: {resources}")
        browser("set", "viewport", "390", "844")
        assert browser("get", "text", "h1") == "Public readings"
        assert browser("eval", "document.documentElement.scrollWidth === innerWidth") == "true"
        assert browser("eval", "document.querySelector('tbody img') === null && document.querySelector('tbody').textContent.includes('<img src=x>')") == "true"
        assert browser("eval", "getComputedStyle(document.documentElement).getPropertyValue('--header').trim().length > 0") == "true"
        browser("fill", "#filter", "South")
        browser("press", "Enter")
        browser("wait", "--text", "1 of 3 rows")
        cells = json.loads(browser("eval", "Array.from(document.querySelectorAll('tbody tr:not([hidden]) td'), td => td.textContent)"))
        assert cells == ["South", "19"], cells
        browser("fill", "#filter", "unmatched")
        browser("wait", "--text", "0 of 3 rows")
        browser("find", "role", "button", "click", "--name", "Clear filter", "--exact")
        browser("wait", "--text", "3 of 3 rows")
        resources = json.loads(browser("eval", "performance.getEntriesByType('resource').map(r => new URL(r.name).pathname)"))
        assert sum(path.endswith("/instances") for path in resources) == 1, "Filtering fetched the result again"
        assert FIXTURE.trace(root) == requests_before, "The browser caused extra Pi work"
        browser("screenshot", str(root.parent / f"{root.name}.png"))

    with ExitStack() as stack:
        FIXTURE.run_page(entry, root, standalone, pi, browser_check=check, harness=harness)


def run_result_tabs(root, standalone, pi, executable, browser_tmp):
    env, command = FIXTURE.prepare(root, standalone, pi, "page-tabs")
    links = []
    labels = {}
    check_text = "This link is missing, expired, or no longer available."

    def open_tab(label, link):
        # A URL passed to tab new can return before Chrome creates the document context.
        browser("tab", "new", "--label", label)
        browser("open", link)

    def observe(count, tab, title, query, cell, version):
        browser("tab", tab)
        browser("wait", "--text", count)
        browser("wait", f"#status[data-selection-version='{version}']")
        assert browser("get", "text", "h1") == title
        actual = json.loads(browser("eval", "({value: document.querySelector('#filter').value})"))
        assert actual["value"] == query, (tab, actual)
        first_column = json.loads(browser("eval", "[...document.querySelectorAll('tbody tr:not([hidden])')].map(row => row.cells[0].textContent)"))
        assert first_column == cell, (tab, first_column)
        return browser("get", "text", "#instance-label")

    def capture(data, text):
        found = list(dict.fromkeys(FIXTURE.LINK.findall(data)))
        assert len(found) == len(links) + 1, "Expected a new terminal result destination"
        assert text.encode() in data[:data.rfind(found[-1])], "Result link arrived before its text answer"
        links.append(found[-1].decode())

    def first(data):
        capture(data, "South is highest with 19.")
        open_tab("first", links[0])
        browser("wait", "--text", "3 of 3 rows")
        browser("fill", "#filter", "South")
        browser("press", "Enter")
        labels["first"] = observe("1 of 3 rows", "first", "Public readings", "South", ["South"], 1)
        return "/ui-gen Show another public table\r"

    def second(data):
        capture(data, "Lima is highest with 24.")
        assert urlsplit(links[0]).netloc == urlsplit(links[1]).netloc, "The two results used different listeners"
        open_tab("second", links[1])
        browser("wait", "--text", "2 of 2 rows")
        browser("fill", "#filter", "Lima")
        browser("press", "Enter")
        labels["second"] = observe("1 of 2 rows", "second", "Public temperatures", "Lima", ["Lima"], 1)
        open_tab("copy", links[0])
        labels["copy"] = observe("3 of 3 rows", "copy", "Public readings", "", ["North", "South", "West <img src=x>"], 0)
        assert len(set(labels.values())) == 3
        browser("fill", "#filter", "North")
        browser("press", "Enter")
        observe("1 of 3 rows", "copy", "Public readings", "North", ["North"], 1)
        return "/ui-gen Show the invalid fixture table\r"

    def failed(data):
        assert len(set(FIXTURE.LINK.findall(data))) == 2
        assert all(label.encode() in data for label in labels.values()), "TUI did not identify every open instance"
        observe("1 of 3 rows", "first", "Public readings", "South", ["South"], 1)
        observe("1 of 2 rows", "second", "Public temperatures", "Lima", ["Lima"], 1)
        observe("1 of 3 rows", "copy", "Public readings", "North", ["North"], 1)
        browser("reload")
        refreshed = observe("3 of 3 rows", "copy", "Public readings", "", ["North", "South", "West <img src=x>"], 0)
        assert refreshed not in labels.values(), "Refresh reused an existing tab identity"
        observe("1 of 3 rows", "first", "Public readings", "South", ["South"], 1)
        browser("tab", "close", "copy")
        return f"/fixture-revoke-result {urlsplit(links[0]).fragment.split('.')[0]}\r"

    def revoked(_data):
        browser("tab", "first")
        browser("wait", "--text", check_text)
        assert browser("eval", "document.querySelector('tbody').childElementCount") == "0"
        observe("1 of 2 rows", "second", "Public temperatures", "Lima", ["Lima"], 1)
        return "/new\r"

    def new_session(_data):
        browser("tab", "second")
        browser("wait", "--text", check_text)
        assert browser("eval", "document.querySelector('tbody').childElementCount") == "0"
        parts = urlsplit(links[1])
        try:
            build_opener(ProxyHandler({})).open(f"{parts.scheme}://{parts.netloc}/", timeout=2).close()
        except URLError as error:
            assert isinstance(error.reason, ConnectionRefusedError), "Old listener was not released"
        else:
            raise AssertionError("Old listener still accepts connections")
        return "/fixture-exit\r"

    steps = [("Open local result R1", first), ("Open local result R2", second),
             ("Invalid fixture table answered.", failed), ("FIXTURE_SCOPED_REVOKED", revoked), ("FIXTURE_NEW_SESSION", new_session)]
    with result_browser(root, env, executable, browser_tmp) as browser:
        output = FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "Please display these public readings in an interactive table."],
                                  root, env, steps, 140, timeout=60)
    assert len(set(FIXTURE.LINK.findall(output))) == 2, "Failed publication emitted a link"
    trace = FIXTURE.trace(root)
    assert len([event for event in trace if event["kind"] == "listen"]) == 1
    requests = [event for event in trace if event["kind"] == "request"]
    assert len(requests) == 6 and all(not request["resultCredential"] for request in requests)
    assert not any(event["kind"] in {"mcp", "capture"} for event in trace)
    assert [(event["label"], event["rows"], event["version"]) for event in trace if event["kind"] == "selection"] == [
        (labels["first"], [1], 1), (labels["second"], [1], 1), (labels["copy"], [0], 1),
    ]
    print(f"result-tabs: PASS ({root})", flush=True)


def run_result_reconnect(root, standalone, pi, executable, browser_tmp):
    fixture = HARNESS / "test/fixtures/result-reconnect.js"

    def edit_filter(browser, value):
        browser("eval", f"(() => {{ const input = document.querySelector('#filter'); input.value = {json.dumps(value)}; "
                        "input.dispatchEvent(new Event('input', { bubbles: true })); input.form.requestSubmit(); })()")

    def check(root, env, link):
        browser = stack.enter_context(result_browser(root, env, executable, browser_tmp, init_script=fixture))
        requests_before = FIXTURE.trace(root)
        browser("open", link)
        browser("wait", "--fn", "window.resultReconnect?.epoch === 1 && !document.querySelector('#filter').disabled")
        label = browser("get", "text", "#instance-label")
        browser("focus", "#results")

        def reconnect(epoch):
            browser("wait", "--fn", f"resultReconnect.heldEpoch === {epoch}")
            browser("eval", "resultReconnect.disconnect()")
            browser("wait", "--fn", f"resultReconnect.epoch === {epoch + 1} && !document.querySelector('#filter').disabled")

        def settle(epoch, expected, version, ready_version, filter_value, visible_rows):
            browser("eval", f"resultReconnect.release({json.dumps(expected)})")
            browser("wait", "--fn", "resultReconnect.settled !== null")
            browser("wait", f"#status[data-selection-version='{version}']")
            state = json.loads(browser("eval", "({epoch: resultReconnect.epoch, readyVersion: resultReconnect.readyVersion, "
                                       "settled: resultReconnect.settled, deletes: resultReconnect.deletes, focus: document.activeElement.id, "
                                       "label: document.querySelector('#instance-label').textContent, filter: document.querySelector('#filter').value, "
                                       "rows: [...document.querySelectorAll('tbody tr:not([hidden])')].map(row => row.cells[0].textContent)})"))
            print(f"result-reconnect: settled epoch {epoch} on epoch {epoch + 1}: {state}", flush=True)
            assert state == {"epoch": epoch + 1, "readyVersion": ready_version, "settled": expected, "deletes": 0,
                             "focus": "results", "label": label, "filter": filter_value, "rows": visible_rows}, state

        browser("eval", "resultReconnect.hold()")
        edit_filter(browser, "South")
        browser("wait", "--text", "1 of 3 rows")
        reconnect(1)
        settle(1, 409, 0, 0, "", ["North", "South", "West <img src=x>"])
        assert json.loads(browser("eval", "({posts: resultReconnect.posts, selections: resultReconnect.selections})")) == {
            "posts": [[1, [1]]], "selections": [],
        }, "The reconnect must not send or commit an edit"

        for epoch, expected, new_filter, row in [(2, 409, "North", "North"), (3, "rejected", "West", "West <img src=x>")]:
            browser("eval", "resultReconnect.hold()")
            edit_filter(browser, "South")
            reconnect(epoch)
            edit_filter(browser, new_filter)
            settle(epoch, expected, epoch - 1, epoch - 2, new_filter, [row])

        browser("eval", "resultReconnect.hold('response')")
        edit_filter(browser, "South")
        browser("wait", "#status[data-selection-version='3']")
        reconnect(4)
        settle(4, 200, 3, 3, "South", ["South"])
        assert json.loads(browser("eval", "({posts: resultReconnect.posts, selections: resultReconnect.selections})")) == {
            "posts": [[1, [1]], [2, [1]], [3, [0]], [3, [1]], [4, [2]], [4, [1]]], "selections": [[3, 1], [4, 2], [4, 3]],
        }, "Only explicit edits may send selection changes"
        assert FIXTURE.trace(root) == requests_before, "The browser caused extra model or tool work in Pi"

    with ExitStack() as stack:
        FIXTURE.run_page("page-slash", root, standalone, pi, browser_check=check)
    print(f"result-reconnect: PASS ({root})", flush=True)


def run_result_actions(root, standalone, pi, executable, browser_tmp):
    env, command = FIXTURE.prepare(root, standalone, pi, "page-actions")
    env["UI_TEST_ACTION_GATE"] = "1"

    def click(name):
        browser("find", "role", "button", "click", "--name", name, "--exact")

    def wait_for_request(number):
        return until(lambda: next((e for e in FIXTURE.trace(root) if e["kind"] == "explanation" and e["turn"] == number), None),
                     f"explanation request {number}")

    def finished(turn):
        until(lambda: any(e["kind"] == "turn" and e["number"] == turn for e in FIXTURE.trace(root)), f"Pi turn {turn}")

    def check(data):
        match = FIXTURE.LINK.search(data)
        assert match and b"South is highest with 19." in data[:match.start()]
        link = match.group().decode()
        browser("tab", "new", "--label", "original", link)
        browser("wait", "--text", "3 of 3 rows")
        browser("set", "viewport", "390", "844")
        click("Sort by Count")
        assert browser("get", "text", "tbody tr:last-child td:first-child") == "South"
        browser("fill", "#filter", "South")
        assert browser("eval", "document.querySelector('#explain').disabled") == "true", "An uncommitted preview enabled an action"
        browser("press", "Enter")
        browser("wait", "#explain:enabled")
        assert browser("get", "text", "#explain-question") == "What do the visible rows show?"
        assert browser("get", "text", "#action-scope").endswith("1 visible row")
        click("Explain visible rows")
        assert wait_for_request(3)["rows"] == [["South", "19"]]
        browser("tab", "new", "--label", "copy", link)
        browser("wait", "--text", "3 of 3 rows")
        browser("fill", "#filter", "North")
        browser("press", "Enter")
        browser("wait", "#explain:enabled")
        click("Explain visible rows")
        browser("wait", "--text", "Pi is busy.")
        assert json.loads(browser("eval", "({value: document.querySelector('#filter').value})"))["value"] == "North"
        (root / "release-3").touch()
        finished(2)
        browser("tab", "original")
        browser("wait", "--text", "Reading for South is 19.")
        assert browser("get", "text", "#explanation") == "Reading for South is 19."
        assert browser("eval", "document.documentElement.scrollWidth === innerWidth") == "true"
        browser("screenshot", str(root.parent / "result-action.png"))
        browser("tab", "copy")
        assert browser("eval", "document.querySelector('#explanation').hidden") == "true"

        click("Explain visible rows")
        assert wait_for_request(4)["rows"] == [["North", "12"]]
        click("Cancel page reply")
        (root / "release-4").touch()
        finished(3)
        browser("wait", "--text", "Page reply cancelled.")
        assert browser("eval", "document.querySelector('#explanation').hidden") == "true"

        click("Explain visible rows")
        assert wait_for_request(5)["rows"] == [["North", "12"]]
        browser("fill", "#filter", "South")
        browser("press", "Enter")
        browser("wait", "#explain:enabled")
        browser("reload")
        browser("wait", "--text", "3 of 3 rows")
        (root / "release-5").touch()
        finished(4)
        return "What do the visible rows show?\r"

    def terminal_only(_data):
        browser("tab", "copy")
        assert browser("eval", "document.querySelector('#explanation').hidden") == "true"
        browser("tab", "original")
        assert browser("get", "text", "#explanation") == "Reading for South is 19."
        return "/fixture-exit\r"

    with result_browser(root, env, executable, browser_tmp) as browser:
        output = FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "/ui-gen Show the public readings"], root, env,
                                  [("Open local result", check), ("Next question answered.", terminal_only)], 140, timeout=60)
    assert b"Reading for South is 19." in output and b"Reading for North is 12." in output
    entries = FIXTURE.trace(root)
    actions = [e for e in entries if e["kind"] == "explanation"]
    assert [e["turn"] for e in actions] == [3, 4, 5] and all(not e["tools"] and not e["prior"] for e in actions), actions
    requests = [e for e in entries if e["kind"] == "request"]
    assert len(requests) == 6 and requests[0]["tools"] == requests[-1]["tools"] == ["ui_render"], requests
    assert not any(e["kind"] in {"mcp", "capture"} or e.get("resultCredential") for e in entries)
    print(f"result-actions: PASS ({root})", flush=True)


def run_result_overlap(root, standalone, pi, executable, browser_tmp):
    env, command = FIXTURE.prepare(root, standalone, pi, "page-actions")
    env.update(UI_TEST_ACTION_GATE="1", UI_TEST_ACTION_OVERLAP="1")
    steer, follow_up = "My different question", "My queued terminal follow-up"
    scoped = "/ui-ask current Summarize the readings"
    fixture = root / "overlap-frames.js"
    reconnect_fixture = HARNESS / "test/fixtures/result-reconnect.js"
    fixture.write_text(reconnect_fixture.read_text() + """window.resultActionFrames = [];
window.WebSocket = class extends WebSocket {
  constructor(...args) {
    super(...args);
    this.addEventListener('message', ({data}) => {
      const frame = JSON.parse(data);
      if (frame.kind === 'action') window.resultActionFrames.push(frame);
    });
  }
};
""")

    def explain(data):
        link = FIXTURE.LINK.search(data)
        assert link, "Missing local result link"
        browser("open", link.group().decode())
        browser("wait", "--text", "3 of 3 rows")
        def edit_filter(value):
            browser("eval", f"(() => {{ const input = document.querySelector('#filter'); input.value = {json.dumps(value)}; "
                    "input.dispatchEvent(new Event('input', { bubbles: true })); input.form.requestSubmit(); })()")

        edit_filter("South")
        browser("wait", "#status[data-selection-version='1']")
        browser("wait", "#explain:enabled")
        label = browser("get", "text", "#instance-label")
        browser("eval", "resultReconnect.hold()")
        edit_filter("North")
        browser("wait", "--fn", "resultReconnect.heldEpoch === 1 && document.querySelector('#explain').disabled")
        browser("eval", "resultReconnect.disconnect()")
        browser("wait", "--fn", "resultReconnect.epoch === 2 && !document.querySelector('#explain').disabled")
        browser("eval", "resultReconnect.release(409)")
        browser("wait", "--fn", "resultReconnect.settled === 409")
        assert browser("get", "text", "#instance-label") == label
        assert browser("get", "text", "tbody tr:not([hidden]) td:first-child") == "South"
        restored = json.loads(browser("eval", "({filter: document.querySelector('#filter').value, version: resultReconnect.readyVersion, "
                                      "deletes: resultReconnect.deletes, posts: resultReconnect.posts, selections: resultReconnect.selections})"))
        assert restored == {
            "filter": "South", "version": 1, "deletes": 0, "posts": [[1, [1]], [1, [0]]], "selections": [[1, 1]],
        }, restored
        browser("find", "role", "button", "click", "--name", "Explain visible rows", "--exact")
        until(lambda: any(e["kind"] == "explanation" and e["turn"] == 3 for e in FIXTURE.trace(root)), "in-flight explanation")
        return steer + "\r"

    def release(_data):
        assert [e["number"] for e in FIXTURE.trace(root) if e["kind"] == "request"] == [1, 2, 3]
        (root / "release-3").touch()
        return ""

    def observe_page():
        frames = json.loads(browser("eval", "window.resultActionFrames"))
        frame, = frames
        assert (frame["status"], frame["requestId"], frame["connectionVersion"], frame["selectionVersion"], frame["text"]) == (
            "text", 1, 2, 1, "Reading for South is 19.",
        )
        assert browser("get", "text", "#explanation") == frame["text"]
        page = browser("get", "text", "body")
        assert steer not in page and follow_up not in page and "Terminal reply for:" not in page

    def observe_pending(_data):
        until(lambda: any(e["kind"] == "request" and e["number"] == 5 for e in FIXTURE.trace(root)), "in-flight terminal follow-up")
        browser("wait", "--text", "Reading for South is 19.")
        assert [e["number"] for e in FIXTURE.trace(root) if e["kind"] == "turn"] == [1]
        observe_page()
        (root / "release-5").touch()
        return ""

    def observe_settled(_data):
        requests = [e for e in FIXTURE.trace(root) if e["kind"] == "request"]
        assert [e["lastPrompt"] for e in requests[3:]] == [steer, follow_up], f"terminal follow-up missing from model input: {requests[3:]}"
        assert all(e["activeTools"] == ["ui_render"] for e in requests[3:]), requests
        assert all(not e["summaries"] for e in requests[3:]), requests
        observe_page()
        return scoped + "\r"

    def observe_scoped(_data):
        request = [e for e in FIXTURE.trace(root) if e["kind"] == "request"][-1]
        assert request["lastPrompt"] == scoped and request["activeTools"] == ["ui_render"], request
        summary, = request["summaries"]
        page, = json.loads(summary.split("\n", 1)[1])
        assert page["tab"] == "R1.1" and page["selectedRows"] == 1 and page["sample"] == [["South", "19"]], page
        observe_page()
        return "/fixture-exit\r"

    steps = [("Open local result", explain), (f"Steering: {steer}", follow_up + "\x1b\r"),
             (f"Follow-up: {follow_up}", release), (f"Terminal reply for: {steer}.", observe_pending),
             ("FIXTURE_OVERLAP_SETTLED", observe_settled), (f"Terminal reply for: {scoped}.", observe_scoped)]
    with result_browser(root, env, executable, browser_tmp, init_script=fixture) as browser:
        output = FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "/ui-gen Show the public readings"], root, env,
                                  steps, 140, timeout=40)
    assert output.index(b"Reading for South is 19.") < output.index(f"Terminal reply for: {steer}.".encode()) < output.index(f"Terminal reply for: {follow_up}.".encode())
    entries = FIXTURE.trace(root)
    action, = [e for e in entries if e["kind"] == "explanation"]
    assert action["rows"] == [["South", "19"]] and not action["tools"] and not action["prior"]
    assert [e["requests"] for e in entries if e["kind"] == "turn"] == [2, 5, 6]
    print(f"result-overlap: PASS ({root})", flush=True)


def run_result_question(root, standalone, pi, executable, browser_tmp, *, generated=False):
    def check(root, env, link):
        browser = stack.enter_context(result_browser(root, env, executable, browser_tmp))
        for tab in ("first", "second"):
            browser("tab", "new", "--label", tab, link)
            browser("wait", "--text", "Which year should Pi use?" if generated else "Which station should Pi use?")
            row = "1" if tab == "first" else "0"
            if generated:
                name = "2025: 19 public night sessions" if tab == "first" else "2024: 12 public night sessions"
                browser("find", "role", "button", "click", "--name", name, "--exact")
                browser("wait", "--fn", "document.querySelector('#status').dataset.selectionVersion === '1'")
                assert json.loads(browser("eval", "Array.from(document.querySelector('#answer-row').options, option => option.value)")) == ["", row]
            browser("select", "#answer-row", row)
        assert sum(e["kind"] == "request" for e in FIXTURE.trace(root)) == 1
        browser("tab", "first")
        browser("find", "role", "button", "click", "--name", "Submit answer", "--exact")
        browser("wait", "--text", "Answer submitted to Pi.")
        browser("tab", "second")
        browser("find", "role", "button", "click", "--name", "Submit answer", "--exact")
        browser("wait", "--text", "The question is no longer available.")

    with ExitStack() as stack:
        FIXTURE.run_public_question(root, standalone, pi, browser_check=check,
                                    case="page-generated-question" if generated else "page-question")


def run_generated_update(root, standalone, pi, executable, browser_tmp):
    env, command = FIXTURE.prepare(root, standalone, pi, "page-generated")
    long_instruction = "按年份比较" * 80
    action_receipts = "performance.getEntriesByType('resource').filter(entry => new URL(entry.name).pathname.endsWith('/action'))"
    link = None

    def button(name):
        browser("find", "role", "button", "click", "--name", name, "--exact")

    def select_year(year, version):
        button("2024: 12 public night sessions" if year == 2024 else "2025: 19 public night sessions")
        browser("wait", "--fn", f"document.querySelector('#status').dataset.selectionVersion === '{version}'")

    def start(data):
        nonlocal link
        link = FIXTURE.LINK.search(data).group().decode()
        for tab in ("first", "second"):
            browser("tab", "new", "--label", tab, link)
            browser("wait", "--text", "Observatory public night sessions")
        browser("tab", "first")
        browser("eval", "document.querySelector('button[data-pi-row]').click()")
        assert browser("get", "text", "#action-scope") == "R1.1 · 2 visible rows"
        select_year(2024, 1)
        select_year(2025, 2)
        button("Clear selection")
        browser("wait", "--fn", "document.querySelector('#status').dataset.selectionVersion === '3'")
        assert len([entry for entry in FIXTURE.trace(root) if entry["kind"] == "request"]) == 2
        select_year(2025, 4)
        return "/ui-ask current What stands out in this selection?\r"

    def from_browser(_data):
        button("Explain visible rows")
        explanation = until(lambda: next((e for e in FIXTURE.trace(root) if e["kind"] == "generated-explanation"), None), "directed explanation")
        assert explanation["rows"] == [["2025", "19"]]
        browser("tab", "second")
        (root / f"release-{explanation['request']}").touch()
        browser("tab", "first")
        browser("wait", "--text", "Selected year is 2025.")
        browser("tab", "second")
        assert browser("eval", "document.querySelector('#explanation').hidden") == "true"
        browser("tab", "first")
        button("Explain visible rows")
        cancelled = until(lambda: next((e for e in FIXTURE.trace(root) if e["kind"] == "generated-explanation"
                                       and e["request"] > explanation["request"]), None), "explanation to cancel")
        browser("wait", "#cancel-reply:not([hidden])")
        button("Cancel page reply")
        browser("wait", "--text", "Page reply cancelled.")
        browser("wait", "--fn", f"{action_receipts}.at(-1)?.responseStatus === 204")
        (root / f"release-{cancelled['request']}").touch()
        until(lambda: any(e["kind"] == "turn" and e["requests"] == cancelled["request"] for e in FIXTURE.trace(root)),
              "cancelled explanation turn")
        assert browser("eval", "document.querySelector('#explanation').hidden") == "true"
        browser("fill", "#update-instruction", long_instruction)
        button("Update view")
        browser("wait", "--fn", f"{action_receipts}.length === 4")
        status = browser("eval", f"{action_receipts}.at(-1).responseStatus")
        assert status == "202", f"400-character update POST returned HTTP {status}, expected 202"
        admitted = until(lambda: next((e for e in FIXTURE.trace(root) if e["kind"] == "generated-update"), None), "browser update admission")
        assert admitted["summary"]["sample"] == [["2025", "19"]], admitted
        number = len([e for e in FIXTURE.trace(root) if e["kind"] == "request"])
        browser("tab", "second")
        select_year(2024, 1)
        (root / f"release-{number}").touch()
        browser("tab", "first")
        browser("wait", "--text", "Carried selection: 1")
        assert browser("get", "text", "h1") == "By year"
        browser("tab", "second")
        assert browser("get", "text", "h1") == "Observatory public night sessions"
        assert browser("eval", "document.querySelector('#explanation').hidden") == "true"
        browser("tab", "new", "--label", "copy", link)
        browser("wait", "--text", "Observatory public night sessions")
        assert browser("get", "text", "#action-scope") == "R1.3 · 2 visible rows"
        return "/ui-update R1.1 Change startup\r"

    def startup_failed(data):
        assert b"Result target R1.2" in data and b"The public readings remain 12 and 19." in data
        browser("tab", "first")
        browser("wait", "--text", "The result view could not be updated.")
        assert browser("get", "text", "h1") == "By year"
        assert browser("get", "text", "#action-scope") == "R1.1 · 1 visible row"
        assert browser("get", "text", "#interactive output") == "Local clicks: 0"
        button("Select 2025 (19)")
        browser("wait", "--text", "Local clicks: 1")
        assert browser("get", "text", "#action-scope") == "R1.1 · 1 visible row"
        return "/ui-update R1.1 Change compile\r"

    def compile_failed(_data):
        assert browser("get", "text", "h1") == "By year"
        browser("eval", "window.fixturePreviousView = document.querySelector('#interactive output')")
        return "/ui-update R1.1 Change with oversized JSX\r"

    def oversized_failed(_data):
        assert browser("get", "text", "h1") == "By year"
        assert browser("eval", "window.fixturePreviousView === document.querySelector('#interactive output')") == "true"
        assert browser("get", "text", "#interactive output") == "Local clicks: 1"
        assert browser("get", "text", "#action-scope") == "R1.1 · 1 visible row"
        return "/ui-update R1.1 Change and clear\r"

    def finish(data):
        browser("wait", "--text", "The new view cleared an incompatible selection.")
        assert browser("get", "text", "h1") == "Revised readings"
        assert data.rfind(b"Result target R1.2") > data.rfind(b"Result target R1.1"), "Updating A changed the terminal target"
        return "/ui-ask current What stands out in this selection?\r"

    with result_browser(root, env, executable, browser_tmp) as browser:
        output = FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "/ui-gen Show an interactive chart of public years"],
                                  root, env, [("Open local result R1", start), ("Pi sees R1.1: 2025.", from_browser),
                                  ("The result view could not be updated.", startup_failed),
                                  ("The result view could not be updated.", compile_failed),
                                  ("The oversized update leaves the public readings at 12 and 19.", oversized_failed),
                                  ("The public readings remain 12 and 19.", finish), ("Pi sees R1.2: 2024.", "/fixture-exit\r")],
                                  140, timeout=55)
    assert len(set(FIXTURE.LINK.findall(output))) == 1
    assert output.rfind(b"Result target R1.2") > output.rfind(b"Result target R1.1")
    entries = FIXTURE.trace(root)
    updates = [entry for entry in entries if entry["kind"] == "generated-update" and not entry["precedingTool"]]
    assert [entry["instruction"] for entry in updates] == [long_instruction, "Change startup", "Change compile", "Change with oversized JSX", "Change and clear"]
    assert all(entry["summary"]["tab"] == "R1.1" and entry["summary"]["sample"] == [["2025", "19"]] for entry in updates)
    oversized_index, = [i for i, e in enumerate(entries) if e["kind"] == "declaration" and len(e["input"].get("jsx", "").encode()) == 65_537]
    oversized = entries[oversized_index]
    render_index = next(i for i, e in enumerate(entries) if e["kind"] == "render" and e["id"] == oversized["id"])
    assert entries[render_index]["text"] == "The update could not be prepared. Give the terminal answer."
    assert not any(e["kind"] == "jsx-compiler-start" for e in entries[oversized_index:render_index])
    assert not any(e["kind"] in {"mcp", "capture"} or e.get("resultCredential") for e in entries)
    print(f"result-generated: PASS ({root})", flush=True)


def run_result_followup(root, standalone, pi, executable, browser_tmp):
    env, command = FIXTURE.prepare(root, standalone, pi, "page-followup")
    question = "/ui-ask current What is in this selection?"
    comparison = "/ui-compare R1.1 R2.1 Compare the readings"
    override = "/ui-ask R2.1 Explain this table"
    ordinary = "Translate ‘What is in this selection?’ into French."
    north = ("R1.1", 1, [["North", "12"]])
    south = ("R1.1", 1, [["South", "19"]])
    lima = ("R2.1", 1, [["Lima", "24"]])
    trace = lambda: FIXTURE.trace(root)

    def wait_version(version):
        browser("wait", f"#status[data-selection-version='{version}']")

    def first(data):
        link, = set(FIXTURE.LINK.findall(data))
        browser("tab", "new", "--label", "first", link.decode())
        wait_version(0)
        before = trace()
        browser("fill", "#filter", "South")
        browser("wait", "--text", "1 of 3 rows")
        wait_version(0)
        assert trace() == before, "Typing changed Pi before confirming the filter"
        browser("press", "Enter")
        wait_version(1)
        until(lambda: any(e["kind"] == "selection" for e in trace()), "first committed selection")
        return "/ui-gen Show another public table\r"

    def second(data):
        links = list(dict.fromkeys(FIXTURE.LINK.findall(data)))
        assert len(links) == 2
        browser("tab", "new", "--label", "second", links[1].decode())
        wait_version(0)
        browser("tab", "new", "--label", "copy", links[0].decode())
        wait_version(0)
        browser("reload")
        wait_version(0)
        browser("tab", "first")
        wait_version(1)
        assert [e["label"] for e in trace() if e["kind"] == "selection"] == ["R1.1"]
        return "fixture-draft\r"

    def change_while_drafting(_data):
        browser("tab", "second")
        browser("fill", "#filter", "Lima")
        browser("find", "role", "button", "click", "--name", "Apply filter", "--exact")
        wait_version(1)
        return ""

    def draft_warning(data):
        assert question.encode() in data
        assert len([e for e in trace() if e["kind"] == "request"]) == 4
        return "\r"

    def pinned(_data):
        browser("tab", "first")
        browser("fill", "#filter", "North")
        browser("press", "Enter")
        wait_version(2)
        until(lambda: len([e for e in trace() if e["kind"] == "selection"]) == 3, "new pinned selection")
        return override + "\r"

    def clear_filter(_data):
        browser("tab", "first")
        browser("find", "role", "button", "click", "--name", "Clear filter", "--exact")
        wait_version(3)
        return ""

    steps = [
        ("Open local result R1", first), ("Open local result R2", second), ("FIXTURE_DRAFT", change_while_drafting),
        ("changed while drafting", draft_warning), ("Confirm the intended tab.", "\x15" + comparison + "\r"),
        ("FIXTURE_READY_3", "/ui-compare R1.1\r"),
        ("Specify the tab IDs and a question.", "\x15/ui-target R1.1\r"),
        ("Result target R1.1 (pinned)", pinned),
        ("FIXTURE_READY_4", question + "\r"), ("FIXTURE_READY_5", clear_filter),
        ("Result target R1.1 (pinned) · all rows", question + "\r"),
        ("FIXTURE_READY_6", ordinary + "\r"), ("FIXTURE_READY_7", "/fixture-revoke\r"),
        ("FIXTURE_REVOKED", question + "\r"), ("Choose an available result tab.", "\x15/fixture-exit\r"),
    ]
    with result_browser(root, env, executable, browser_tmp) as browser:
        try:
            FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "/ui-gen Show the public readings"],
                             root, env, steps, 140, timeout=45)
        except BaseException as error:
            try:
                (root / "snapshot.txt").write_text(browser("snapshot"))
            except Exception as snapshot_error:
                error.add_note(f"Snapshot failed: {snapshot_error}")
            raise
    FIXTURE.assert_followup_requests(root, [(comparison, [south, lima]), (override, [lima]), (question, [north]),
        (question, [("R1.1", 3, [["North", "12"], ["South", "19"], ["West <img src=x>", "15"]])]), (ordinary, [])], initial_count=4)
    assert [e["rows"] for e in trace() if e["kind"] == "selection"] == [[1], [1], [0], None]
    print(f"result-followup: PASS ({root})", flush=True)


def run_result_stale_label(root, standalone, pi, executable, browser_tmp):
    env, command = FIXTURE.prepare(root, standalone, pi, "page-stale-label")
    stale = "/ui-ask R1.1 Describe the original."
    question = "/ui-ask current Describe the pinned result."
    tabs = []

    def open_result(data, title, tab):
        link = list(dict.fromkeys(FIXTURE.LINK.findall(data)))[-1].decode()
        browser("tab", "new", "--label", tab, link)
        browser("wait", "#status[data-selection-version='0']")
        assert browser("get", "text", "h1") == title
        return link

    def original(data):
        open_result(data, "Original", "original")
        assert browser("get", "text", "#instance-label") == "R1.1"
        return "/fixture-revoke\r"

    def revoked(_data):
        browser("wait", "--text", "This link is missing, expired, or no longer available.")
        return "Show the Replacement public table in the browser.\r"

    def replacement(data):
        link = open_result(data, "Replacement", "replacement")
        tabs.append(browser("get", "text", "#instance-label"))
        browser("tab", "new", "--label", "copy", link)
        browser("wait", "#status[data-selection-version='0']")
        tabs.append(browser("get", "text", "#instance-label"))
        return stale + "\r"

    def refuse_then(keys):
        def refused(_data):
            assert sum(e["kind"] == "request" for e in FIXTURE.trace(root)) == 4, "A stale target reached the provider"
            return "\x15" + keys() + "\r"
        return refused

    compare = lambda: f"/ui-compare {tabs[0]} {tabs[1]} Compare the live tabs."
    steps = [
        ("Open local result R1", original), ("FIXTURE_REVOKED", revoked), ("Open local result", replacement),
        ("Result tab R1.1 is unavailable.", refuse_then(lambda: f"/ui-compare r1.1 {tabs[0]} Compare first.")),
        ("Result tab r1.1 is unavailable.", refuse_then(lambda: f"/ui-compare {tabs[0]} R1.1 Compare second.")),
        ("Result tab R1.1 is unavailable.", refuse_then(lambda: "/ui-target R1.1")),
        ("Choose an open result tab with /ui-target", refuse_then(lambda: f"/ui-target {tabs[0]}")),
        ("(pinned)", question + "\r"), ("FIXTURE_READY_3", lambda _data: compare() + "\r"),
        ("FIXTURE_READY_4", lambda _data: f"/ui-ask {tabs[0]} Describe Replacement.\r"),
        ("FIXTURE_READY_5", "/fixture-exit\r"),
    ]
    with result_browser(root, env, executable, browser_tmp) as browser:
        FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "/ui-gen Show the Original public table"],
                         root, env, steps, 140, timeout=30)
    assert tabs == ["R2.1", "R2.2"], tabs
    entries = FIXTURE.trace(root)
    assert [e["prompt"] for e in entries if e["kind"] == "followup-request"][2:4] == [
        "Show the Replacement public table in the browser.", "Show the Replacement public table in the browser.",
    ]
    assert [(e["input"]["intent"], e["input"]["title"]) for e in entries if e["kind"] == "declaration"] == [
        ("result-page", "Original"), ("result-page", "Replacement"),
    ]
    first, second = [(tab, 1, [["Replacement"]]) for tab in tabs]
    FIXTURE.assert_followup_requests(root, [(question, [first]), (compare(), [first, second]),
        (f"/ui-ask {tabs[0]} Describe Replacement.", [first])], initial_count=4)
    print(f"result-stale-label: PASS ({root})", flush=True)


def run_result_data(root, standalone, pi, executable, browser_tmp, case):
    env, command = FIXTURE.prepare_data(root, standalone, pi, case)
    reconnect_fixture = HARNESS / "test/fixtures/result-reconnect.js" if case == "iris" else None
    source = root / "source.json"
    first = {"id": "I1", "title": "Plan", "statusId": "open", "estimateHours": "1.2500000000000001"}
    second = {"id": "I2", "title": "Ship", "statusId": "open", "estimateHours": None}
    third = {"id": "I3", "title": "Verify", "statusId": "done", "estimateHours": "2.00"}

    def seed(version, issues, edges, fail=None):
        pages = lambda *values: [{"rows": rows, "next": str(i + 1) if i + 1 < len(values) else None}
                                  for i, rows in enumerate(values)]
        source.write_text(json.dumps({"version": version, "fail": fail, "issues": pages(*issues),
                                      "statuses": pages([{"id": "open", "label": "Open"}, {"id": "done", "label": "Done"}]),
                                      "blocks": pages(*edges)}))

    edge = {"blocker": "I1", "blocked": "I2"}
    if case == "graph":
        seed("v1", ([first], [first, second]), ([edge], [edge]))

    def entries(kind):
        return [event for event in FIXTURE.trace(root) if event["kind"] == kind]

    def click(name):
        browser("find", "role", "button", "click", "--name", name)

    def assert_js(expression):
        assert browser("eval", expression) == "true", expression

    def wait_ready():
        try:
            browser("wait", "--fn", "document.querySelector('#read-data').disabled === false")
        except AssertionError as error:
            error.add_note(browser("eval", "[document.querySelector('#status')?.textContent, "
                                   "document.querySelector('#bound-data')?.hidden, "
                                   "performance.getEntriesByType('resource').map(r => [new URL(r.name).pathname, r.responseStatus]) ]"))
            error.add_note(FIXTURE.LINK.sub(b"[local result link]", browser("errors").encode()).decode())
            raise

    action = "View sample" if case == "iris" else "Refresh data"

    def open_first(data):
        match = FIXTURE.LINK.search(data)
        assert match, "Missing controlled result link"
        link = match.group().decode()
        browser("tab", "new", "--label", "original", link)
        wait_ready()
        browser("tab", "new", "--label", "copy", link)
        wait_ready()
        assert_js("document.querySelector('#data-content').hidden")
        browser("tab", "original")
        if case == "iris":
            assert "virginica · up to 3 rows" in browser("get", "text", "#data-scope")
            browser("fill", "#filter", "virginica")
            browser("wait", "--text", "1 of 3 rows")
            assert_js("document.querySelector('#read-data').disabled")
            browser("press", "Enter")
            browser("wait", "#status[data-selection-version='1']")
            wait_ready()
        else:
            visible_scope = browser("get", "text", "#data-scope")
            assert visible_scope.splitlines() == list(FIXTURE.LINKED_SCOPE_LINES), f"Linked pre-click disclosure: {visible_scope!r}"
            assert_js("document.querySelector('#data-content').hidden && document.querySelector('#bound-data tbody').rows.length === 0")
        assert not entries("read") and not entries("sample-read") and len(entries("summary-read")) == int(case == "iris")
        click(action)
        return ""

    def sample_delivered(_data):
        browser("wait", "--text", "Sample only")
        assert_js("document.querySelector('#filter').value === 'virginica'")
        assert_js("[...document.querySelectorAll('#bound-data tbody tr')].length === 3")
        assert_js("[...document.querySelectorAll('#bound-data tbody tr')].every(row => "
                  "row.cells.length === 3 && row.cells[0].textContent === 'virginica' && /^iris-sample-/.test(row.cells[2].textContent))")
        expected = ["6", "5", "6"]
        assert json.loads(browser("eval", "[...document.querySelectorAll('#bound-data tbody tr')].map(row => row.cells[1].textContent)")) == expected
        browser("tab", "copy")
        assert_js("document.querySelector('#bound-data tbody').rows.length === 0")
        browser("tab", "original")
        assert len(entries("sample-read")) == 1, "Reading the copied tab caused a detail read"
        before = FIXTURE.trace(root)
        browser("eval", "resultReconnect.hold('response')")
        browser("fill", "#filter", "versicolor")
        click("Apply filter")
        browser("wait", "#status[data-selection-version='2']")
        browser("wait", "--fn", "resultReconnect.heldEpoch === 1")
        browser("eval", "resultReconnect.disconnect()")
        browser("wait", "--fn", "resultReconnect.epoch === 2 && !document.querySelector('#read-data').disabled")
        browser("eval", "resultReconnect.release(200)")
        browser("wait", "--fn", "resultReconnect.settled === 200")
        assert_js("document.querySelector('#filter').value === 'versicolor' && "
                  "document.querySelector('#instance-label').textContent === 'R1.1' && "
                  "document.querySelector('#bound-data tbody').rows.length === 0")
        assert json.loads(browser("eval", "({posts: resultReconnect.posts, selections: resultReconnect.selections, "
                                  "version: resultReconnect.readyVersion, deletes: resultReconnect.deletes})")) == {
            "posts": [[1, [2]], [1, [1]]], "selections": [[1, 1], [1, 2]], "version": 2, "deletes": 0,
        }
        assert FIXTURE.trace(root) == before, "Selection or reconnect caused model or source work"
        return "/ui-ask current Summarize my Iris selection.\r"

    def scoped_summary_received(_data):
        assert len(entries("model")) == 2 and entries("model")[-1]["irisSelection"]
        assert len(entries("sample-read")) == 1, "The terminal question caused a detail read"
        source.touch()
        click(action)
        return ""

    def sample_revoked_after_read(_data):
        browser("wait", "--text", "no longer available")
        assert_js("document.querySelector('#bound-data tbody').rows.length === 0")
        assert len(entries("sample-read")) == len(entries("sample-staged")) == 2
        return "/fixture-data-revoke\r"

    def revoke_seen(_data):
        browser("wait", "--text", "no longer available")
        assert_js("document.querySelector('#bound-data tbody').rows.length === 0")
        return "/fixture-data\r" if case == "iris" else "/fixture-data-exit\r"

    def summary_only(data):
        matches = FIXTURE.LINK.findall(data)
        assert len(set(matches)) == 2
        browser("open", matches[-1].decode())
        browser("wait", "--text", "3 of 3 rows")
        assert_js("document.querySelector('#bound-data').hidden && document.querySelector('#actions').hidden")
        return "Verify the model has no source details.\r"

    def linked_delivered(_data):
        browser("wait", "--text", "Complete snapshot: v1")
        assert len(entries("read")) == 5
        browser("set", "viewport", "390", "844")
        assert_js("document.documentElement.scrollWidth === innerWidth")
        browser("set", "viewport", "1100", "850")
        assert_js("document.querySelector('#bound-data tbody').rows.length === 2")
        assert_js("document.querySelector('#bound-data tbody').rows[0].cells[2].textContent === '1.2500000000000001'")
        assert_js("document.querySelector('#bound-data tbody').rows[1].cells[2].textContent === '—'")
        browser("click", "#bound-data tbody tr:first-child summary")
        browser("wait", "--text", "Blocks I2")
        assert_js("document.querySelector('#bound-data tbody tr:last-child li').textContent === 'Blocked by I1'")
        browser("find", "role", "radio", "click", "--name", "Select I1")
        browser("fill", "#data-filter", "I1 Plan")
        browser("tab", "copy")
        assert_js("document.querySelector('#bound-data tbody').rows.length === 0")
        browser("tab", "original")
        assert len(entries("read")) == 5, "Filtering or expanding caused a read"
        seed("v2", ([first, third],), ([{"blocker": "I1", "blocked": "I3"}],))
        click(action)
        return ""

    def refreshed(_data):
        browser("wait", "--text", "Complete snapshot: v2")
        assert_js("document.querySelector('#data-filter').value === 'I1 Plan' && "
                  "document.querySelector('#bound-data input[type=radio]').checked && document.querySelector('#bound-data details').open")
        browser("wait", "--text", "Blocks I3")
        seed("v3", ([third],), ([],))
        click(action)
        return ""

    def removed(_data):
        browser("wait", "--text", "Complete snapshot: v3")
        assert_js("document.querySelector('#data-filter').value === 'I1 Plan' && !document.querySelector('#bound-data input:checked')")
        browser("fill", "#data-filter", "")
        seed("v4", ([third],), ([],), "blocks")
        click(action)
        return ""

    def failure(_data):
        browser("wait", "--text", "The source did not return data.")
        browser("wait", "--text", "Previous snapshot: v3")
        assert_js("document.querySelector('#bound-data tbody').rows.length === 1")
        browser("screenshot", str(root.parent / "result-data-graph.png"))
        return "/fixture-data-revoke\r"

    def approve_first(data):
        assert not entries("read") and not entries("sample-read"), "The source was read before confirmation"
        if case == "graph":
            title = b"Authorize read for R1.1?"
            assert title in data, "Missing Pi confirmation title"
            confirmation = data[data.rindex(title):]
            offset = 0
            for line in FIXTURE.LINKED_SCOPE_LINES:
                match = confirmation.find(line.encode(), offset)
                assert match >= 0, f"Missing linked disclosure in Pi confirmation: {line}"
                offset = match + len(line.encode())
        return "\r"

    first_confirmation = "Authorize read for R1.1?" if case == "iris" else FIXTURE.LINKED_SCOPE_LINES[-1]
    steps = [("DATA_FIXTURE_READY", "/fixture-data\r"), ("Open local result", open_first), (first_confirmation, approve_first)]
    if case == "iris":
        steps += [("3 sample rows delivered.", sample_delivered), ("DATA_FIXTURE_READY", scoped_summary_received),
                   ("Authorize read for R1.1?", "\r"),
                  ("DATA_APPROVAL_ENDED_2", sample_revoked_after_read), ("DATA_REVOKED", revoke_seen),
                  ("Open local result", summary_only), ("DATA_FIXTURE_READY", "/fixture-data-exit\r")]
    else:
        steps += [("DATA_APPROVAL_ENDED_1", linked_delivered), ("Authorize read for R1.1?", "\r"),
                  ("DATA_APPROVAL_ENDED_2", refreshed), ("Authorize read for R1.1?", "\r"),
                  ("DATA_APPROVAL_ENDED_3", removed), ("Authorize read for R1.1?", "\r"),
                  ("DATA_APPROVAL_ENDED_4", failure), ("DATA_REVOKED", revoke_seen)]
    with result_browser(root, env, executable, browser_tmp, init_script=reconnect_fixture) as browser:
        output = FIXTURE.terminal(command, root, env, steps, 140, timeout=50)
    assert len(entries("model")) == (3 if case == "iris" else 1)
    assert not any(event["restricted"] for event in entries("model"))
    if case == "iris":
        assert b"150 Iris records. Setosa 50, versicolor 50, virginica 50." in output
    forbidden = re.compile(rb"iris-(sample|test-credential)-[a-f0-9-]{36}")
    persisted = [*Path(env["PI_CODING_AGENT_DIR"]).rglob("*.jsonl"), root / "trace.jsonl"]
    assert not forbidden.search(output) and all(not forbidden.search(path.read_bytes()) for path in persisted)
    print(f"result-data-{case}: PASS ({root})", flush=True)


def run(root, harness, standalone, pi, case, screenshots, executable, browser_tmp):
    env, cmd = FIXTURE.prepare(root, standalone, pi, "reuse" if case == "lost" else case)
    refresh = root / "refresh"
    refresh.touch()
    env.update(UI_WEB_TEST="1", PI_HARNESS_WEB_UI="1", PYTHONDONTWRITEBYTECODE="1", UI_WEB_REFRESH=str(refresh))
    # Serve the packed bundle with regular workspace dependencies.
    console = subprocess.Popen(["node", "--input-type=module", "-e", """
const {startPromptWeb} = await import(process.argv[1]);
const web = await startPromptWeb(process.env.PI_CODING_AGENT_DIR);
console.log(web.url);
process.on('SIGTERM', () => { web.close(); });
""", (harness / "lib/prompt-web.mjs").as_uri()], cwd=root, env=env, text=True, stdout=subprocess.PIPE,
        stderr=(root / "console.log").open("w"), start_new_session=True)
    terminal = drain = None
    control, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 110, 0, 0))
    config = root / "browser.json"
    config.write_text("{}")
    browser_env = browser_environment(env, browser_tmp, executable)
    opened = False
    failures = []

    def browser(*args):
        result = subprocess.run(["agent-browser", "--config", str(config), *args], cwd=root, env=browser_env,
                                capture_output=True, text=True, timeout=20)
        if result.returncode:
            # Navigation contains an ephemeral synthetic token, so keep failed URL output private.
            raise AssertionError(f"Browser {args[0]} failed: " + re.sub(r"#[a-f0-9]{64}", "#[redacted]", result.stderr or result.stdout))
        return result.stdout.strip()

    def click(role, name):
        browser("find", "role", role, "click", "--name", name, "--exact")

    def wait(text):
        browser("wait", "--text", text)

    def evaluate(js):
        return json.loads(browser("eval", js))

    def submit(text):
        browser("fill", '[aria-label="Message Pi"]', text)
        click("button", "Send")

    try:
        origin, token = console.stdout.readline().strip().split("/#")
        browser("open", f"{origin}/sessions#{token}")
        opened = True
        terminal = subprocess.Popen(cmd + ["-e", str(harness / "lib/prompt-tools.mjs"), "--model", "synthetic-ui/fixture"],
                                    env=env, cwd=root, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        # Drain the PTY into a synthetic evidence file while the browser drives the terminal.
        drain = subprocess.Popen(["head", "-c", "1048576"], stdin=control, stdout=(root / "terminal.ansi").open("wb"))
        os.close(slave)
        link = until(lambda: evaluate("document.querySelector('a[href^=\"/sessions/local-\"]')?.href || ''"), "live session link")
        browser("open", link)
        browser("wait", "--fn", "[...document.querySelectorAll('button')].some(b => b.textContent === 'Conversation' && b.offsetWidth)")
        click("button", "Conversation")
        browser("wait", '[aria-label="Conversation transcript"]')
        evaluate("""(() => { const send = WebSocket.prototype.send; window.uiFrames = [];
          WebSocket.prototype.send = function (data) { const f = JSON.parse(data); if (f.type?.startsWith('ui.')) window.uiFrames.push(f.type);
            if (f.type === 'ui.answer' && window.dropReceipt) {
              const receive = this.onmessage;
              this.onmessage = event => { if (JSON.parse(event.data).type !== 'ui.closed') receive(event); };
            }
            return send.call(this, data);
          };
          return true; })()""")
        browser("set", "viewport", "1280", "900")
        browser("set", "media", "light")
        submit("Browse fixture results")
        wait("Choose here")
        browser("fill", '[aria-label="Message Pi"]', "browser draft")
        assert evaluate("document.querySelector('.selection-panel') === null")
        click("button", "Choose here")
        wait("Browse issues" if case == "issues" else "Browse catalog")
        term = "Searchable" if case == "issues" else FIXTURE.MARKER
        browser("fill", '[aria-label="Search results"]', term)
        wait("1 of 2" if case == "issues" else "1 of 17")
        radio = '[role="radio"]'
        browser("focus", radio)
        browser("press", "Space")
        assert evaluate(f"document.querySelector('{radio}').getAttribute('aria-checked') === 'true'")
        if case == "reuse":
            browser("click", '[aria-label="Details for Ledger"]')
            browser("find", "text", "net", "click", "--exact")
            browser("find", "text", "posted", "click", "--exact")
            wait("d8 · net · posted")
            click("button", "Sort by Name")
            browser("fill", '[aria-label="Search results"]', "no such fixture")
            wait("Clear the filter to use your selected row.")
            assert evaluate("[...document.querySelectorAll('button')].find(b => b.textContent === 'Use selection').disabled")
            browser("fill", '[aria-label="Search results"]', term)
            wait("d8 · net · posted")
            refresh.write_text("refresh")
            wait("Fixture conversation updated")
            assert evaluate("document.activeElement.getAttribute('aria-label')") == "Search results"
            assert evaluate("document.activeElement.value") == term
            wait("d8 · net · posted")
        assert evaluate("window.uiFrames") == ["ui.open"]
        assert evaluate(f"!JSON.stringify([localStorage, sessionStorage, location.href]).includes({json.dumps(term)})")
        assert evaluate("document.querySelector('[aria-label=\"Message Pi\"]').value") == "browser draft"
        if screenshots and case == "reuse":
            browser("screenshot", str(screenshots / "catalog-desktop-light.png"))
        if case == "lost":
            evaluate("window.dropReceipt = true")
        expected_draft = "browser draft"
        expected_fields = ["net", "posted"] if case == "reuse" else []
        if case == "oversized":
            fields = ["界" * 100 + str(i) for i in range(64)]
            # Toggle real checkboxes, allowing React to commit each update before the next click.
            toggle = """async (start) => {
                const options = [...document.querySelectorAll('.selection-fields [role="checkbox"]')];
                for (const option of options.slice(start)) {
                    option.click();
                    await new Promise(requestAnimationFrame);
                }
                return options.filter(option => option.getAttribute('aria-checked') === 'true')
                    .map(option => option.parentElement.querySelector('label').textContent);
            }"""
            assert evaluate(f"({toggle})(0)") == fields
            click("button", "Use selection")
            assert evaluate("window.uiFrames") == ["ui.open"], "Oversized answer reached WebSocket.send"
            wait("Selection is too large. Choose fewer fields and try again.")
            assert evaluate("document.querySelector('.selection-panel').getAttribute('aria-busy')") == "false"
            assert evaluate(f"document.querySelector('{radio}').getAttribute('aria-checked') === 'true'")
            assert evaluate("document.querySelector('[aria-label=\"Search results\"]').value") == term
            assert evaluate("document.querySelectorAll('.selection-fields [aria-checked=true]').length") == 64
            assert evaluate("!document.body.innerText.includes('Selection unconfirmed.')")
            assert evaluate("document.querySelector('[aria-label=\"Message Pi\"]').value") == expected_draft
            assert not any(e["kind"] == "render" for e in FIXTURE.trace(root))
            expected_draft = "edited browser draft"
            browser("fill", '[aria-label="Message Pi"]', expected_draft)
            expected_fields = fields[:52]
            assert evaluate(f"({toggle})(52)") == expected_fields
        click("button", "Use selection")
        assert evaluate("window.uiFrames") == ["ui.open", "ui.answer"]
        if case == "lost":
            wait("Selection unconfirmed.")
            assert evaluate("document.querySelector('.selection-panel') === null")
            assert evaluate("window.uiFrames") == ["ui.open", "ui.answer"]
        else:
            wait("Selected ")
            assert evaluate("document.activeElement.getAttribute('aria-label')") == "Message Pi"
            assert evaluate("document.activeElement.value") == expected_draft
        result = until(lambda: next((e for e in FIXTURE.trace(root) if e["kind"] == "render"), None), "Pi tool result")
        assert result["draft"] == "DRAFT_IN_PROGRESS" and result["closed"], result
        expected = [92] if case in ("issues", "oversized") else ["d8"]
        action = json.loads(result["text"])
        assert (action["ids"], action["fields"]) == (expected, expected_fields), action
        assert len([e for e in FIXTURE.trace(root) if e["kind"] == "request"]) == 2
        if case == "lost":
            browser("reload")
            browser("wait", "--fn", "[...document.querySelectorAll('button')].some(b => b.textContent === 'Conversation' && b.offsetWidth)")
            click("button", "Conversation")
            wait("Browse fixture results")
            assert evaluate("!document.body.innerText.includes('Choose here')")
            assert len([e for e in FIXTURE.trace(root) if e["kind"] == "render"]) == 1
            print("PASS lost: Pi accepted once and Conversation did not retry without a receipt", flush=True)
            return
        submit({"reuse": "Where do I find fees?", "issues": "Use my issue selection"}.get(case, "Use my selection"))
        if case == "reuse":
            wait("Choose here")
            browser("set", "viewport", "390", "844")
            browser("set", "media", "dark")
            click("button", "Choose here")
            wait("Compare fee sources")
            wait("Posting date")
            assert evaluate("document.documentElement.scrollWidth === innerWidth")
            if screenshots:
                browser("screenshot", str(screenshots / "compare-narrow-dark.png"))
            browser("press", "Escape")
            wait("Selection cancelled.")
            until(lambda: len([e for e in FIXTURE.trace(root) if e["kind"] == "turn"]) == 2, "cancelled turn")
            assert json.loads([e for e in FIXTURE.trace(root) if e["kind"] == "render"][-1]["text"]) == {"cancelled": True}
        else:
            wait("Follow-up received")
        events = FIXTURE.trace(root)
        requests = [e for e in events if e["kind"] == "request"]
        assert [e["actions"] for e in requests] == [0, 0, 1], requests
        assert all(not e["marker"] and not e["padding"] for e in requests), requests
        assert len([e for e in events if e["kind"] == "capture"]) == 1, events
        if case == "reuse":
            capture = next(e for e in events if e["kind"] == "capture")
            assert not capture["markerText"] and capture["markerStructured"], capture
        if case == "oversized":
            print("PASS oversized: no frame sent for 64 fields, 52 fields submitted once after correction", flush=True)
        else:
            print(f"PASS {case}: packaged Conversation selection, Pi result and next prompt", flush=True)
    except BaseException as error:
        failures.append(error)
        if opened:
            try:
                (root / "snapshot.txt").write_text(browser("snapshot"))
            except Exception as snapshot_error:
                error.add_note(f"Snapshot failed: {snapshot_error}")
        raise
    finally:
        cleanup_errors = []

        def cleanup(label, action):
            try:
                action()
            except Exception as error:
                cleanup_errors.append(f"{label}: {error}")

        def close_terminal():
            if terminal.poll() is not None:
                return
            refresh.write_text("quit")
            try:
                terminal.wait(timeout=3)
            except subprocess.TimeoutExpired:
                stop(terminal)

        # close --all only stops existing sessions in this case's private socket directory.
        cleanup("Browser", lambda: browser("close", "--all"))
        if terminal is not None:
            cleanup("Pi", close_terminal)
        cleanup("PTY", lambda: os.close(control))
        if drain is not None:
            cleanup("PTY capture", lambda: drain.wait(timeout=5))
        cleanup("Console", lambda: stop(console))
        if failures:
            for error in cleanup_errors:
                failures[0].add_note(error)
        elif cleanup_errors:
            raise RuntimeError("Fixture cleanup failed: " + "\n".join(cleanup_errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", default=str(ROOT / "node_modules/.bin/pi"))
    parser.add_argument("--evidence", type=Path, required=True)
    cases = ["reuse", "issues", "lost", "oversized", "standalone-page", "harness-page", "result-tabs", "result-reconnect",
             "result-actions", "result-question", "result-overlap", "result-followup", "result-stale-label", "result-data-graph",
             "result-generated", "result-generated-question"]
    parser.add_argument("--case", choices=[*cases, "result-data-iris"], action="append")
    parser.add_argument("--browser-executable")
    args = parser.parse_args()
    args.evidence.mkdir(parents=True, exist_ok=True)
    evidence = args.evidence.resolve()
    with tempfile.TemporaryDirectory(dir=evidence, prefix="pack-") as temp:
        base = Path(temp)
        harness = pack(HARNESS, base / "harness")
        standalone = pack(STANDALONE, base / "standalone")
        FIXTURE.install_page_dependencies(standalone)
        (harness.parent / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
        assert (harness / "lib/session-chat.bundle.mjs").is_file()
        for case in args.case or cases:
            entries = ["page-slash", "page-skill", "page-natural"] if case == "standalone-page" else [case]
            for entry in entries:
                # Keep retained evidence at the requested path. Chrome uses TMPDIR for SingletonSocket.
                with tempfile.TemporaryDirectory(dir="/tmp", prefix="pi-ui-") as temp:
                    browser_tmp = Path(temp)
                    if case == "standalone-page":
                        run_result_page(evidence / f"standalone-{entry}", standalone, args.pi, args.browser_executable, entry, browser_tmp)
                    elif case == "harness-page":
                        run_result_page(evidence / case, standalone, args.pi, args.browser_executable, "page-natural", browser_tmp, harness=harness)
                    elif case == "result-tabs":
                        run_result_tabs(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-reconnect":
                        run_result_reconnect(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-actions":
                        run_result_actions(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-question":
                        run_result_question(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-overlap":
                        run_result_overlap(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-followup":
                        run_result_followup(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-stale-label":
                        run_result_stale_label(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case in {"result-data-graph", "result-data-iris"}:
                        run_result_data(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp, case.removeprefix("result-data-"))
                    elif case == "result-generated":
                        run_generated_update(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-generated-question":
                        run_result_question(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp, generated=True)
                    else:
                        run(evidence / case, harness, standalone, args.pi, case, evidence, args.browser_executable, browser_tmp)


if __name__ == "__main__":
    main()

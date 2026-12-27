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
        browser("tab", "new", "--label", "first", links[0])
        browser("wait", "--text", "3 of 3 rows")
        browser("fill", "#filter", "South")
        browser("press", "Enter")
        labels["first"] = observe("1 of 3 rows", "first", "Public readings", "South", ["South"], 1)
        return "/ui-gen Show another public table\r"

    def second(data):
        capture(data, "Lima is highest with 24.")
        assert urlsplit(links[0]).netloc == urlsplit(links[1]).netloc, "The two results used different listeners"
        browser("tab", "new", "--label", "second", links[1])
        browser("wait", "--text", "2 of 2 rows")
        browser("fill", "#filter", "Lima")
        browser("press", "Enter")
        labels["second"] = observe("1 of 2 rows", "second", "Public temperatures", "Lima", ["Lima"], 1)
        browser("tab", "new", "--label", "copy", links[0])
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
        output = FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "/ui-gen Show the public readings"],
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
        browser("open", link)
        browser("wait", "--fn", "window.resultReconnect?.epoch === 1 && !document.querySelector('#filter').disabled")
        label = browser("get", "text", "#instance-label")

        for epoch, expected in [(1, 409), (2, "rejected")]:
            new_filter = "North" if epoch == 1 else "West"
            browser("eval", "resultReconnect.hold()")
            edit_filter(browser, "South")
            browser("wait", "--fn", f"resultReconnect.heldEpoch === {epoch}")
            browser("eval", "resultReconnect.disconnect()")
            browser("wait", "--fn", f"resultReconnect.epoch === {epoch + 1} && !document.querySelector('#filter').disabled")
            edit_filter(browser, new_filter)
            browser("eval", f"resultReconnect.release({json.dumps(expected)})")
            browser("wait", "--fn", "resultReconnect.settled !== null")
            state = json.loads(browser("eval", "({epoch: resultReconnect.epoch, settled: resultReconnect.settled, deletes: resultReconnect.deletes, "
                                       "label: document.querySelector('#instance-label').textContent, filter: document.querySelector('#filter').value, "
                                       "status: document.querySelector('#status').textContent})"))
            print(f"result-reconnect: settled epoch {epoch} on epoch {epoch + 1}: {state}", flush=True)
            assert state == {"epoch": epoch + 1, "settled": expected, "deletes": 0, "label": label,
                             "filter": new_filter, "status": "1 of 3 rows"}, state
            browser("wait", f"#status[data-selection-version='{epoch}']")
            cell = browser("get", "text", "tbody tr:not([hidden]) td:first-child")
            assert cell.startswith(new_filter), cell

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


def run_result_question(root, standalone, pi, executable, browser_tmp, *, generated=False):
    def check(root, env, link):
        browser = stack.enter_context(result_browser(root, env, executable, browser_tmp))
        for tab in ("first", "second"):
            browser("tab", "new", "--label", tab, link)
            browser("wait", "--text", "Which year should Pi use?" if generated else "Which station should Pi use?")
            row = "1" if tab == "first" else "0"
            if generated:
                browser("find", "role", "button", "click", "--name", "Select 2025 (19)" if tab == "first" else "Select 2024 (12)", "--exact")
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
    link = None

    def button(name):
        browser("find", "role", "button", "click", "--name", name, "--exact")

    def select_year(year, version):
        button("Select 2024 (12)" if year == 2024 else "Select 2025 (19)")
        browser("wait", "--fn", f"document.querySelector('#status').dataset.selectionVersion === '{version}'")

    def start(data):
        nonlocal link
        link = FIXTURE.LINK.search(data).group().decode()
        for tab in ("first", "second"):
            browser("tab", "new", "--label", tab, link)
            browser("wait", "--text", "Initial readings")
        browser("tab", "first")
        browser("eval", "document.querySelector('button[data-pi-row]').click()")
        assert browser("get", "text", "#action-scope") == "R1.1 · 2 visible rows"
        select_year(2024, 1)
        select_year(2025, 2)
        button("Clear selection")
        browser("wait", "--fn", "document.querySelector('#status').dataset.selectionVersion === '3'")
        assert len([entry for entry in FIXTURE.trace(root) if entry["kind"] == "request"]) == 2
        select_year(2025, 4)
        return "/ui-ask R1.1 What stands out in this selection?\r"

    def from_browser(_data):
        button("Explain visible rows")
        browser("wait", "--text", "Selected year is 2025.")
        browser("fill", "#update-instruction", "Compare by year")
        button("Update view")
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
        assert browser("get", "text", "h1") == "Generated readings"
        assert browser("eval", "document.querySelector('#explanation').hidden") == "true"
        browser("tab", "new", "--label", "copy", link)
        browser("wait", "--text", "Initial readings")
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
        return "/ui-update R1.1 Change and clear\r"

    def finish(data):
        browser("wait", "--text", "The new view cleared an incompatible selection.")
        assert browser("get", "text", "h1") == "Revised readings"
        assert data.rfind(b"Result target R1.2") > data.rfind(b"Result target R1.1"), "Updating A changed the terminal target"
        return "/ui-ask R1.2 What stands out in this selection?\r"

    with result_browser(root, env, executable, browser_tmp) as browser:
        output = FIXTURE.terminal(command + ["--model", "synthetic-ui/fixture", "/ui-gen Show an interactive chart of public years"],
                                  root, env, [("Open local result R1", start), ("Pi sees R1.1: 2025.", from_browser),
                                  ("The result view could not be updated.", startup_failed),
                                  ("The result view could not be updated.", compile_failed),
                                  ("The public readings remain 12 and 19.", finish), ("Pi sees R1.2: 2024.", "/fixture-exit\r")],
                                  140, timeout=55)
    assert len(set(FIXTURE.LINK.findall(output))) == 1
    assert output.rfind(b"Result target R1.2") > output.rfind(b"Result target R1.1")
    entries = FIXTURE.trace(root)
    updates = [entry for entry in entries if entry["kind"] == "generated-update" and not entry["precedingTool"]]
    assert [entry["instruction"] for entry in updates] == ["Compare by year", "Change startup", "Change compile", "Change and clear"]
    assert all(entry["summary"]["tab"] == "R1.1" and entry["summary"]["sample"] == [["2025", "19"]] for entry in updates)
    assert not any(e["kind"] in {"mcp", "capture"} or e.get("resultCredential") for e in entries)
    print(f"result-generated: PASS ({root})", flush=True)

def run_result_followup(root, standalone, pi, executable, browser_tmp):
    env, command = FIXTURE.prepare(root, standalone, pi, "page-followup")
    question = "What is in this selection?"
    comparison = "/ui-compare R1.1 R2.1 Compare the readings"
    override = "/ui-ask R2.1 Explain this table"
    ordinary = "What is 2 + 2?"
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
        ("FIXTURE_READY_3", "How does this selection differ from the other group?\r"),
        ("Which two result tabs should Pi compare?", "\x15/ui-target R1.1\r"),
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
             "result-actions", "result-question", "result-followup", "result-generated", "result-generated-question"]
    parser.add_argument("--case", choices=cases, action="append")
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
                    elif case == "result-followup":
                        run_result_followup(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-generated":
                        run_generated_update(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp)
                    elif case == "result-generated-question":
                        run_result_question(evidence / case, standalone, args.pi, args.browser_executable, browser_tmp, generated=True)
                    else:
                        run(evidence / case, harness, standalone, args.pi, case, evidence, args.browser_executable, browser_tmp)


if __name__ == "__main__":
    main()

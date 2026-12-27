"""Installed Pi proof with a controlled, pinned local source and a loopback model transport."""
import csv
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

DRIVER = Path(__file__).resolve().parent / "fixtures/iris-driver.ts"
MARKER = re.compile(rb"iris-(sample|test-credential)-[0-9a-f-]{36}")
SOURCE = "ui_iris_summary"


def with_model(workspace, agent, pi, env, tools, admitted, allowed, expected):
    observed = []
    code = f"return await tools.{SOURCE}({{}})"

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            assert self.path == "/v1/chat/completions"
            assert not MARKER.search(raw), "restricted marker reached model transport"
            body = json.loads(raw)
            result = [message["content"] for message in body["messages"] if message["role"] == "tool"]
            observed.append(result)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if not result:
                parts = [({"role": "assistant", "tool_calls": [{"index": 0, "id": "call_iris", "type": "function",
                    "function": {"name": "codemode", "arguments": json.dumps({"code": code})}}]}, None), ({}, "tool_calls")]
            else:
                parts = [({"role": "assistant", "content": "Iris check finished."}, None), ({}, "stop")]
            for delta, reason in parts:
                event = {"id": "iris-fixture", "object": "chat.completion.chunk", "model": "proof", "created": 1,
                         "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
                self.wfile.write(f"data: {json.dumps(event)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

    with HTTPServer(("127.0.0.1", 0), Model) as server:
        model = {"baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions", "apiKey": "loopback-fixture",
                 "models": [{"id": "proof", "name": "Proof", "contextWindow": 32000, "maxTokens": 2000}]}
        (agent / "models.json").write_text(json.dumps({"providers": {"iris-local": model}}))
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            result = subprocess.run([pi, "--offline", "-nc", "-e", "builtin:codemode", "-e", str(DRIVER),
                "--tools", tools, "--model", "iris-local/proof", "--mode", "json", "/ui-gen Show the Iris summary."],
                cwd=workspace, env={**env, "UI_IRIS_MODEL_PORT": str(server.server_port)}, capture_output=True, timeout=25)
        finally:
            server.shutdown()
            thread.join()
    assert not MARKER.search(result.stdout + result.stderr), "restricted marker reached generic Pi output/logs"
    assert result.returncode == 0, MARKER.sub(b"[restricted]", (result.stderr or result.stdout)[-1400:]).decode(errors="replace")
    assert len(observed) == 2 and not observed[0] and len(observed[1]) == 1, "expected one tool result and two HTTP requests"
    assert b"Iris check finished." in result.stdout, "Pi did not finish the model turn"
    text = observed[1][0]
    if allowed:
        assert "Iris source unavailable." not in text, "Iris source unavailable. Check the pinned CSV hash."
        _, separator, payload = text.partition("\nOutput:\n")
        assert separator, "expected Codemode output frame in the model request"
        assert json.loads(payload) == expected, "Codemode and serialized model result must contain only computed totals"
    elif admitted:
        assert "Iris summary access denied" in text, text
    else:
        assert SOURCE in text and "Iris summary access denied" not in text, text

    histories = list((agent / "sessions").rglob("*.jsonl"))
    assert len(histories) == 1, "expected one persisted Pi session"
    for path in agent.parent.rglob("*"):
        if path.is_file():
            assert not MARKER.search(path.read_bytes()), "restricted marker reached disk"
    return len(observed)


def run_iris(case, evidence, packaged, pi, invoke):
    evidence.mkdir()
    trace = evidence / "trace.jsonl"
    trace.touch()
    csv_path = None
    expected = None
    projection = []
    if case == "iris":
        assert os.environ.get("UI_IRIS_CSV"), "UI_IRIS_CSV must point to the pinned Iris CSV"
        csv_path = Path(os.environ["UI_IRIS_CSV"]).resolve(strict=True)
        with csv_path.open(newline="") as data:
            rows = list(csv.DictReader(data))
        counts = {species: sum(row["species"] == species for row in rows)
                  for species in ("setosa", "versicolor", "virginica")}
        assert len(rows) == 150 and list(counts.values()) == [50, 50, 50], "unexpected pinned source baseline"
        expected = {"source": "seaborn-data/iris", "version": "71e2436a092d714350de0fc409ca8a8714e7e78f",
                    "total": len(rows), "counts": counts}
        projection = [{"petal_length_cm_rounded": int(float(row["petal_length"]) + 0.5)}
                      for row in [row for row in rows if row["species"] == "virginica"][:3]]
    scenarios = ("a", "b") if case == "iris" else (case.removeprefix("iris-"),)
    for scenario in scenarios:
        with tempfile.TemporaryDirectory(prefix="pi-iris-") as tmp:
            profile = Path(tmp)
            agent = profile / "agent"
            workspace = profile / "workspace"
            for directory in (agent, workspace, profile / "tmp"):
                directory.mkdir()
            fixture_trace = profile / "counts.jsonl"
            env = dict(PATH=os.environ["PATH"], HOME=str(profile), TMPDIR=str(profile / "tmp"),
                npm_config_cache=os.environ.get("npm_config_cache", str(profile / "npm")),
                UV_CACHE_DIR=os.environ.get("UV_CACHE_DIR", str(profile / "uv")),
                PI_CODING_AGENT_DIR=str(agent), PI_OFFLINE="1", UI_IRIS_CASE=scenario,
                UI_IRIS_TRACE=str(fixture_trace), UI_IRIS_CSV=str(csv_path or (profile / "unavailable.csv")),
                UI_IRIS_PACKAGE=str(packaged), UI_IRIS_EXPECTED=json.dumps(projection, separators=(",", ":")))
            (agent / "settings.json").write_text(json.dumps({"quietStartup": True, "defaultProjectTrust": "never",
                "codemode": {"mode": "only"}, "cacheWarming": {"enabled": False}}))
            invoke([pi, "install", str(packaged)], workspace, env)
            admitted = scenario != "admission"
            tools = f"codemode,{SOURCE}" if admitted else "codemode"
            try:
                requests = with_model(workspace, agent, pi, env, tools, admitted, scenario in ("a", "b"), expected)
            finally:
                # The driver records decisions and counts only. Treat any missing report as failure below.
                if fixture_trace.exists():
                    with trace.open("a") as output:
                        payload = fixture_trace.read_bytes()
                        assert not MARKER.search(payload), "redacted trace contains a restricted marker"
                        for line in payload.splitlines():
                            output.write(json.dumps({"identity": scenario, **json.loads(line)}) + "\n")
            report, = map(json.loads, fixture_trace.read_text().splitlines())
            assert report["unsafeResults"] == report["deniedConnections"] == 0 and report["summaryCalls"] == int(admitted), report
            assert report["checks"] >= {"admission": 0, "denied": 1, "a": 2, "b": 3}[scenario], report
            if scenario in ("admission", "denied"):
                assert report["checks"] == int(admitted), report
            assert (report["scopedReads"], report["deliveries"], len(report["denials"])) == (
                (4, 2, 18) if scenario == "a" else (0, 0, 2) if scenario == "b" else (0, 0, 0)), report
            print(f"{case}/{scenario}: PASS, {requests} loopback model requests, {report['summaryCalls']} tool calls, "
                  f"{report['scopedReads']} staged reads, {report['deliveries']} deliveries, {len(report['denials'])} refusals", flush=True)

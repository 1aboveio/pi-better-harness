"""Receive the platform opener argument without recording it."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

target = sys.argv[1] if len(sys.argv) == 2 else ""
reference = re.fullmatch(r"http://127\.0\.0\.1:(\d+)/#([a-f0-9-]{36})(?:\.([A-Za-z0-9_-]{43}))?", target)
receipt = {"reference": bool(reference), "credential": False, "authorized": False}
if reference:
    port, result, credential = reference.groups()
    receipt["credential"] = bool(credential)
    request = Request(f"http://127.0.0.1:{port}/result/{result}/instances", method="POST",
                      headers={"Authorization": f"Bearer {credential}"} if credential else {})
    opener = build_opener(ProxyHandler({}))
    try:
        with opener.open(request, timeout=2) as response:
            receipt["status"] = response.status
            instance = json.load(response)["instance"]
        with opener.open(Request(f"{request.full_url}/{instance['instanceId']}", method="DELETE",
                                 headers={"Authorization": f"Bearer {instance['token']}"}), timeout=2):
            receipt["authorized"] = True
    except HTTPError as error:
        receipt["status"] = error.code
    except Exception as error:
        receipt["failure"] = type(error).__name__
    if receipt["authorized"] and os.environ["UI_CLICK_BROWSER"]:
        try:
            probe = subprocess.run(["node", os.environ["UI_CLICK_BROWSER_SCRIPT"], os.environ["UI_CLICK_BROWSER"]],
                                   input=target, text=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=8)
            receipt["selected"] = probe.returncode == 0
        except subprocess.TimeoutExpired:
            receipt["selected"] = False

file = Path(os.environ["UI_CLICK_RECEIPT"])
pending = file.with_suffix(".tmp")
pending.write_text(json.dumps(receipt))
pending.replace(file)

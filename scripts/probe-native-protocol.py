#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Safe, read-only / invalid-ID probe of the local wx-bridge 原生内核 daemon.

Never uses a real contact or friend-request ID and never submits a valid
mutation. It reports whether the running binary exposes the native reject
extension, alongside baseline route/CLI evidence. Tokens are read from a private
file and never printed.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

INVALID_ID = "probe-invalid-id-not-a-real-request"


def http(base: str, token: str, method: str, path: str, body=None, headers=None, timeout=15):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(
        base.rstrip("/") + path,
        data=data,
        method=method,
        headers={"Authorization": "Bearer " + token, **({"Content-Type": "application/json"} if data else {}), **(headers or {})},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(262144)
            return response.status, _summary(raw), response.headers.get("Allow")
    except urllib.error.HTTPError as error:
        return error.code, _summary(error.read(262144)), error.headers.get("Allow")
    except Exception as error:  # network/protocol diagnostic only
        return 0, type(error).__name__, None


def _summary(raw: bytes):
    try:
        data = json.loads(raw)
        if isinstance(data, dict):
            if isinstance(data.get("error"), dict):
                return str(data["error"].get("code") or data["error"].get("message") or "error")
            if "ok" in data:
                return "ok" if data["ok"] else "not_ok"
            return sorted(data.keys())[:10]
        return type(data).__name__
    except Exception:
        return "non_json_response({} bytes)".format(len(raw))


def run_help(wx_bin: str):
    out = {}
    for key, args in (
        ("version", [wx_bin, "version", "--json"]),
        ("reject_help", [wx_bin, "contacts", "requests", "reject", "--help"]),
        ("accept_help", [wx_bin, "contacts", "requests", "accept", "--help"]),
    ):
        try:
            proc = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=8, encoding="utf-8", errors="replace")
            text = proc.stdout or ""
            if key == "version":
                try:
                    parsed = json.loads(text)
                    out[key] = {"returncode": proc.returncode, "version": parsed.get("version"), "apiVersion": parsed.get("apiVersion")}
                except Exception:
                    out[key] = {"returncode": proc.returncode, "version": None}
            else:
                out[key] = {"returncode": proc.returncode, "has_expected_version": "--expected-version" in text}
        except Exception as error:
            out[key] = {"returncode": None, "error": type(error).__name__}
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wx-bin", default="wx")
    parser.add_argument("--server", default="http://127.0.0.1:18990")
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--account", default="wxbridge")
    args = parser.parse_args()
    try:
        token = open(args.token_file, encoding="utf-8").read().strip()
    except OSError as error:
        print("cannot read token file: " + type(error).__name__, file=sys.stderr)
        return 2

    report = {"cli": run_help(args.wx_bin)}
    encl = "/v1/accounts/" + urllib.parse.quote(args.account, safe="")
    status, summary, _ = http(args.server, token, "GET", "/v1/status")
    report["daemon_status"] = {"status": status, "summary": summary}
    probes = [
        ("list_requests", "GET", encl + "/contact-requests?limit=1", None, None),
        ("bad_id_get", "GET", encl + "/contact-requests/" + INVALID_ID, None, None),
        ("accept_missing_version", "POST", encl + "/contact-requests/" + INVALID_ID + "/accept", {}, None),
        ("reject_invalid_id", "POST", encl + "/contact-requests/" + INVALID_ID + "/reject", {"expectedVersion": "probe"}, {"Idempotency-Key": "probe-invalid-reject-route-check"}),
        ("cancel_invalid_id", "POST", encl + "/contact-requests/" + INVALID_ID + "/cancel", {"expectedVersion": "probe"}, {"Idempotency-Key": "probe-invalid-cancel-route-check"}),
    ]
    for name, method, path, body, headers in probes:
        code, summary, allow = http(args.server, token, method, path, body, headers)
        report[name] = {"http": code, "summary": summary, "allow": allow}
    report["native_reject_route_present"] = report["reject_invalid_id"]["http"] != 404
    report["legacy_reject_unavailable"] = report["reject_invalid_id"]["http"] == 404
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

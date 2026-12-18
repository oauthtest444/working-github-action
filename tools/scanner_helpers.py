#!/usr/bin/env python3
"""Small helpers used by test-dom-hunter.sh and test-msg-hunter.sh."""

import argparse
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit


def iso_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_atomic(path, text):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".tmp-" + str(os.getpid()))
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, p)


def is_valid_http_url(raw):
    try:
        u = urlsplit(raw)
    except Exception:
        return False
    if u.scheme not in ("http", "https"):
        return False
    if not u.hostname:
        return False
    if any(ch.isspace() for ch in raw):
        return False
    return True


def read_lines(path):
    if not path:
        return []
    try:
        return Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
    except FileNotFoundError:
        return []


def cmd_inputs(args):
    skip = set()
    if args.skip:
        for line in read_lines(args.skip):
            s = line.strip()
            if s:
                skip.add(s)
    urls = []
    seen = set()
    for line in read_lines(args.input):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if not is_valid_http_url(s):
            continue
        if s in seen:
            continue
        seen.add(s)
        if s in skip:
            continue
        urls.append(s)

    if args.mode == "dom":
        text = "\n".join(urls) + ("\n" if urls else "")
    else:
        labs = [{"name": u, "url": u} for u in urls]
        text = json.dumps(labs, indent=2) + "\n"
    write_atomic(args.out, text)
    print(len(urls))


def cmd_fallback(args):
    started = iso_now()
    error = (args.error or "").strip()
    urls = []
    try:
        if args.mode == "dom":
            urls = [ln.strip() for ln in read_lines(args.urls_file) if ln.strip()]
        else:
            raw = json.loads(Path(args.urls_file).read_text(encoding="utf-8"))
            if isinstance(raw, list):
                urls = [str(item.get("url")) for item in raw if isinstance(item, dict) and item.get("url")]
    except Exception:
        urls = []

    results = []
    if error:
        for u in urls:
            if args.mode == "dom":
                try:
                    host = urlsplit(u).hostname or ""
                except Exception:
                    host = ""
                results.append({
                    "url": u,
                    "host": host,
                    "at": started,
                    "status": "ERROR",
                    "findings": [],
                    "notes": [],
                    "error": error,
                    "durationMs": 0,
                })
            else:
                results.append({
                    "name": u,
                    "url": u,
                    "category": "",
                    "expected": "",
                    "status": "ERROR",
                    "confirmed": 0,
                    "signals": 0,
                    "uniqueConfirmed": [],
                    "uniqueFlows": [],
                    "flows": 0,
                    "listeners": 0,
                    "probe": None,
                    "note": error,
                    "ms": 0,
                })

    if args.mode == "dom":
        payload = {
            "startedAt": started,
            "at": iso_now(),
            "total": len(results),
            "confirmed": 0,
            "flowOnly": 0,
            "noFinding": 0,
            "errors": len(results),
            "results": results,
        }
    else:
        payload = {
            "startedAt": started,
            "at": iso_now(),
            "total": len(results),
            "confirmed": 0,
            "deadlineReached": False,
            "results": results,
        }
    write_atomic(args.out, json.dumps(payload, indent=2) + "\n")


def cmd_meta(args):
    payload = {
        "startedAt": args.started_at or iso_now(),
        "finishedAt": args.finished_at or iso_now(),
        "pendingCount": int(args.pending_count or 0),
        "exitCode": int(args.exit_code),
        "deadlineReached": str(args.deadline_reached).lower() == "true",
        "error": (args.error or "").strip(),
    }
    write_atomic(args.out, json.dumps(payload, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_in = sub.add_parser("inputs")
    p_in.add_argument("--mode", choices=["dom", "msg"], required=True)
    p_in.add_argument("--input", required=True)
    p_in.add_argument("--skip", default="")
    p_in.add_argument("--out", required=True)
    p_in.set_defaults(func=cmd_inputs)

    p_fb = sub.add_parser("fallback")
    p_fb.add_argument("--mode", choices=["dom", "msg"], required=True)
    p_fb.add_argument("--urls-file", required=True)
    p_fb.add_argument("--out", required=True)
    p_fb.add_argument("--error", default="")
    p_fb.set_defaults(func=cmd_fallback)

    p_m = sub.add_parser("meta")
    p_m.add_argument("--out", required=True)
    p_m.add_argument("--started-at", default="")
    p_m.add_argument("--finished-at", default="")
    p_m.add_argument("--pending-count", default="0")
    p_m.add_argument("--exit-code", default="0")
    p_m.add_argument("--deadline-reached", default="false")
    p_m.add_argument("--error", default="")
    p_m.set_defaults(func=cmd_meta)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()

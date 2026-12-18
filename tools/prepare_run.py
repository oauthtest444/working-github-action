#!/usr/bin/env python3
"""Prepare a scan run: reset state, validate urls.txt, compute the time budget."""

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
STATE_DIR = ROOT / "state"
RUN_DIR = STATE_DIR / "run"
LOGS_DIR = STATE_DIR / "logs"

DEFAULT_BUDGET = 21300  # 5h55m
MIN_BUDGET = 15
MAX_BUDGET = 21300


def iso_utc(epoch):
    return datetime.fromtimestamp(epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def write_json(path, data):
    write_atomic(path, json.dumps(data, indent=2) + "\n")


def parse_budget(raw):
    raw = str(raw or "").strip()
    if not raw:
        return DEFAULT_BUDGET
    try:
        value = int(raw)
    except ValueError:
        print(f"Invalid budget_seconds={raw!r}; using default {DEFAULT_BUDGET}s")
        return DEFAULT_BUDGET
    if value < MIN_BUDGET:
        print(f"budget_seconds={value} is too low; using minimum {MIN_BUDGET}s")
        return MIN_BUDGET
    if value > MAX_BUDGET:
        print(f"budget_seconds={value} exceeds {MAX_BUDGET}s; clamping to {MAX_BUDGET}s")
        return MAX_BUDGET
    return value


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


def main():
    resume = os.environ.get("RESUME", "false").strip().lower() == "true"
    budget = parse_budget(os.environ.get("BUDGET_SECONDS_INPUT") or os.environ.get("RUN_BUDGET_SECONDS"))

    RUN_DIR.mkdir(parents=True, exist_ok=True)
    LOGS_DIR.mkdir(parents=True, exist_ok=True)

    # Remove transient per-run files for both fresh and resumed runs.
    for p in RUN_DIR.iterdir():
        if p.is_file() or p.is_symlink():
            p.unlink()
        elif p.is_dir():
            import shutil
            shutil.rmtree(p, ignore_errors=True)
    restart_marker = STATE_DIR / ".restart"
    if restart_marker.exists():
        restart_marker.unlink()

    if not resume:
        for name in ("dom-tested.txt", "msg-tested.txt", "progress.json", "chain.json"):
            p = STATE_DIR / name
            if p.exists():
                p.unlink()
        for p in STATE_DIR.glob("*.tmp"):
            p.unlink(missing_ok=True)

    urls_path = ROOT / "urls.txt"
    raw_lines = []
    if urls_path.exists():
        raw_lines = urls_path.read_text(encoding="utf-8", errors="replace").splitlines()

    valid = []
    seen = set()
    invalid = []
    duplicates = 0
    for idx, line in enumerate(raw_lines, 1):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if not is_valid_http_url(s):
            invalid.append(f"line {idx}: {s}")
            continue
        if s in seen:
            duplicates += 1
            continue
        seen.add(s)
        valid.append(s)

    canonical_urls = "\n".join(valid) + ("\n" if valid else "")
    write_atomic(urls_path, canonical_urls)
    write_atomic(RUN_DIR / "submitted-urls.txt", canonical_urls)
    write_atomic(RUN_DIR / "invalid-urls.txt", "\n".join(invalid) + ("\n" if invalid else ""))

    headers_path = ROOT / "headers.txt"
    headers_present = headers_path.exists() and headers_path.stat().st_size > 0

    now = time.time()
    started_at = iso_utc(now)
    deadline_epoch = int(now) + budget
    run_info = {
        "startedAt": started_at,
        "startedEpoch": int(now),
        "budgetSeconds": budget,
        "deadlineEpoch": deadline_epoch,
        "resume": resume,
        "urlsValid": len(valid),
        "urlsInvalid": len(invalid),
        "duplicatesRemoved": duplicates,
        "headersFilePresent": headers_present,
        "repository": os.environ.get("GITHUB_REPOSITORY", ""),
        "runId": os.environ.get("GITHUB_RUN_ID", ""),
        "runNumber": os.environ.get("GITHUB_RUN_NUMBER", ""),
        "runAttempt": os.environ.get("GITHUB_RUN_ATTEMPT", ""),
        "refName": os.environ.get("GITHUB_REF_NAME", ""),
        "sha": os.environ.get("GITHUB_SHA", ""),
        "actor": os.environ.get("GITHUB_ACTOR", ""),
    }
    write_json(RUN_DIR / "run-info.json", run_info)

    github_env = os.environ.get("GITHUB_ENV")
    env_lines = [
        f"RUN_DEADLINE_EPOCH={deadline_epoch}",
        f"RUN_BUDGET_SECONDS={budget}",
        f"RUN_STARTED_AT={started_at}",
        f"RUN_RESUME={'true' if resume else 'false'}",
    ]
    if github_env:
        with open(github_env, "a", encoding="utf-8") as fh:
            fh.write("\n".join(env_lines) + "\n")

    print(
        f"Run prepared: mode={'resume' if resume else 'fresh'}, "
        f"urls={len(valid)}, invalid={len(invalid)}, duplicates={duplicates}, "
        f"headers_file={'yes' if headers_present else 'no'}, budget={budget}s, "
        f"started={started_at}, deadline_epoch={deadline_epoch}"
    )
    if invalid:
        print(f"Warning: ignored {len(invalid)} invalid URL line(s); details will be included in results.md")


if __name__ == "__main__":
    main()

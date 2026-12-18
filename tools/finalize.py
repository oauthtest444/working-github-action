#!/usr/bin/env python3
"""Finalize a scan run: merge scanner results, update urls.txt/state, write reports."""

import json
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATE_DIR = ROOT / "state"
RUN_DIR = STATE_DIR / "run"

DOM_OK = {"CONFIRMED", "FLOW_ONLY", "NO_FINDING"}
MSG_OK = {"CONFIRMED", "SIGNAL_ONLY", "NO_FINDING"}
MAX_LISTED = 100


def iso_utc(epoch=None):
    dt = datetime.fromtimestamp(time.time() if epoch is None else epoch, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def read_lines(path):
    try:
        return [ln.strip() for ln in path.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()]
    except FileNotFoundError:
        return []


def read_json(path, fallback):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data
    except Exception:
        return fallback


def write_atomic(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def write_json(path, data):
    write_atomic(path, json.dumps(data, indent=2) + "\n")


def clean(value):
    return " ".join(str(value if value is not None else "").replace("\r", " ").replace("\n", " ").split())


def code(value, limit=300):
    s = clean(value)
    if len(s) > limit:
        s = s[: limit - 1] + "…"
    return "`" + s.replace("`", "'") + "`"


def cell(value, limit=200):
    s = clean(value)
    if len(s) > limit:
        s = s[: limit - 1] + "…"
    return s.replace("|", "\\|")


def parse_time(raw):
    if not raw:
        return None
    s = str(raw).strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None


def format_duration(start, end):
    if not start or not end:
        return "unknown"
    secs = max(0, int((end - start).total_seconds()))
    h, rem = divmod(secs, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}h {m}m {s}s"
    if m:
        return f"{m}m {s}s"
    return f"{s}s"


def merge_ordered(base_lines, tested_set, submitted):
    out = []
    seen = set()
    for url in base_lines:
        if url in tested_set and url not in seen:
            out.append(url)
            seen.add(url)
    for url in submitted:
        if url in tested_set and url not in seen:
            out.append(url)
            seen.add(url)
    for url in sorted(tested_set - seen):
        out.append(url)
        seen.add(url)
    return out


def is_qualified_cspt(finding):
    if not isinstance(finding, dict):
        return False
    ftype = str(finding.get("type") or "")
    if not ftype.startswith("CSPT"):
        return False
    evidence = finding.get("evidence") if isinstance(finding.get("evidence"), dict) else {}
    taint = str(evidence.get("taint") or "")
    marker = str(evidence.get("marker") or "")
    sink = str(finding.get("sink") or "")
    if not marker or taint not in ("marker", "variant", "driver-marker"):
        return False
    return bool(re.match(r"^request path:\s*(POST|PUT|PATCH|DELETE)\b", sink, re.I))


def dom_is_confirmed(finding):
    if not isinstance(finding, dict):
        return False
    ftype = str(finding.get("type") or "")
    execution = finding.get("execution") or {}
    # CSPT counts only when the runtime canary marker reached the path of a
    # state-changing API request. Unverified flow-only CSPT stays unconfirmed.
    if ftype.startswith("CSPT"):
        return is_qualified_cspt(finding)
    return isinstance(execution, dict) and execution.get("status") == "confirmed"


def extract_dom_confirmed(url, result):
    items = []
    findings = result.get("findings") if isinstance(result, dict) else None
    if not isinstance(findings, list):
        return items
    for f in findings:
        if not dom_is_confirmed(f):
            continue
        route = clean(f.get("route") or url)
        ftype = clean(f.get("type") or "DOM finding")
        execution = f.get("execution") if isinstance(f.get("execution"), dict) else {}
        evidence_obj = f.get("evidence") if isinstance(f.get("evidence"), dict) else {}

        if ftype.startswith("CSPT"):
            confirmation = "Confirmed (runtime canary marker reached a state-changing JSON API request path; server-side impact not verified)"
            status = "confirmed"
            verdict = ""
        else:
            status = clean(execution.get("status") or "confirmed")
            verdict = clean(execution.get("verdict") or "")
            confirmation = f"Confirmed (DOM XSS execution probe status: {status}"
            if verdict:
                confirmation += f"; verdict: {verdict}"
            confirmation += ")"

        evidence_parts = []
        if execution.get("method"):
            evidence_parts.append("method: " + clean(execution.get("method")))
        if execution.get("payload"):
            evidence_parts.append("payload: " + code(execution.get("payload"), 240))
        if execution.get("reason"):
            evidence_parts.append("probe reason: " + clean(execution.get("reason"))[:300])
        attempts = execution.get("attempts") if isinstance(execution.get("attempts"), list) else []
        confirmed_attempts = [a for a in attempts if isinstance(a, dict) and a.get("confirmed")]
        if confirmed_attempts:
            a = confirmed_attempts[0]
            parts = [
                "kind=" + clean(a.get("kind") or ""),
                "sourceRead=" + str(bool(a.get("sourceRead"))),
                "reachedSink=" + str(bool(a.get("reachedSink"))),
                "rawPayloadInSink=" + str(bool(a.get("rawPayloadInSink"))),
            ]
            if a.get("csp"):
                parts.append("csp=" + clean(a.get("csp"))[:160])
            evidence_parts.append("confirmed attempt: " + ", ".join(parts))
        if evidence_obj.get("value"):
            evidence_parts.append("observed value: " + code(evidence_obj.get("value"), 240))
        if ftype.startswith("CSPT"):
            if evidence_obj.get("taint"):
                evidence_parts.append("taint: " + clean(evidence_obj.get("taint")))
            if evidence_obj.get("marker"):
                evidence_parts.append("marker: " + clean(evidence_obj.get("marker")))
        if f.get("confidence"):
            evidence_parts.append("confidence: " + clean(f.get("confidence")))

        items.append({
            "scanner": "DOM Hunter",
            "url": route or clean(url),
            "submitted_url": url,
            "type": ftype,
            "source": clean(f.get("source") or ""),
            "sink": clean(f.get("sink") or ""),
            "confirmation": confirmation,
            "evidence": "; ".join(evidence_parts) if evidence_parts else "See DOM Hunter run artifact for details.",
            "key": ("dom", route or url, ftype, clean(f.get("source") or ""), clean(f.get("sink") or "")),
        })
    return items


def extract_msg_confirmed(url, result):
    items = []
    if not isinstance(result, dict):
        return items
    flows = result.get("uniqueFlows")
    if not isinstance(flows, list) or not flows:
        flows = result.get("uniqueConfirmed")
    if not isinstance(flows, list):
        return items
    for f in flows:
        if not isinstance(f, dict):
            continue
        # Defensive restatement of the strict confirmation rule.
        if f.get("executed") is not True or f.get("selfExecuted") is True:
            continue
        sink_value = f.get("sinkValue")
        if not isinstance(sink_value, str) or not sink_value:
            continue
        route = clean(f.get("route") or url)
        ftype = clean(f.get("type") or "postMessage DOM XSS")
        evidence_parts = []
        if f.get("source"):
            evidence_parts.append("source: " + code(f.get("source"), 160))
        if f.get("sink"):
            evidence_parts.append("sink: " + code(f.get("sink"), 160))
        if f.get("probeType"):
            evidence_parts.append("probe type: " + code(f.get("probeType"), 80))
        if f.get("probeChannel"):
            evidence_parts.append("channel: " + code(f.get("probeChannel"), 80))
        if f.get("messageOrigin"):
            evidence_parts.append("messageOrigin: " + code(f.get("messageOrigin"), 160))
        if f.get("guard") and isinstance(f.get("guard"), dict) and f["guard"].get("handler"):
            evidence_parts.append("handler: " + code(f["guard"].get("handler"), 160))
        evidence_parts.append("executed token present in sinkValue: " + code(sink_value, 240))
        items.append({
            "scanner": "MSG Hunter",
            "url": route or clean(url),
            "submitted_url": url,
            "type": ftype,
            "source": clean(f.get("source") or ""),
            "sink": clean(f.get("sink") or ""),
            "confirmation": "Confirmed (executed=true, selfExecuted=false, non-empty sinkValue)",
            "evidence": "; ".join(evidence_parts),
            "key": (
                "msg", route or url, clean(f.get("source") or ""), clean(f.get("sink") or ""),
                clean(f.get("probeType") or ""), sink_value,
            ),
        })
    return items


def scanner_error_text(result):
    if not isinstance(result, dict):
        return "invalid result"
    for key in ("error", "note"):
        v = result.get(key)
        if v:
            return clean(v)
    notes = result.get("notes")
    if isinstance(notes, list) and notes:
        return clean("; ".join(str(x) for x in notes))
    return clean(result.get("status") or "scan error")


def result_is_budget_interrupted(result):
    if not isinstance(result, dict):
        return False
    if result.get("deadline") is True:
        return True
    text = (str(result.get("error") or "") + " " + str(result.get("note") or "")).lower()
    return "budget" in text or "deadline" in text


def build_results_md(ctx):
    lines = []
    add = lines.append

    add("# Scan Results")
    add("")
    if ctx["run_url"]:
        add(f"- **Workflow run:** [#{ctx['run_number'] or ctx['run_id']}]({ctx['run_url']}) (run id `{ctx['run_id']}`)")
    else:
        add(f"- **Workflow run id:** `{ctx['run_id'] or 'local'}`")
    add(f"- **Trigger mode:** {'Continuation (resume=true)' if ctx['resumed'] else 'Fresh scan'}")
    add(f"- **Workflow status:** {ctx['status_text']}")
    add(f"- **Scan started:** {ctx['started_at']}")
    add(f"- **Scan completed:** {ctx['completed_at']}")
    add(f"- **Elapsed:** {ctx['elapsed']}")
    add("")
    add("## Summary")
    add("")
    add("| Metric | Count |")
    add("|---|---:|")
    add(f"| Total URLs submitted for scanning | {ctx['total_submitted']} |")
    add(f"| URLs successfully tested (both scanners) | {ctx['tested_ok']} |")
    add(f"| URLs remaining untested | {ctx['remaining_count']} |")
    add(f"| Confirmed findings | {ctx['confirmed_total']} |")
    add(f"| Failed / errored URLs | {ctx['failed_count']} |")
    add(f"| Invalid input lines | {ctx['invalid_count']} |")
    add(f"| Continuation scheduled | {'Yes' if ctx['continuation'] else 'No'} |")
    add("")
    add(
        "A URL counts as successfully tested only when both DOM Hunter and MSG Hunter completed it "
        "without an `ERROR` result (across this run chain). Unconfirmed flows/signals are never counted "
        "as confirmed findings."
    )
    add("")

    add("## DOM Hunter Results")
    add("")
    d = ctx["dom"]
    add(f"- **URLs with a result this run:** {d['result_count']}")
    add(f"- **Status breakdown this run:** CONFIRMED {d['confirmed_count']}, FLOW_ONLY {d['flow_only_count']}, NO_FINDING {d['no_finding_count']}, ERROR {d['error_count']}")
    add(f"- **Submitted URLs with successful DOM Hunter coverage:** {d['covered_submitted']}/{ctx['total_submitted']}")
    add(f"- **Confirmed findings this run:** {len(ctx['dom_confirmed'])}")
    if d["flow_only_urls"]:
        add(f"- **Unconfirmed flow-only URLs (not confirmed vulnerabilities):** {len(d['flow_only_urls'])}")
        for u in d["flow_only_urls"][:MAX_LISTED]:
            add(f"  - {code(u, 400)}")
        if len(d["flow_only_urls"]) > MAX_LISTED:
            add(f"  - … and {len(d['flow_only_urls']) - MAX_LISTED} more")
    if d["errors"]:
        add(f"- **Errors this run:** {len(d['errors'])}")
        for e in d["errors"][:MAX_LISTED]:
            add(f"  - {code(e['url'], 300)} — {clean(e['error'])[:300]}")
        if len(d["errors"]) > MAX_LISTED:
            add(f"  - … and {len(d['errors']) - MAX_LISTED} more")
    if d["meta"].get("error"):
        add(f"- **Scanner startup/runtime error:** {clean(d['meta'].get('error'))[:300]}")
    add("")

    add("## MSG Hunter Results")
    add("")
    m = ctx["msg"]
    add(f"- **URLs with a result this run:** {m['result_count']}")
    add(f"- **Status breakdown this run:** CONFIRMED {m['confirmed_count']}, SIGNAL_ONLY {m['signal_only_count']}, NO_FINDING {m['no_finding_count']}, ERROR {m['error_count']}")
    add(f"- **Submitted URLs with successful MSG Hunter coverage:** {m['covered_submitted']}/{ctx['total_submitted']}")
    add(f"- **Confirmed findings this run:** {len(ctx['msg_confirmed'])}")
    if m["signal_only_urls"]:
        add(f"- **Unconfirmed signal-only URLs (not confirmed vulnerabilities):** {len(m['signal_only_urls'])}")
        for u in m["signal_only_urls"][:MAX_LISTED]:
            add(f"  - {code(u, 400)}")
        if len(m["signal_only_urls"]) > MAX_LISTED:
            add(f"  - … and {len(m['signal_only_urls']) - MAX_LISTED} more")
    if m["errors"]:
        add(f"- **Errors this run:** {len(m['errors'])}")
        for e in m["errors"][:MAX_LISTED]:
            add(f"  - {code(e['url'], 300)} — {clean(e['error'])[:300]}")
        if len(m["errors"]) > MAX_LISTED:
            add(f"  - … and {len(m['errors']) - MAX_LISTED} more")
    if m["meta"].get("error"):
        add(f"- **Scanner startup/runtime error:** {clean(m['meta'].get('error'))[:300]}")
    add("")

    add("## Confirmed Findings")
    add("")
    if ctx["confirmed_total"]:
        add(f"{ctx['confirmed_total']} confirmed finding(s) recorded in `confirmed-findings.md` (DOM Hunter: {len(ctx['dom_confirmed'])}, MSG Hunter: {len(ctx['msg_confirmed'])}).")
    else:
        add("No confirmed findings in this run. See `confirmed-findings.md`.")
    add("")

    add("## Failed / Errored URLs")
    add("")
    if ctx["failures"]:
        add("| URL | Scanner | Error |")
        add("|---|---|---|")
        for f in ctx["failures"][:MAX_LISTED]:
            add(f"| {cell(f['url'], 350)} | {cell(f['scanner'])} | {cell(f['error'], 300)} |")
        if len(ctx["failures"]) > MAX_LISTED:
            add("")
            add(f"… and {len(ctx['failures']) - MAX_LISTED} more.")
    else:
        add("None.")
    add("")
    if ctx["invalid"]:
        add("### Invalid input lines")
        add("")
        for line in ctx["invalid"][:MAX_LISTED]:
            add(f"- {code(line, 350)}")
        if len(ctx["invalid"]) > MAX_LISTED:
            add(f"- … and {len(ctx['invalid']) - MAX_LISTED} more")
        add("")

    add("## Time-Budget Interrupted URLs")
    add("")
    if ctx["budget_interrupted"]:
        add(f"{len(ctx['budget_interrupted'])} scanner/URL attempt(s) stopped by the time budget; those URLs remain in `urls.txt`:")
        add("")
        for item in ctx["budget_interrupted"][:MAX_LISTED]:
            add(f"- {item}")
        if len(ctx["budget_interrupted"]) > MAX_LISTED:
            add(f"- … and {len(ctx['budget_interrupted']) - MAX_LISTED} more")
    elif ctx["not_reached_counts"]["dom"] or ctx["not_reached_counts"]["msg"]:
        add(
            f"Not reached before the budget stop: DOM Hunter {ctx['not_reached_counts']['dom']}, "
            f"MSG Hunter {ctx['not_reached_counts']['msg']} URL(s). These URLs remain in `urls.txt`."
        )
    else:
        add("None.")
    add("")

    add("## Remaining Untested URLs")
    add("")
    if ctx["remaining"]:
        add(f"{len(ctx['remaining'])} URL(s) remain in `urls.txt`:")
        add("")
        for u in ctx["remaining"][:MAX_LISTED]:
            add(f"- {code(u, 400)}")
        if len(ctx["remaining"]) > MAX_LISTED:
            add(f"- … and {len(ctx['remaining']) - MAX_LISTED} more")
    else:
        add("None — all submitted URLs were successfully tested.")
    add("")

    add("## Continuation")
    add("")
    if ctx["continuation"]:
        add(
            f"The {ctx['budget']}s time budget was reached with {ctx['remaining_count']} untested URL(s) remaining. "
            "A new workflow run was scheduled with `resume=true` and the remaining `urls.txt`."
        )
    elif ctx["remaining_count"]:
        add(
            "The time budget was not reached, so no automatic continuation was scheduled. "
            "See errors above and re-run manually after fixing the issue."
        )
    else:
        add("No continuation needed; all submitted URLs are complete.")
    add("")
    return "\n".join(lines)


def build_confirmed_md(ctx):
    lines = []
    add = lines.append

    add("# Confirmed Findings")
    add("")
    if ctx["run_url"]:
        add(f"- **Workflow run:** [#{ctx['run_number'] or ctx['run_id']}]({ctx['run_url']})")
    add(f"- **Scan started:** {ctx['started_at']}")
    add(f"- **Scan completed:** {ctx['completed_at']}")
    add(f"- **Confirmed findings in this run:** {ctx['confirmed_total']} (DOM Hunter: {len(ctx['dom_confirmed'])}, MSG Hunter: {len(ctx['msg_confirmed'])})")
    add("")
    add(
        "> Only findings confirmed by the scanners' runtime verification checks are listed here. "
        "Unconfirmed flows, signal-only observations, and scanner errors are excluded and kept in `results.md`."
    )
    add("")

    for scanner_name, items in (("DOM Hunter", ctx["dom_confirmed"]), ("MSG Hunter", ctx["msg_confirmed"])):
        add(f"## {scanner_name}")
        add("")
        if not items:
            add(f"No confirmed {scanner_name} findings in this run.")
            add("")
            continue
        for idx, item in enumerate(items, 1):
            add(f"### {idx}. [{clean(item['type'])}] {clean(item['url'])}")
            add("")
            add(f"- **Affected URL:** {clean(item['url'])}")
            add(f"- **Vulnerability type:** {clean(item['type'])}")
            add(f"- **Scanner:** {item['scanner']}")
            add(f"- **Confirmation status:** {clean(item['confirmation'])}")
            if item.get("source"):
                add(f"- **Source:** {code(item['source'], 300)}")
            if item.get("sink"):
                add(f"- **Sink:** {code(item['sink'], 300)}")
            add(f"- **Relevant evidence:** {clean(item['evidence'])[:1500]}")
            add("")
    return "\n".join(lines)


def main():
    run_info = read_json(RUN_DIR / "run-info.json", {}) or {}
    submitted = read_lines(RUN_DIR / "submitted-urls.txt")
    submitted_set = set(submitted)
    invalid = read_lines(RUN_DIR / "invalid-urls.txt")

    dom_meta = read_json(RUN_DIR / "dom-hunter.meta.json", {}) or {}
    msg_meta = read_json(RUN_DIR / "msg-hunter.meta.json", {}) or {}
    dom_json = read_json(RUN_DIR / "dom-hunter.json", {"results": []}) or {}
    msg_json = read_json(RUN_DIR / "msg-hunter.json", {"results": []}) or {}

    dom_results = dom_json.get("results") if isinstance(dom_json, dict) else []
    if not isinstance(dom_results, list):
        dom_results = []
    msg_results = msg_json.get("results") if isinstance(msg_json, dict) else []
    if not isinstance(msg_results, list):
        msg_results = []

    dom_before_lines = read_lines(STATE_DIR / "dom-tested.txt")
    msg_before_lines = read_lines(STATE_DIR / "msg-tested.txt")
    dom_before = set(dom_before_lines)
    msg_before = set(msg_before_lines)
    dom_tested = set(dom_before)
    msg_tested = set(msg_before)

    dom_by_url = {}
    for r in dom_results:
        if isinstance(r, dict) and r.get("url"):
            dom_by_url[str(r["url"]).strip()] = r
    msg_by_url = {}
    for r in msg_results:
        if isinstance(r, dict) and r.get("url"):
            msg_by_url[str(r["url"]).strip()] = r

    for url, r in dom_by_url.items():
        if url in submitted_set and str(r.get("status") or "").upper() in DOM_OK:
            dom_tested.add(url)
    for url, r in msg_by_url.items():
        if url in submitted_set and str(r.get("status") or "").upper() in MSG_OK:
            msg_tested.add(url)

    fully_tested = dom_tested & msg_tested
    remaining = [u for u in submitted if u not in fully_tested]
    tested_ok = len(submitted) - len(remaining)

    # Persist tested lists for continuation skip logic.
    dom_tested_order = merge_ordered(dom_before_lines, dom_tested, submitted)
    msg_tested_order = merge_ordered(msg_before_lines, msg_tested, submitted)
    write_atomic(STATE_DIR / "dom-tested.txt", "\n".join(dom_tested_order) + ("\n" if dom_tested_order else ""))
    write_atomic(STATE_DIR / "msg-tested.txt", "\n".join(msg_tested_order) + ("\n" if msg_tested_order else ""))

    # Update urls.txt to only the remaining untested URLs.
    write_atomic(ROOT / "urls.txt", "\n".join(remaining) + ("\n" if remaining else ""))

    def analyze_dom():
        errs = []
        flow_only = []
        counts = {"CONFIRMED": 0, "FLOW_ONLY": 0, "NO_FINDING": 0, "ERROR": 0}
        result_count = 0
        budget_interrupted = []
        for url in submitted:
            r = dom_by_url.get(url)
            if not r:
                continue
            result_count += 1
            status = str(r.get("status") or "").upper()
            # Derive confirmed status from qualified findings too, so a
            # runtime-verified CSPT inside a result is not lost if an older
            # runner labeled the URL flow-only.
            if status == "FLOW_ONLY" and extract_dom_confirmed(url, r):
                status = "CONFIRMED"
            if status in counts:
                counts[status] += 1
            if status == "FLOW_ONLY":
                flow_only.append(url)
            elif status == "ERROR":
                if result_is_budget_interrupted(r):
                    budget_interrupted.append(("dom", url, scanner_error_text(r)))
                else:
                    errs.append({"url": url, "scanner": "DOM Hunter", "error": scanner_error_text(r)})
        return {
            "result_count": result_count,
            "confirmed_count": counts["CONFIRMED"],
            "flow_only_count": counts["FLOW_ONLY"],
            "no_finding_count": counts["NO_FINDING"],
            "error_count": counts["ERROR"],
            "flow_only_urls": flow_only,
            "errors": errs,
            "budget_interrupted": budget_interrupted,
            "covered_submitted": sum(1 for u in submitted if u in dom_tested),
            "meta": dom_meta,
        }

    def analyze_msg():
        errs = []
        signal_only = []
        counts = {"CONFIRMED": 0, "SIGNAL_ONLY": 0, "NO_FINDING": 0, "ERROR": 0}
        result_count = 0
        budget_interrupted = []
        for url in submitted:
            r = msg_by_url.get(url)
            if not r:
                continue
            result_count += 1
            status = str(r.get("status") or "").upper()
            if status in counts:
                counts[status] += 1
            if status == "SIGNAL_ONLY":
                signal_only.append(url)
            elif status == "ERROR":
                if result_is_budget_interrupted(r):
                    budget_interrupted.append(("msg", url, scanner_error_text(r)))
                else:
                    errs.append({"url": url, "scanner": "MSG Hunter", "error": scanner_error_text(r)})
        return {
            "result_count": result_count,
            "confirmed_count": counts["CONFIRMED"],
            "signal_only_count": counts["SIGNAL_ONLY"],
            "no_finding_count": counts["NO_FINDING"],
            "error_count": counts["ERROR"],
            "signal_only_urls": signal_only,
            "errors": errs,
            "budget_interrupted": budget_interrupted,
            "covered_submitted": sum(1 for u in submitted if u in msg_tested),
            "meta": msg_meta,
        }

    dom_info = analyze_dom()
    msg_info = analyze_msg()

    now = time.time()
    completed_at = iso_utc(now)
    deadline_epoch = float(run_info.get("deadlineEpoch") or os.environ.get("RUN_DEADLINE_EPOCH") or 0)
    started_at = run_info.get("startedAt") or os.environ.get("RUN_STARTED_AT") or completed_at
    started_dt = parse_time(started_at)
    completed_dt = parse_time(completed_at)

    dom_deadline_flag = bool(dom_meta.get("deadlineReached")) or bool(dom_json.get("deadlineReached") if isinstance(dom_json, dict) else False)
    msg_deadline_flag = bool(msg_meta.get("deadlineReached")) or bool(msg_json.get("deadlineReached") if isinstance(msg_json, dict) else False)
    any_result_deadline = any(result_is_budget_interrupted(r) for r in list(dom_results) + list(msg_results))
    time_expired = deadline_epoch > 0 and now >= deadline_epoch - 15
    budget_reached = bool(time_expired or dom_deadline_flag or msg_deadline_flag or any_result_deadline)

    failures = []
    failures.extend(dom_info["errors"])
    failures.extend(msg_info["errors"])

    # Missing results handling.
    not_reached = {"dom": 0, "msg": 0}
    for url in submitted:
        if url not in dom_by_url and url not in dom_before and url not in dom_tested:
            if budget_reached:
                not_reached["dom"] += 1
            else:
                failures.append({"url": url, "scanner": "DOM Hunter", "error": "no result produced (scanner stopped or crashed)"})
        if url not in msg_by_url and url not in msg_before and url not in msg_tested:
            if budget_reached:
                not_reached["msg"] += 1
            else:
                failures.append({"url": url, "scanner": "MSG Hunter", "error": "no result produced (scanner stopped or crashed)"})

    # Scanner-level failures reported by wrapper scripts.
    scanner_crashed = False
    for name, meta in (("DOM Hunter", dom_meta), ("MSG Hunter", msg_meta)):
        if meta.get("error"):
            failures.append({"url": "(scanner)", "scanner": name, "error": clean(meta.get("error"))})
            scanner_crashed = True
        exit_code = meta.get("exitCode")
        if isinstance(exit_code, int) and exit_code != 0:
            if not meta.get("deadlineReached") and not budget_reached:
                failures.append({"url": "(scanner)", "scanner": name, "error": f"scanner exited with code {exit_code}"})
                scanner_crashed = True

    for line in invalid:
        failures.append({"url": "(input)", "scanner": "Input validation", "error": f"invalid URL line ignored — {clean(line)}"})

    dom_confirmed = []
    seen_keys = set()
    dom_confirmed_seen_route = 0
    for url in submitted:
        r = dom_by_url.get(url)
        if not r:
            continue
        for item in extract_dom_confirmed(url, r):
            if item["key"] in seen_keys:
                continue
            seen_keys.add(item["key"])
            dom_confirmed.append(item)

    msg_confirmed = []
    for url in submitted:
        r = msg_by_url.get(url)
        if not r:
            continue
        for item in extract_msg_confirmed(url, r):
            if item["key"] in seen_keys:
                continue
            seen_keys.add(item["key"])
            msg_confirmed.append(item)

    confirmed_total = len(dom_confirmed) + len(msg_confirmed)

    remaining_count = len(remaining)
    continuation = bool(remaining_count > 0 and budget_reached)

    # Build readable budget-interrupted summary.
    budget_interrupted = []
    for kind, url, err in dom_info["budget_interrupted"] + msg_info["budget_interrupted"]:
        scanner = "DOM Hunter" if kind == "dom" else "MSG Hunter"
        budget_interrupted.append(f"{scanner}: {code(url, 350)} — {clean(err)[:240]}")
    for scanner, key in (("DOM Hunter", "dom"), ("MSG Hunter", "msg")):
        if not_reached[key]:
            budget_interrupted.append(
                f"{scanner}: {not_reached[key]} submitted URL(s) not reached before the time budget stop"
            )

    if continuation:
        status_text = (
            f"Partial — time budget reached; {remaining_count} URL(s) remaining and queued for automatic continuation"
        )
    elif not submitted:
        status_text = "No URLs to scan" + (" (with input errors)" if failures else "")
    elif remaining_count == 0 and not failures and not scanner_crashed:
        status_text = "Completed — all submitted URLs were successfully tested"
    elif remaining_count == 0:
        status_text = "Completed with errors — all submitted URLs were processed, but some errors occurred"
    else:
        status_text = (
            f"Stopped with errors — {remaining_count} URL(s) remain untested; no automatic continuation scheduled"
        )

    server = os.environ.get("GITHUB_SERVER_URL", "")
    repo = os.environ.get("GITHUB_REPOSITORY", run_info.get("repository") or "")
    run_id = os.environ.get("GITHUB_RUN_ID", run_info.get("runId") or "")
    run_number = os.environ.get("GITHUB_RUN_NUMBER", run_info.get("runNumber") or "")
    run_url = f"{server}/{repo}/actions/runs/{run_id}" if server and repo and run_id else ""

    ctx = {
        "run_url": run_url,
        "run_id": run_id,
        "run_number": run_number,
        "resumed": bool(run_info.get("resume")) or os.environ.get("RUN_RESUME") == "true",
        "budget": run_info.get("budgetSeconds") or os.environ.get("RUN_BUDGET_SECONDS") or 21300,
        "status_text": status_text,
        "started_at": started_at,
        "completed_at": completed_at,
        "elapsed": format_duration(started_dt, completed_dt),
        "total_submitted": len(submitted),
        "tested_ok": tested_ok,
        "remaining_count": remaining_count,
        "remaining": remaining,
        "confirmed_total": confirmed_total,
        "dom_confirmed": dom_confirmed,
        "msg_confirmed": msg_confirmed,
        "failed_count": len(failures),
        "failures": failures,
        "invalid": invalid,
        "invalid_count": len(invalid),
        "dom": dom_info,
        "msg": msg_info,
        "continuation": continuation,
        "budget_interrupted": budget_interrupted,
        "not_reached_counts": not_reached,
    }

    results_md = build_results_md(ctx)
    confirmed_md = build_confirmed_md(ctx)
    write_atomic(ROOT / "results.md", results_md + "\n")
    write_atomic(ROOT / "confirmed-findings.md", confirmed_md + "\n")
    route_results = RUN_DIR / "dom-hunter-route-results.md"
    if route_results.exists():
        route_results_text = route_results.read_text(encoding="utf-8", errors="replace")
    else:
        route_results_text = (
            "# dom hunter route runtime parameter results\n\n"
            f"generated: {completed_at}\n\n"
            "no routes with runtime parameter scan data.\n"
        )
    write_atomic(ROOT / "dom-hunter-route-results.md", route_results_text)

    progress = {
        "updatedAt": completed_at,
        "runId": run_id,
        "runNumber": run_number,
        "resume": ctx["resumed"],
        "budgetSeconds": ctx["budget"],
        "totalSubmittedThisRun": len(submitted),
        "successfullyTestedThisRun": tested_ok,
        "remainingUntested": remaining_count,
        "confirmedFindingsThisRun": confirmed_total,
        "domConfirmedThisRun": len(dom_confirmed),
        "msgConfirmedThisRun": len(msg_confirmed),
        "domTestedCumulative": len(dom_tested),
        "msgTestedCumulative": len(msg_tested),
        "deadlineReached": bool(budget_reached),
        "continuationScheduled": continuation,
        "failedOrErroredUrls": len(failures),
        "invalidInputLines": len(invalid),
        "workflowStatus": status_text,
    }
    write_json(STATE_DIR / "progress.json", progress)

    restart_marker = STATE_DIR / ".restart"
    if continuation:
        write_atomic(restart_marker, f"resume=true\nremaining={remaining_count}\n")
    elif restart_marker.exists():
        restart_marker.unlink()

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        try:
            with open(summary, "a", encoding="utf-8") as fh:
                fh.write(
                    "### Scan summary\n\n"
                    f"- Submitted: **{len(submitted)}**\n"
                    f"- Successfully tested: **{tested_ok}**\n"
                    f"- Remaining untested: **{remaining_count}**\n"
                    f"- Confirmed findings: **{confirmed_total}**\n"
                    f"- Failed/errored URLs: **{len(failures)}**\n"
                    f"- Status: {status_text}\n"
                    f"- Continuation scheduled: **{'yes' if continuation else 'no'}**\n\n"
                )
        except Exception as exc:
            print(f"Warning: could not write step summary: {exc}")

    print(
        f"Finalized: submitted={len(submitted)} tested={tested_ok} remaining={remaining_count} "
        f"confirmed={confirmed_total} failures={len(failures)} "
        f"budget_reached={budget_reached} continuation={continuation}"
    )


if __name__ == "__main__":
    main()

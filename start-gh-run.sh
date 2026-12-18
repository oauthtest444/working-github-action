#!/usr/bin/env bash
# Upload urls.txt + headers.txt to GitHub and manually trigger the scan workflow.
#
# Usage (from WSL/Linux):
#   bash start-gh-run.sh -f urls.txt -h headers.txt
#
# Options:
#   -f, --file <path>            Target URLs file (one http/https URL per line)
#   -h, --headers <path>         Raw auth headers file (Burp: Name: value lines)
#       --repo <owner/name>      GitHub repo (default: GH_REPO or oauthtest444/github-automation)
#       --branch <name>          Branch (default: GH_BRANCH or main)
#       --budget-seconds <n>     Optional workflow time budget override (testing only)
#       --help                   Show this help
#
# Auth: uses GH_TOKEN/GITHUB_TOKEN, or `gh auth token`.

set -uo pipefail

REPO="${GH_REPO:-oauthtest444/github-automation}"
BRANCH="${GH_BRANCH:-main}"
BUDGET_SECONDS="${SCAN_BUDGET_SECONDS:-}"

usage() {
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
}

URLS_ARG=""
HEADERS_ARG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -f|--file)
      URLS_ARG="${2:-}"
      shift 2 || { echo "Error: -f requires a path" >&2; exit 2; }
      ;;
    -h|--headers)
      HEADERS_ARG="${2:-}"
      shift 2 || { echo "Error: -h requires a path" >&2; exit 2; }
      ;;
    --repo)
      REPO="${2:-}"
      shift 2 || { echo "Error: --repo requires owner/name" >&2; exit 2; }
      ;;
    --branch)
      BRANCH="${2:-}"
      shift 2 || { echo "Error: --branch requires a name" >&2; exit 2; }
      ;;
    --budget-seconds)
      BUDGET_SECONDS="${2:-}"
      shift 2 || { echo "Error: --budget-seconds requires a number" >&2; exit 2; }
      ;;
    --help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$URLS_ARG" ] || [ -z "$HEADERS_ARG" ]; then
  echo "Error: both -f <urls.txt> and -h <headers.txt> are required" >&2
  usage >&2
  exit 2
fi

# Convert Windows/WSL paths to a readable absolute path.
to_local_path() {
  local p="$1"
  if [ -z "$p" ]; then
    echo ""
    return
  fi
  if printf '%s' "$p" | grep -qE '^[A-Za-z]:[\\/]|\\'; then
    if command -v wslpath >/dev/null 2>&1; then
      local converted
      converted="$(wslpath -u "$p" 2>/dev/null || true)"
      if [ -n "$converted" ]; then
        p="$converted"
      fi
    fi
  fi
  python3 -c 'import os,sys; print(os.path.abspath(os.path.expanduser(sys.argv[1])))' "$p"
}

URLS_FILE="$(to_local_path "$URLS_ARG")"
HEADERS_FILE="$(to_local_path "$HEADERS_ARG")"

if [ ! -f "$URLS_FILE" ]; then
  echo "Error: URLs file not found: $URLS_FILE" >&2
  exit 1
fi
if [ ! -f "$HEADERS_FILE" ]; then
  echo "Error: headers file not found: $HEADERS_FILE" >&2
  exit 1
fi

# Validate URLs and report only counts/line numbers (never dump header contents).
URL_COUNT="$(python3 - "$URLS_FILE" <<'PY'
import sys
from urllib.parse import urlsplit
path = sys.argv[1]
valid = 0
seen = set()
invalid = []
dupes = 0
with open(path, encoding="utf-8", errors="replace") as fh:
    for idx, line in enumerate(fh, 1):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        try:
            u = urlsplit(s)
            ok = u.scheme in ("http", "https") and bool(u.hostname) and not any(ch.isspace() for ch in s)
        except Exception:
            ok = False
        if not ok:
            invalid.append(idx)
            continue
        if s in seen:
            dupes += 1
            continue
        seen.add(s)
        valid += 1
if invalid:
    print(f"INVALID:{','.join(map(str, invalid[:20]))}", file=sys.stderr)
    sys.exit(3)
print(valid)
PY
)" || {
  rc=$?
  if [ "$rc" -eq 3 ]; then
    echo "Error: urls file contains invalid non-http(s) URL line(s). Fix them and retry." >&2
  else
    echo "Error: failed to read urls file." >&2
  fi
  exit 1
}
if [ -z "$URL_COUNT" ] || [ "$URL_COUNT" -le 0 ]; then
  echo "Error: no valid http/https URLs found in $URLS_FILE" >&2
  exit 1
fi

if [ -n "$BUDGET_SECONDS" ] && ! printf '%s' "$BUDGET_SECONDS" | grep -qE '^[0-9]+$'; then
  echo "Error: --budget-seconds must be a positive integer" >&2
  exit 2
fi

TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
if [ -z "$TOKEN" ]; then
  if command -v gh >/dev/null 2>&1; then
    TOKEN="$(gh auth token 2>/dev/null || true)"
  fi
fi
if [ -z "$TOKEN" ]; then
  echo "Error: no GitHub token found. Set GH_TOKEN or run 'gh auth login'." >&2
  exit 1
fi

TMPDIR="$(mktemp -d)"
chmod 700 "$TMPDIR"
cleanup() { rm -rf "$TMPDIR"; }
trap cleanup EXIT

CURL_CFG="$TMPDIR/curl.cfg"
umask 077
cat > "$CURL_CFG" <<EOF
silent
show-error
header = "Authorization: Bearer $TOKEN"
header = "Accept: application/vnd.github+json"
header = "X-GitHub-Api-Version: 2022-11-28"
header = "User-Agent: github-automation-start"
EOF
API="https://api.github.com"

api_request() {
  local method="$1" path="$2" body="${3:-}" out="$4"
  local args=(-X "$method" -o "$out" -w '%{http_code}')
  if [ -n "$body" ]; then
    args+=(-H "Content-Type: application/json" --data-binary "@$body")
  fi
  curl --config "$CURL_CFG" "${args[@]}" "$API$path"
}

api_error_message() {
  local file="$1"
  python3 - "$file" <<'PY' 2>/dev/null || true
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    msg = d.get("message") or ""
    errs = d.get("errors")
    if errs:
        msg += " " + json.dumps(errs)
    print(msg.strip())
except Exception:
    pass
PY
}

BRANCH_Q="$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$BRANCH")"

upload_file() {
  local remote_path="$1" local_path="$2" label="$3"
  local get_out="$TMPDIR/get.json"
  local code
  code="$(api_request GET "/repos/$REPO/contents/$remote_path?ref=$BRANCH_Q" "" "$get_out")"
  local sha=""
  local unchanged="false"
  if [ "$code" = "200" ]; then
    sha="$(python3 - "$get_out" <<'PY' 2>/dev/null || true
import json, sys
try:
    print(json.load(open(sys.argv[1], encoding="utf-8")).get("sha", ""))
except Exception:
    pass
PY
)"
    unchanged="$(python3 - "$get_out" "$local_path" <<'PY' 2>/dev/null || true
import base64, json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    remote = base64.b64decode(d.get("content", "").replace("\n", ""))
    local = open(sys.argv[2], "rb").read()
    print("true" if remote == local else "false")
except Exception:
    print("false")
PY
)"
  elif [ "$code" != "404" ]; then
    local detail
    detail="$(api_error_message "$get_out")"
    echo "Error: GitHub API GET $remote_path failed (HTTP $code) $detail" >&2
    return 1
  fi

  if [ "$unchanged" = "true" ]; then
    echo "$label unchanged on $BRANCH."
    return 0
  fi

  local put_body="$TMPDIR/put.json"
  python3 - "$local_path" "$BRANCH" "$sha" "$label" "$put_body" <<'PY'
import base64, json, sys
path, branch, sha, label, out = sys.argv[1:6]
raw = open(path, "rb").read()
payload = {
    "message": f"Update {label} for manual scan",
    "content": base64.b64encode(raw).decode("ascii"),
    "branch": branch,
}
if sha:
    payload["sha"] = sha
with open(out, "w", encoding="utf-8") as fh:
    json.dump(payload, fh)
PY
  local put_out="$TMPDIR/put-resp.json"
  code="$(api_request PUT "/repos/$REPO/contents/$remote_path" "$put_body" "$put_out")"
  if [ "$code" != "200" ] && [ "$code" != "201" ]; then
    local detail
    detail="$(api_error_message "$put_out")"
    echo "Error: GitHub API PUT $remote_path failed (HTTP $code) $detail" >&2
    return 1
  fi
  echo "$label updated on $BRANCH."
  return 0
}

upload_file "urls.txt" "$URLS_FILE" "urls.txt" || exit 1
upload_file "headers.txt" "$HEADERS_FILE" "headers.txt" || exit 1

# Remember the latest existing run so we can identify the newly dispatched one.
PREV_RUN_FILE="$TMPDIR/runs-before.json"
api_request GET "/repos/$REPO/actions/workflows/scan.yml/runs?branch=$BRANCH_Q&per_page=1" "" "$PREV_RUN_FILE" >/dev/null 2>&1 || true
PREV_RUN_ID="$(python3 - "$PREV_RUN_FILE" <<'PY' 2>/dev/null || true
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    runs = d.get("workflow_runs") or []
    print(runs[0].get("id", "") if runs else "")
except Exception:
    pass
PY
)"

DISPATCH_BODY="$TMPDIR/dispatch.json"
python3 - "$BRANCH" "$BUDGET_SECONDS" "$DISPATCH_BODY" <<'PY'
import json, sys
branch, budget, out = sys.argv[1:4]
inputs = {"resume": "false"}
if budget:
    inputs["budget_seconds"] = budget
with open(out, "w", encoding="utf-8") as fh:
    json.dump({"ref": branch, "inputs": inputs}, fh)
PY

DISPATCH_OUT="$TMPDIR/dispatch-resp.json"
CODE="$(api_request POST "/repos/$REPO/actions/workflows/scan.yml/dispatches" "$DISPATCH_BODY" "$DISPATCH_OUT")"
if [ "$CODE" != "204" ]; then
  DETAIL="$(api_error_message "$DISPATCH_OUT")"
  echo "Error: workflow dispatch failed (HTTP $CODE) $DETAIL" >&2
  if [ "$CODE" = "404" ]; then
    echo "Make sure .github/workflows/scan.yml exists on branch '$BRANCH' of $REPO." >&2
  fi
  exit 1
fi

RUN_URL=""
RUN_STATUS=""
RUN_NUMBER=""
for _ in $(seq 1 8); do
  sleep 1.5
  RUNS_FILE="$TMPDIR/runs-after.json"
  if ! api_request GET "/repos/$REPO/actions/workflows/scan.yml/runs?branch=$BRANCH_Q&per_page=1" "" "$RUNS_FILE" >/dev/null 2>&1; then
    continue
  fi
  PARSED="$(python3 - "$RUNS_FILE" "$PREV_RUN_ID" <<'PY' 2>/dev/null || true
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    runs = d.get("workflow_runs") or []
    if not runs:
        print("\t\t\t")
        raise SystemExit
    r = runs[0]
    prev = sys.argv[2].strip()
    # If the newest run is still the old one, wait for the new dispatch to appear.
    if prev and str(r.get("id")) == prev:
        print("\t\t\t")
        raise SystemExit
    print(f"{r.get('html_url','')}\t{r.get('status','')}\t{r.get('id','')}")
except SystemExit:
    raise
except Exception:
    print("\t\t\t")
PY
)"
  RUN_URL="$(printf '%s' "$PARSED" | cut -f1)"
  RUN_STATUS="$(printf '%s' "$PARSED" | cut -f2)"
  RUN_NUMBER="$(printf '%s' "$PARSED" | cut -f3)"
  if [ -n "$RUN_URL" ]; then
    break
  fi
done

echo "Workflow dispatched for $REPO ($BRANCH): urls=$URL_COUNT, headers file=$(wc -c < "$HEADERS_FILE" | tr -d ' ') bytes"
if [ -n "$RUN_URL" ]; then
  echo "Run: $RUN_URL (status: ${RUN_STATUS:-queued})"
else
  echo "Workflow run was queued; open https://github.com/$REPO/actions/workflows/scan.yml to view it."
fi

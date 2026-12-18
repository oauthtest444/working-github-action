#!/usr/bin/env bash
# Run DOM Hunter against URLs from a file (headless, with auth headers applied
# through CDP Fetch interception).
#
# Usage:
#   bash test-dom-hunter.sh -f urls.txt
#
# Environment overrides:
#   DH_BROWSER_PATH, DH_PROFILE_DIR, DH_DEBUG_PORT, DH_PANEL_PORT,
#   DH_REPORT_DIR, DH_AUTH_HEADERS_FILE (or SCAN_HEADERS_FILE),
#   SKIP_TESTED_FILE, RUN_DEADLINE_EPOCH, SCAN_RUN_DIR, SCAN_LOG_DIR.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

usage() {
  echo "Usage: bash test-dom-hunter.sh -f <urls.txt>"
}

URLS_FILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -f|--file)
      URLS_FILE="${2:-}"
      shift 2 || { usage >&2; exit 2; }
      ;;
    --file=*)
      URLS_FILE="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      if [ -z "$URLS_FILE" ]; then
        URLS_FILE="$1"
        shift
      else
        echo "Unknown argument: $1" >&2
        usage >&2
        exit 2
      fi
      ;;
  esac
done

if [ -z "$URLS_FILE" ]; then
  echo "Error: URL file is required (-f <urls.txt>)" >&2
  usage >&2
  exit 2
fi
if [ ! -f "$URLS_FILE" ]; then
  echo "Error: URL file not found: $URLS_FILE" >&2
  exit 2
fi

RUN_DIR="${SCAN_RUN_DIR:-$SCRIPT_DIR/state/run}"
LOG_DIR="${SCAN_LOG_DIR:-$SCRIPT_DIR/state/logs}"
mkdir -p "$RUN_DIR" "$LOG_DIR"

OUT_JSON="$RUN_DIR/dom-hunter.json"
META_JSON="$RUN_DIR/dom-hunter.meta.json"
INPUT_LIST="$RUN_DIR/dom-urls.txt"
LOG_FILE="$LOG_DIR/dom-hunter.log"
APP_LOG="$LOG_DIR/dom-hunter-app.log"

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

write_meta() {
  local rc="$1" deadline="$2" err="$3"
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" meta \
    --out "$META_JSON" \
    --started-at "$STARTED_AT" \
    --finished-at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --pending-count "${PENDING:-0}" \
    --exit-code "$rc" \
    --deadline-reached "$deadline" \
    --error "$err"
}

PENDING="$(python3 "$SCRIPT_DIR/tools/scanner_helpers.py" inputs \
  --mode dom --input "$URLS_FILE" --skip "${SKIP_TESTED_FILE:-}" --out "$INPUT_LIST")" || {
  echo "Error: failed to parse URL file: $URLS_FILE" >&2
  exit 2
}

if [ "$PENDING" -eq 0 ]; then
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode dom --urls-file "$INPUT_LIST" --out "$OUT_JSON"
  write_meta 0 false ""
  echo "DOM Hunter: no pending URLs (all already tested or empty input)."
  exit 0
fi

if [ -n "${RUN_DEADLINE_EPOCH:-}" ] && [ "${RUN_DEADLINE_EPOCH}" -gt 0 ] 2>/dev/null \
   && [ "$(date +%s)" -ge "$RUN_DEADLINE_EPOCH" ]; then
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode dom --urls-file "$INPUT_LIST" --out "$OUT_JSON" \
    --error "run time budget reached before DOM Hunter could start"
  write_meta 0 true ""
  echo "DOM Hunter: time budget already reached before start."
  exit 0
fi

resolve_browser() {
  if [ -n "${DH_BROWSER_PATH:-}" ] && [ -x "${DH_BROWSER_PATH}" ]; then
    echo "$DH_BROWSER_PATH"
    return
  fi
  local c p
  for c in google-chrome-stable google-chrome chromium chromium-browser; do
    if command -v "$c" >/dev/null 2>&1; then
      command -v "$c"
      return
    fi
  done
  for p in /usr/bin/google-chrome-stable /usr/bin/google-chrome /usr/bin/chromium /usr/bin/chromium-browser; do
    if [ -x "$p" ]; then
      echo "$p"
      return
    fi
  done
  echo ""
}

BROWSER="$(resolve_browser)"
if [ -z "$BROWSER" ]; then
  ERR="Chrome/Chromium browser not found (set DH_BROWSER_PATH)"
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode dom --urls-file "$INPUT_LIST" --out "$OUT_JSON" --error "$ERR"
  write_meta 1 false "$ERR"
  echo "Error: $ERR" >&2
  exit 1
fi

export DH_BROWSER_PATH="$BROWSER"
export DH_PROFILE_DIR="${DH_PROFILE_DIR:-/tmp/dom-hunter-profile}"
export DH_DEBUG_PORT="${DH_DEBUG_PORT:-9334}"
export DH_PANEL_PORT="${DH_PANEL_PORT:-8787}"
export DH_REPORT_DIR="${DH_REPORT_DIR:-$SCRIPT_DIR/dom-hunter/hunt-reports}"
export DH_NO_LAUNCH_PANEL=1
export DH_HEADLESS="${DH_HEADLESS:-1}"
case "$DH_REPORT_DIR" in
  /*) ;;
  *) DH_REPORT_DIR="$SCRIPT_DIR/dom-hunter/$DH_REPORT_DIR"; export DH_REPORT_DIR ;;
esac

HEADERS_FILE="${SCAN_HEADERS_FILE:-${DH_AUTH_HEADERS_FILE:-$SCRIPT_DIR/headers.txt}}"
case "$HEADERS_FILE" in
  /*) ;;
  *) HEADERS_FILE="$SCRIPT_DIR/$HEADERS_FILE" ;;
esac
export DH_AUTH_HEADERS_FILE="$HEADERS_FILE"
export RUN_DEADLINE_EPOCH="${RUN_DEADLINE_EPOCH:-0}"

APP_PID=""
RUNNER_PID=""

cleanup() {
  trap - EXIT INT TERM
  if [ -n "$RUNNER_PID" ] && kill -0 "$RUNNER_PID" 2>/dev/null; then
    kill -TERM "$RUNNER_PID" 2>/dev/null || true
    sleep 0.5
    kill -KILL "$RUNNER_PID" 2>/dev/null || true
  fi
  if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then
    kill -TERM "$APP_PID" 2>/dev/null || true
    sleep 0.3
    kill -KILL "$APP_PID" 2>/dev/null || true
  fi
  pkill -TERM -f -- "--user-data-dir=$DH_PROFILE_DIR" 2>/dev/null || true
  sleep 0.4
  pkill -KILL -f -- "--user-data-dir=$DH_PROFILE_DIR" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Create a valid incremental output file before anything can fail.
python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode dom --urls-file "$INPUT_LIST" --out "$OUT_JSON"

mkdir -p "$LOG_DIR"
: > "$LOG_FILE"
: > "$APP_LOG"
echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] DOM Hunter starting: pending=$PENDING profile=$DH_PROFILE_DIR panel=$DH_PANEL_PORT cdp=$DH_DEBUG_PORT" >> "$LOG_FILE"

node "$SCRIPT_DIR/dom-hunter/app/src/index.js" > "$APP_LOG" 2>&1 &
APP_PID=$!

READY=0
for _ in $(seq 1 120); do
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    break
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:${DH_PANEL_PORT}/api/state" >/dev/null 2>&1 \
     && curl -fsS --max-time 2 "http://127.0.0.1:${DH_DEBUG_PORT}/json/version" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done

if [ "$READY" -ne 1 ]; then
  ERR="DOM Hunter did not become ready (panel ${DH_PANEL_PORT}, CDP ${DH_DEBUG_PORT})"
  if [ -f "$APP_LOG" ]; then
    tail -n 5 "$APP_LOG" >> "$LOG_FILE" 2>/dev/null || true
  fi
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode dom --urls-file "$INPUT_LIST" --out "$OUT_JSON" --error "$ERR"
  write_meta 1 false "$ERR"
  echo "Error: $ERR" >&2
  exit 1
fi

node "$SCRIPT_DIR/dom-hunter/lab-external/auto-open-live.js" "$INPUT_LIST" "$OUT_JSON" >> "$LOG_FILE" 2>&1 &
RUNNER_PID=$!

KILLED_DEADLINE=0
while kill -0 "$RUNNER_PID" 2>/dev/null; do
  NOW="$(date +%s)"
  if [ "${RUN_DEADLINE_EPOCH}" -gt 0 ] 2>/dev/null && [ "$NOW" -ge $((RUN_DEADLINE_EPOCH + 3)) ]; then
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] time budget reached; stopping DOM Hunter runner" >> "$LOG_FILE"
    KILLED_DEADLINE=1
    kill -TERM "$RUNNER_PID" 2>/dev/null || true
    sleep 1
    kill -KILL "$RUNNER_PID" 2>/dev/null || true
    break
  fi
  sleep 1
done

wait "$RUNNER_PID" 2>/dev/null
RUNNER_RC=$?
RUNNER_PID=""

# Give any in-flight Discord notification a moment to finish.
sleep 2

NOW="$(date +%s)"
DEADLINE_REACHED="false"
if [ "$KILLED_DEADLINE" -eq 1 ]; then
  DEADLINE_REACHED="true"
elif [ "${RUN_DEADLINE_EPOCH}" -gt 0 ] 2>/dev/null && [ "$NOW" -ge $((RUN_DEADLINE_EPOCH - 5)) ]; then
  DEADLINE_REACHED="true"
fi

ERR=""
FINAL_RC="$RUNNER_RC"
if [ "$DEADLINE_REACHED" = "true" ]; then
  FINAL_RC=0
elif [ "$RUNNER_RC" -ne 0 ]; then
  ERR="DOM Hunter runner exited with code $RUNNER_RC"
fi

python3 "$SCRIPT_DIR/tools/scanner_helpers.py" meta \
  --out "$META_JSON" \
  --started-at "$STARTED_AT" \
  --finished-at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --pending-count "$PENDING" \
  --exit-code "$FINAL_RC" \
  --deadline-reached "$DEADLINE_REACHED" \
  --error "$ERR"

SUMMARY="$(python3 - "$OUT_JSON" <<'PY' 2>/dev/null
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
    rs = d.get("results") if isinstance(d, dict) else []
    if not isinstance(rs, list):
        rs = []
    confirmed = sum(1 for r in rs if str(r.get("status", "")).upper() == "CONFIRMED")
    flow = sum(1 for r in rs if str(r.get("status", "")).upper() == "FLOW_ONLY")
    nofind = sum(1 for r in rs if str(r.get("status", "")).upper() == "NO_FINDING")
    errors = sum(1 for r in rs if str(r.get("status", "")).upper() == "ERROR")
    print(f"results={len(rs)} confirmed={confirmed} flow_only={flow} no_finding={nofind} errors={errors}")
except Exception:
    print("results=0")
PY
)"

echo "DOM Hunter finished: pending=$PENDING $SUMMARY deadline_reached=$DEADLINE_REACHED"
if [ -n "$ERR" ]; then
  echo "DOM Hunter error: $ERR" >&2
fi
exit "$FINAL_RC"

#!/usr/bin/env bash
# Run MSG Hunter against URLs from a file (headless, with auth headers applied
# through CDP Fetch interception).
#
# Usage:
#   bash test-msg-hunter.sh -f urls.txt
#
# Environment overrides:
#   MH_BROWSER_PATH / MH_BRAVE, MH_BROWSER_PROFILE, MH_CDP_PORT, MH_PANEL_PORT,
#   MH_DB_PATH, MH_AUTH_HEADERS_FILE (or SCAN_HEADERS_FILE), SKIP_TESTED_FILE,
#   RUN_DEADLINE_EPOCH, SCAN_RUN_DIR, SCAN_LOG_DIR,
#   MSG_HUNTER_WEBHOOK, MSG_HUNTER_DISCORD_NOTIFY.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

usage() {
  echo "Usage: bash test-msg-hunter.sh -f <urls.txt>"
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

OUT_JSON="$RUN_DIR/msg-hunter.json"
META_JSON="$RUN_DIR/msg-hunter.meta.json"
INPUT_LABS="$RUN_DIR/msg-urls.json"
LOG_FILE="$LOG_DIR/msg-hunter.log"
PANEL_LOG="$LOG_DIR/msg-hunter-panel.log"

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
  --mode msg --input "$URLS_FILE" --skip "${SKIP_TESTED_FILE:-}" --out "$INPUT_LABS")" || {
  echo "Error: failed to parse URL file: $URLS_FILE" >&2
  exit 2
}

if [ "$PENDING" -eq 0 ]; then
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode msg --urls-file "$INPUT_LABS" --out "$OUT_JSON"
  write_meta 0 false ""
  echo "MSG Hunter: no pending URLs (all already tested or empty input)."
  exit 0
fi

if [ -n "${RUN_DEADLINE_EPOCH:-}" ] && [ "${RUN_DEADLINE_EPOCH}" -gt 0 ] 2>/dev/null \
   && [ "$(date +%s)" -ge "$RUN_DEADLINE_EPOCH" ]; then
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode msg --urls-file "$INPUT_LABS" --out "$OUT_JSON" \
    --error "run time budget reached before MSG Hunter could start"
  write_meta 0 true ""
  echo "MSG Hunter: time budget already reached before start."
  exit 0
fi

resolve_browser() {
  if [ -n "${MH_BROWSER_PATH:-}" ] && [ -x "${MH_BROWSER_PATH}" ]; then
    echo "$MH_BROWSER_PATH"
    return
  fi
  if [ -n "${MH_BRAVE:-}" ] && [ -x "${MH_BRAVE}" ]; then
    echo "$MH_BRAVE"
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
  ERR="Chrome/Chromium browser not found (set MH_BROWSER_PATH)"
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode msg --urls-file "$INPUT_LABS" --out "$OUT_JSON" --error "$ERR"
  write_meta 1 false "$ERR"
  echo "Error: $ERR" >&2
  exit 1
fi

export MH_BROWSER_PATH="$BROWSER"
export MH_BROWSER_PROFILE="${MH_BROWSER_PROFILE:-/tmp/msg-hunter-profile}"
export MH_CDP_PORT="${MH_CDP_PORT:-9335}"
export MH_PANEL_PORT="${MH_PANEL_PORT:-8788}"
export MH_HEADLESS="${MH_HEADLESS:-1}"
export MH_OPEN_PANEL=0
export MH_DB_PATH="${MH_DB_PATH:-$RUN_DIR/msg-hunter.db}"

HEADERS_FILE="${SCAN_HEADERS_FILE:-${MH_AUTH_HEADERS_FILE:-$SCRIPT_DIR/headers.txt}}"
case "$HEADERS_FILE" in
  /*) ;;
  *) HEADERS_FILE="$SCRIPT_DIR/$HEADERS_FILE" ;;
esac
export MH_AUTH_HEADERS_FILE="$HEADERS_FILE"
export RUN_DEADLINE_EPOCH="${RUN_DEADLINE_EPOCH:-0}"

PANEL_PID=""
RUNNER_PID=""

cleanup() {
  trap - EXIT INT TERM
  if [ -n "$RUNNER_PID" ] && kill -0 "$RUNNER_PID" 2>/dev/null; then
    kill -TERM "$RUNNER_PID" 2>/dev/null || true
    sleep 0.5
    kill -KILL "$RUNNER_PID" 2>/dev/null || true
  fi
  if [ -n "$PANEL_PID" ] && kill -0 "$PANEL_PID" 2>/dev/null; then
    kill -TERM "$PANEL_PID" 2>/dev/null || true
    sleep 0.3
    kill -KILL "$PANEL_PID" 2>/dev/null || true
  fi
  pkill -TERM -f -- "--user-data-dir=$MH_BROWSER_PROFILE" 2>/dev/null || true
  sleep 0.4
  pkill -KILL -f -- "--user-data-dir=$MH_BROWSER_PROFILE" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Create a valid incremental output file before anything can fail.
python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode msg --urls-file "$INPUT_LABS" --out "$OUT_JSON"

mkdir -p "$LOG_DIR"
: > "$LOG_FILE"
: > "$PANEL_LOG"
echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] MSG Hunter starting: pending=$PENDING profile=$MH_BROWSER_PROFILE panel=$MH_PANEL_PORT cdp=$MH_CDP_PORT" >> "$LOG_FILE"

node "$SCRIPT_DIR/msg-hunter/ui.js" > "$PANEL_LOG" 2>&1 &
PANEL_PID=$!

PANEL_READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "$PANEL_PID" 2>/dev/null; then
    break
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:${MH_PANEL_PORT}/api/live" >/dev/null 2>&1; then
    PANEL_READY=1
    break
  fi
  sleep 0.5
done

if [ "$PANEL_READY" -ne 1 ]; then
  ERR="MSG Hunter panel did not become ready on port ${MH_PANEL_PORT}"
  tail -n 5 "$PANEL_LOG" >> "$LOG_FILE" 2>/dev/null || true
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode msg --urls-file "$INPUT_LABS" --out "$OUT_JSON" --error "$ERR"
  write_meta 1 false "$ERR"
  echo "Error: $ERR" >&2
  exit 1
fi

if ! node "$SCRIPT_DIR/msg-hunter/tools/launch-browser.js" >> "$LOG_FILE" 2>&1; then
  ERR="MSG Hunter browser failed to launch or expose CDP on port ${MH_CDP_PORT}"
  tail -n 5 "$LOG_FILE" >> "$PANEL_LOG" 2>/dev/null || true
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode msg --urls-file "$INPUT_LABS" --out "$OUT_JSON" --error "$ERR"
  write_meta 1 false "$ERR"
  echo "Error: $ERR" >&2
  exit 1
fi

CDP_READY=0
for _ in $(seq 1 60); do
  if ! kill -0 "$PANEL_PID" 2>/dev/null; then
    break
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:${MH_PANEL_PORT}/api/live" 2>/dev/null \
     | python3 -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("cdp",{}).get("ok") else 1)' 2>/dev/null; then
    CDP_READY=1
    break
  fi
  sleep 0.5
done

if [ "$CDP_READY" -ne 1 ]; then
  ERR="MSG Hunter live watcher did not connect to browser CDP on port ${MH_CDP_PORT}"
  python3 "$SCRIPT_DIR/tools/scanner_helpers.py" fallback --mode msg --urls-file "$INPUT_LABS" --out "$OUT_JSON" --error "$ERR"
  write_meta 1 false "$ERR"
  echo "Error: $ERR" >&2
  exit 1
fi

node "$SCRIPT_DIR/msg-hunter/tools/run-public-labs.js" \
  "--file=$INPUT_LABS" \
  "--outdir=$RUN_DIR" \
  "--prefix=msg-hunter" >> "$LOG_FILE" 2>&1 &
RUNNER_PID=$!

KILLED_DEADLINE=0
PANEL_DIED=0
while kill -0 "$RUNNER_PID" 2>/dev/null; do
  if ! kill -0 "$PANEL_PID" 2>/dev/null; then
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] MSG Hunter panel exited unexpectedly; stopping runner" >> "$LOG_FILE"
    PANEL_DIED=1
    kill -TERM "$RUNNER_PID" 2>/dev/null || true
    sleep 1
    kill -KILL "$RUNNER_PID" 2>/dev/null || true
    break
  fi
  NOW="$(date +%s)"
  if [ "${RUN_DEADLINE_EPOCH}" -gt 0 ] 2>/dev/null && [ "$NOW" -ge $((RUN_DEADLINE_EPOCH + 3)) ]; then
    echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] time budget reached; stopping MSG Hunter runner" >> "$LOG_FILE"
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

# Give the panel's DB sync + Discord notifier time to finish for the last URL.
sleep 5
if [ "$KILLED_DEADLINE" -eq 1 ]; then
  sleep 3
fi

NOW="$(date +%s)"
DEADLINE_REACHED="false"
if [ "$KILLED_DEADLINE" -eq 1 ]; then
  DEADLINE_REACHED="true"
elif [ "${RUN_DEADLINE_EPOCH}" -gt 0 ] 2>/dev/null && [ "$NOW" -ge $((RUN_DEADLINE_EPOCH - 5)) ]; then
  DEADLINE_REACHED="true"
fi

ERR=""
FINAL_RC="$RUNNER_RC"
if [ "$PANEL_DIED" -eq 1 ]; then
  ERR="MSG Hunter panel exited unexpectedly during the run"
  FINAL_RC=1
elif [ "$DEADLINE_REACHED" = "true" ]; then
  FINAL_RC=0
elif [ "$RUNNER_RC" -ne 0 ]; then
  ERR="MSG Hunter runner exited with code $RUNNER_RC"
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
    signal = sum(1 for r in rs if str(r.get("status", "")).upper() == "SIGNAL_ONLY")
    nofind = sum(1 for r in rs if str(r.get("status", "")).upper() == "NO_FINDING")
    errors = sum(1 for r in rs if str(r.get("status", "")).upper() == "ERROR")
    print(f"results={len(rs)} confirmed={confirmed} signal_only={signal} no_finding={nofind} errors={errors}")
except Exception:
    print("results=0")
PY
)"

echo "MSG Hunter finished: pending=$PENDING $SUMMARY deadline_reached=$DEADLINE_REACHED"
if [ -n "$ERR" ]; then
  echo "MSG Hunter error: $ERR" >&2
fi
exit "$FINAL_RC"

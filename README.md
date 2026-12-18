# GitHub Automation — DOM Hunter + MSG Hunter

Manually triggered GitHub Actions automation that runs **DOM Hunter** and
**MSG Hunter** simultaneously in headless Chrome, applies authentication
headers from `headers.txt` to browser requests, sends confirmed findings to
separate Discord webhooks, writes reports, and automatically continues
unfinished URLs after a 5h55m time budget.

> Keep this repository **private**: `headers.txt` contains session/auth headers
> and target URLs may be sensitive.

## Repository Layout

```text
github-automation/
├── .github/workflows/scan.yml     # Manual workflow (DOM + MSG simultaneously)
├── dom-hunter/                    # DOM Hunter app + headless runner
├── msg-hunter/                    # MSG Hunter app + headless runner
├── tools/
│   ├── prepare_run.py             # Validate urls.txt, reset/keep state, compute budget
│   ├── finalize.py                # Merge results, write reports, continuation state
│   └── scanner_helpers.py         # Input filtering + fallback/error output helpers
├── urls.txt                       # Target URLs (one http/https URL per line)
├── headers.txt                    # Burp raw auth headers (Name: value lines)
├── results.md                     # Per-run complete report
├── confirmed-findings.md          # Per-run confirmed-only findings
├── start-gh-run.sh                # Upload files via GitHub API + trigger workflow
├── test-dom-hunter.sh             # Run DOM Hunter against a URL file
├── test-msg-hunter.sh             # Run MSG Hunter against a URL file
└── README.md
```

## One-Time Setup

1. Create a **private** GitHub repository (for example `oauthtest444/github-automation`)
   and push this project to the `main` branch.
2. In **Settings → Secrets and variables → Actions**, add:
   - `DOM_HUNTER_WEBHOOK` — Discord webhook URL for DOM Hunter.
   - `MSG_HUNTER_WEBHOOK` — Discord webhook URL for MSG Hunter.

   Webhook URLs are only referenced as `${{ secrets.* }}` in the workflow.
   They are never stored in scripts or config files.
3. Ensure `gh` is authenticated locally (`gh auth status`) or export `GH_TOKEN`
   with a token that can write repository contents and trigger workflows.

## Usage

### Method 1 — Trigger from WSL / Linux

```bash
bash start-gh-run.sh -f urls.txt -h headers.txt
```

- `-f /path/to/urls.txt` and `-h /path/to/headers.txt` may be relative WSL paths
  or Windows paths (converted with `wslpath` when available, e.g.
  `/mnt/d/dom-hunter/urls.txt`).
- The script validates the URLs, replaces `urls.txt` and `headers.txt` in the
  repository through the GitHub Contents API, then dispatches `scan.yml`
  (`workflow_dispatch`) on the target branch.
- Options: `--repo owner/name` (or `GH_REPO`), `--branch name` (or `GH_BRANCH`),
  `--budget-seconds N` (testing override; production default is `21300` = 5h55m).
- Example with your real files (only when you are ready):

  ```bash
  bash start-gh-run.sh -f /mnt/d/dom-hunter/urls.txt -h /path/to/headers.txt
  ```

### Method 2 — Trigger from GitHub UI

1. Edit `urls.txt` and/or `headers.txt` directly in GitHub and commit.
   Committing files **never** starts a scan.
2. Open **Actions → GitHub Automation Scan → Run workflow** and click
   **Run workflow** (leave `resume=false`, `budget_seconds=21300`).
3. The workflow uses the latest `urls.txt` and `headers.txt` on the selected branch.

### Local scanner commands

```bash
bash test-dom-hunter.sh -f urls.txt
bash test-msg-hunter.sh -f urls.txt
```

Both scripts read `headers.txt` from the repository root by default (override
with `SCAN_HEADERS_FILE` or `DH_AUTH_HEADERS_FILE` / `MH_AUTH_HEADERS_FILE`),
run headless Chrome with isolated profiles/ports, and write machine-readable
results to `state/run/`.

## Authentication Headers (`headers.txt`)

Plain Burp Repeater raw headers, one `Name: value` per line (no request line):

```text
Cookie: session=...
X-Csrf-Token: ...
User-Agent: Mozilla/5.0 ...
Accept-Language: en-US,en;q=0.9
```

- Both scanners parse the file and inject the headers into every browser
  request via Chrome DevTools Protocol `Fetch.enable` /
  `Fetch.requestPaused` → `Fetch.continueRequest`, so pages load authenticated
  without manual login.
- Multiple `Cookie` lines are combined; duplicate header names keep the last
  value. Comments (`#`) and blank lines are ignored.
- Browser-managed / hop-by-hop headers that cannot be overridden
  (`Host`, `Content-Length`, `Connection`, `Transfer-Encoding`, `Upgrade`,
  `Accept-Encoding`, etc.) are skipped. `Accept-Encoding` stays browser-managed
  so response decompression keeps working.
- Header **names** may appear in logs; header **values** are never logged or
  written to reports.

## Workflow Behavior

- **Trigger:** `workflow_dispatch` only (no `push`, `schedule`, etc.).
- **Simultaneous scanners:** one job starts `bash test-dom-hunter.sh -f urls.txt`
  and `bash test-msg-hunter.sh -f urls.txt` in parallel. Each launches its own
  headless Chrome profile and ports:
  - DOM Hunter: panel `8787`, CDP `9334`, profile `/tmp/dom-hunter-profile-*`
  - MSG Hunter: panel `8788`, CDP `9335`, profile `/tmp/msg-hunter-profile-*`
- **Concurrency:** a single concurrency group with `cancel-in-progress: false`
  prevents two scan runs from modifying `urls.txt` / reports at the same time.
- **Discord:**
  - DOM Hunter posts confirmed DOM XSS / CSPT findings when discovered.
  - MSG Hunter syncs strictly confirmed findings to SQLite and posts each new
    finding through its own webhook.
- **Artifacts:** each run uploads JSON/Markdown scanner results, meta files, and
  logs as `scan-results-<run_number>` (retained 14 days).

## Automatic Continuation (5h55m Time Budget)

- Default scan budget: `21300` seconds (5h55m) inside a 6h job timeout.
- Both scanners write results incrementally after every URL. When the deadline
  is reached they stop safely; in-flight/unreached URLs are not marked tested.
- `tools/finalize.py` then:
  1. Adds URLs with non-error results to `state/dom-tested.txt` and
     `state/msg-tested.txt` (cumulative across the continuation chain).
  2. Treats a URL as successfully tested only when **both** scanners completed
     it without an `ERROR` result. (If one scanner succeeded and the other
     failed, the URL stays in `urls.txt`; the next run skips it in the scanner
     that already succeeded via `SKIP_TESTED_FILE` and retries only the other.)
  3. Rewrites `urls.txt` to contain only remaining untested URLs.
  4. Writes `results.md`, `confirmed-findings.md`, and `state/progress.json`.
  5. If the budget was reached and URLs remain, creates `state/.restart`; the
     workflow commits state/reports and dispatches a new `scan.yml` run with
     `resume=true` and the same `budget_seconds`.
- A fresh run (`resume=false`) resets `state/` tested lists and starts from the
  submitted `urls.txt`. A resumed run preserves tested lists and skips
  already-tested URLs per scanner.
- Invalid URL lines in `urls.txt` are excluded from scanning and reported under
  errors in `results.md` (they are not left in `urls.txt`, avoiding an infinite
  continuation loop).

## Reports

### `results.md` (per run)

- Total URLs submitted, successfully tested (both scanners), remaining untested
- Confirmed findings count
- DOM Hunter and MSG Hunter per-run status breakdowns
- Scan start/completion timestamps and elapsed time
- Workflow status and continuation status
- Failed/errored URLs, invalid input lines, time-budget-interrupted URLs
- Remaining untested URLs

### `confirmed-findings.md` (per run, confirmed only)

Contains only confirmed findings with affected URL, vulnerability type, scanner,
confirmation status, source/sink when available, and safe evidence.

Confirmation rules:

- **DOM Hunter:** `type` starts with `CSPT` (qualified CSPT flow) or execution
  probe `status === "confirmed"`. Flow-only findings stay unconfirmed and are
  listed separately in `results.md`.
- **MSG Hunter:** strict rule `executed === true && selfExecuted !== true &&
  non-empty string sinkValue`. Signal-only findings are never treated as
  confirmed.

## Local End-to-End Notes

- Requirements: Linux/WSL with `bash`, `curl`, `python3`, Node.js 22+
  (`node:sqlite` is used by MSG Hunter / panels), and Google Chrome or Chromium.
- Set `DH_BROWSER_PATH` / `MH_BROWSER_PATH` to override browser detection.
- Set `RUN_DEADLINE_EPOCH=$(date +%s -d '+90 seconds')` (GNU date) to test
  time-budget stop/continuation locally.
- `state/run/` and `state/logs/` hold transient per-run files and scanner logs.

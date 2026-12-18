# Confirmed Findings

- **Workflow run:** [#9](https://github.com/oauthtest444/github-automation/actions/runs/50224114753)
- **Scan started:** 2026-12-18T04:23:06Z
- **Scan completed:** 2026-12-18T08:03:39Z
- **Confirmed findings in this run:** 3 (DOM Hunter: 2, MSG Hunter: 1)

> Only findings confirmed by the scanners' runtime verification checks are listed here. Unconfirmed flows, signal-only observations, and scanner errors are excluded and kept in `results.md`.

## DOM Hunter

### 1. [DOM XSS (location navigation)] https://oauthtest444.github.io/html-test-cods/dom-xss-with-csp.html

- **Affected URL:** https://oauthtest444.github.io/html-test-cods/dom-xss-with-csp.html
- **Vulnerability type:** DOM XSS (location navigation)
- **Scanner:** DOM Hunter
- **Confirmation status:** Confirmed (DOM XSS execution probe status: confirmed; verdict: JavaScript execution CONFIRMED (sentinel observed at runtime))
- **Source:** `redirectUrl`
- **Sink:** `location.href`
- **Relevant evidence:** method: nav / query; payload: `javascript:top.__dhx=663453`; confirmed attempt: kind=javascript-url, sourceRead=True, reachedSink=True, rawPayloadInSink=True; observed value: `https://oauthtest444.github.io/html-test-cods/dh15189dbc3a`; confidence: high

### 2. [CSPT (client-side path traversal)] https://console.byteplus.com/observe/metric/list?date=%7B%22granularity%22%3A%22auto%22%2C%22duration%22%3A%22recently%22%2C%22range%22%3A%221h%22%7D&metric_region=ap-southeast-1&workspace=default&pageNo=1

- **Affected URL:** https://console.byteplus.com/observe/metric/list?date=%7B%22granularity%22%3A%22auto%22%2C%22duration%22%3A%22recently%22%2C%22range%22%3A%221h%22%7D&metric_region=ap-southeast-1&workspace=default&pageNo=1
- **Vulnerability type:** CSPT (client-side path traversal)
- **Scanner:** DOM Hunter
- **Confirmation status:** Confirmed (runtime canary marker reached a state-changing JSON API request path; server-side impact not verified)
- **Source:** `metric_region`
- **Sink:** `request path: POST`
- **Relevant evidence:** observed value: `https://console.byteplus.com/api/top/apmplus_server/dh90724447f5/2026-01-01/ListWorkspaces`; taint: marker; marker: dh90724447f5; confidence: high

## MSG Hunter

### 1. [postMessage -> HTML sink] https://console.byteplus.com/dbw/region:dbw+ap-southeast-1/list?x-bytecloud-jwt=pmalert123

- **Affected URL:** https://console.byteplus.com/dbw/region:dbw+ap-southeast-1/list?x-bytecloud-jwt=pmalert123
- **Vulnerability type:** postMessage -> HTML sink
- **Scanner:** MSG Hunter
- **Confirmation status:** Confirmed (executed=true, selfExecuted=false, non-empty sinkValue)
- **Source:** `e.data.data.evalString`
- **Sink:** `innerHTML`
- **Relevant evidence:** source: `e.data.data.evalString`; sink: `innerHTML`; probe type: `bytecloud_2_volc_event:inject_script`; channel: `external`; messageOrigin: `http://mh-probe.test`; handler: `event=>{if((event.origin===this.messageOrigin||this.messageOrigin==="*")&&typeof event.data=="string")try{const payload=JSON.parse(event.data);if(isSDKMessageE…`; executed token present in sinkValue: `#mh-MHXmxsj7726jhd98ofdataevalStringyxd`


# Scan Results

- **Workflow run:** [#9](https://github.com/oauthtest444/github-automation/actions/runs/50224114753) (run id `50224114753`)
- **Trigger mode:** Fresh scan
- **Workflow status:** Completed — all submitted URLs were successfully tested
- **Scan started:** 2026-12-18T04:23:06Z
- **Scan completed:** 2026-12-18T08:03:39Z
- **Elapsed:** 3h 40m 33s

## Summary

| Metric | Count |
|---|---:|
| Total URLs submitted for scanning | 623 |
| URLs successfully tested (both scanners) | 623 |
| URLs remaining untested | 0 |
| Confirmed findings | 3 |
| Failed / errored URLs | 0 |
| Invalid input lines | 0 |
| Continuation scheduled | No |

A URL counts as successfully tested only when both DOM Hunter and MSG Hunter completed it without an `ERROR` result (across this run chain). Unconfirmed flows/signals are never counted as confirmed findings.

## DOM Hunter Results

- **URLs with a result this run:** 623
- **Status breakdown this run:** CONFIRMED 2, FLOW_ONLY 141, NO_FINDING 480, ERROR 0
- **Submitted URLs with successful DOM Hunter coverage:** 623/623
- **Confirmed findings this run:** 2
- **Unconfirmed flow-only URLs (not confirmed vulnerabilities):** 141
  - `https://console.byteplus.com/ai/overview`
  - `https://console.byteplus.com/alb`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/instance`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/create`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/servergroup`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/certificate`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/certificate/create`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/certificate/update`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/healthcheck`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/acl`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/cfg`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/resource-package`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/resource-package/create`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/outbound-instance`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/outbound-instance-create`
  - `https://console.byteplus.com/alb/region:alb+ap-southeast-1/outbound-instance/detail/:tab`
  - `https://console.byteplus.com/arkclaw`
  - `https://console.byteplus.com/arkclaw/welcome`
  - `https://console.byteplus.com/arkclaw/guide`
  - `https://console.byteplus.com/arkclaw/management`
  - `https://console.byteplus.com/arkclaw/chat/:clawInstanceId`
  - `https://console.byteplus.com/arkclaw/chat/:clawInstanceId/agent/:agentId`
  - `https://console.byteplus.com/arkclaw/instance/:clawInstanceId/agent-center`
  - `https://console.byteplus.com/arkclaw/instance/:clawInstanceId/my-agents`
  - `https://console.byteplus.com/arkclaw/instance/:clawInstanceId/skills`
  - `https://console.byteplus.com/arkclaw/instance/:clawInstanceId/files`
  - `https://console.byteplus.com/arkclaw/instance/:clawInstanceId/cron`
  - `https://console.byteplus.com/arkclaw/replay/:replayId`
  - `https://console.byteplus.com/arkclaw/diagnose`
  - `https://console.byteplus.com/auth/login/`
  - `https://console.byteplus.com/auth/login/federation`
  - `https://console.byteplus.com/auth/change/password/`
  - `https://console.byteplus.com/auth/change/email/`
  - `https://console.byteplus.com/ark`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/overview`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/model`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/model/detail`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/model/comparison`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/pickupVoucher`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/gallery`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/gallery/*`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/gallery/copyright-ips`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/gallery/seedancePartner`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/experience`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/experience/gen_image`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/batchInference`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/ipDashboard/*`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/managed-agents`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/managed-agents/credentials-vault-oauth/callback`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/finetune/comparison`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/tts/soundReplicate`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/tts/speechSynthesis`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/application/detail`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/autope/home`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/autope/*`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/knowledge`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/knowledge-stg/*`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/subscription/agent-plan-enterprise/shared-package`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/apiKey`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/usageTracking`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/tokenCalculator`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/docs`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/docs/product-overview`
  - `https://console.byteplus.com/dbw/region:dbw+ap-southeast-1/list?x-bytecloud-jwt=pmalert123`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/model?view=DEFAULT_VIEW&groupType=ModelGroups`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/model?view=DEFAULT_VIEW&groupType=OpenSourceModelGroups`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement?LLM=%7B%7D&advancedActiveKey=model`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement?LLM=%7B%7D&advancedActiveKey=manageAgent`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement?LLM=%7B%7D&advancedActiveKey=component`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement?LLM=%7B%7D&advancedActiveKey=mediaAsset`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement?LLM=%7B%7D&advancedActiveKey=copyrightIpCommercial`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/usageTracking?usageTrackingTab=model`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/usageTracking?usageTrackingTab=managedAgent`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/model/comparison?selection=%5B%7B%22columnId%22%3A%22column-1%22%2C%22modelName%22%3A%22dola-seed-2-1-turbo%22%2C%22modelVersion%22%3A%22260628%22%7D%2C%7B%22columnId%22%3A%22column-2%22%2C%22modelName%22%3A%22deepseek-v4-1-flash-economy%22%2C%22modelVersion%22%3A%22261017%22%7D%2C%7B%22columnId%22%3A%22column-3%22%2C%22modelName%22%3A%22deep…`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/endpoint/detail?Tab=Overview`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement?advancedActiveKey=mediaAsset&assetType=CopyrightManagement&copyrightManagementSubTab=UsageRevenue&openAssetsLibrary=false`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/finetune/create-deprecated?Id=&customModelId=`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/finetune/detail?Id=&metricsExcludedMetricNames[]&pluginManage.tab=normal&tab=overview`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/customModel/detail?Id=`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/eval/create?prefill=`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/assistant/edit?tab=Edit`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/apiKey?apikey=%7B%7D`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/projectManagement?quota=%7B%22business%22%3A%22Endpoint%22%2C%22quota%22%3A%22ModelTPM%22%2C%22table%22%3A%7B%7D%7D&tab=Quota`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/batchInference/detail?Tab=overview`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/managed-agents/credentials-vault?searchField=Name`
  - `https://console.byteplus.com/ark/region:ap-southeast-1/openManagement?LLM=%7B%7D`
  - `https://console.byteplus.com/bytehouse-ce`
  - `https://console.byteplus.com/bytehouse-ce/region:bytehouse-ce+ap-southeast-1/dashboard/cluster/new`
  - `https://console.byteplus.com/bytehouse-ce/region:bytehouse-ce+ap-southeast-1/data_object/databases`
  - `https://console.byteplus.com/bytehouse-ce/region:bytehouse-ce+ap-southeast-1/data_query/history`
  - `https://console.byteplus.com/bytehouse-ce/region:bytehouse-ce+ap-southeast-1/data_query/query`
  - `https://console.byteplus.com/bytehouse-ce/region:bytehouse-ce+ap-southeast-1/diagnostic/optimization/query_insight`
  - `https://console.byteplus.com/bytehouse-ce/region:bytehouse-ce+ap-southeast-1/diagnostic/optimization/sql_diagnostic`
  - `https://console.byteplus.com/datafinder/ai-sparring`
  - `https://console.byteplus.com/datafinder/ai_landing_page`
  - `https://console.byteplus.com/datafinder/bridge`
  - `https://console.byteplus.com/datafinder/lark-verify`
  - `https://console.byteplus.com/datafinder/llm-workbench/operations-agent/:pageType?/:spaceId?/:taskId?/:subTaskId?/:leafTaskId?`
  - `https://console.byteplus.com/datafinder/llm-workbench/operations-agent/admin-open`
  - … and 41 more

## MSG Hunter Results

- **URLs with a result this run:** 623
- **Status breakdown this run:** CONFIRMED 1, SIGNAL_ONLY 0, NO_FINDING 622, ERROR 0
- **Submitted URLs with successful MSG Hunter coverage:** 623/623
- **Confirmed findings this run:** 1

## Confirmed Findings

3 confirmed finding(s) recorded in `confirmed-findings.md` (DOM Hunter: 2, MSG Hunter: 1).

## Failed / Errored URLs

None.

## Time-Budget Interrupted URLs

None.

## Remaining Untested URLs

None — all submitted URLs were successfully tested.

## Continuation

No continuation needed; all submitted URLs are complete.


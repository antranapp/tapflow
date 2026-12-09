---
"@tapflowio/agent-core": patch
"@tapflowio/ios-agent": minor
---

Choose the iOS MCP UI tree source independently of input with `TAPFLOW_UI_TREE_IOS`. The default is `native`, `agent-device` opts into snapshots, and `input` follows the selected input backend when it supports snapshots. An unavailable source falls back to native at binding. A bound source's snapshot failure reaches the caller. When both input and trees use agent-device, one private session serves both.

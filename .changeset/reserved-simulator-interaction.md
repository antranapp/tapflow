---
"@tapflowio/agent-core": minor
"@tapflowio/android-agent": patch
"@tapflowio/ios-agent": minor
"@tapflowio/mcp-server": minor
"@tapflowio/protocol": minor
"@tapflowio/relay": minor
"tapflow": patch
---

MCP runner accounts can reserve a runner-pool device with `lease_device`. Set `TAPFLOW_INTERACTION_IOS=agent-device` on an iOS agent to use agent-device for MCP input. Browser sessions use Tapflow's native input. If the CLI is missing or its device check fails, the agent logs the fallback and uses native input. Text is sent to agent-device through stdin. The agent stops the private daemon and XCTest runner when the holder releases the device. The WebSocket protocol adds `DeviceLease.payload.clientKind` and `interaction:holder`.

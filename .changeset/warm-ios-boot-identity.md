---
"@tapflowio/protocol": patch
"@tapflowio/relay": patch
"@tapflowio/ios-agent": patch
"@tapflowio/agent-core": patch
---

Preserve warm iOS runner-pool eligibility after the agent reconnects past grace. The WebSocket protocol adds an optional UUID `bootId` to device reports and the `device:ready` payload. The relay restores a recorded automated boot when the agent reports the same live ID. A failed marker check suspends warm eligibility until a successful check confirms the same boot. For a lease pinned to a confirmed boot, the relay sends `expectedBootId` to an agent advertising `lease-boot-proof`.

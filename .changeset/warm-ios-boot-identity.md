---
"@tapflowio/protocol": patch
"@tapflowio/relay": patch
"@tapflowio/ios-agent": patch
"@tapflowio/agent-core": patch
---

Preserve warm iOS runner-pool eligibility after the agent reconnects past grace. The WebSocket protocol adds an optional UUID `bootId` to device reports and the `device:ready` payload. The relay restores a recorded automated boot when the agent reports the same live ID. A failed marker check suspends warm eligibility until a successful check confirms the same boot. Before resetting a previously marked simulator, the iOS agent checks the marker it last reported.

The iOS agent refuses automated boots while a marker change is being reported. After a refused warm lease, the simulator is eligible for a cold lease once its shutdown is confirmed.

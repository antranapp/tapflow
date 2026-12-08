---
"@tapflowio/protocol": patch
"@tapflowio/agent-core": patch
"@tapflowio/ios-agent": patch
"@tapflowio/android-agent": patch
"@tapflowio/relay": patch
"tapflow": patch
---

An Admin can turn off the iOS network library and the audio tap helper per platform agent, for a Mac whose security policy forbids them. The setting is saved by the agent and applies at its next start; `TAPFLOW_DISABLE_HELPERS` forces a helper off on one Mac.

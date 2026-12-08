---
"@tapflowio/agent-core": minor
"@tapflowio/ios-agent": minor
"@tapflowio/android-agent": minor
"@tapflowio/protocol": minor
"@tapflowio/relay": minor
---

A QA session can be shared by link. **Share** in the session gives a link that signed-in teammates open to join the same running device: nothing is reset or reinstalled. One person drives at a time and anyone can take control at once; everyone sees each other's cursors. While sharing is open, installing a different build, clearing app data and run resets are refused until sharing stops. Adds the `share:*` messages and the `session-share` relay feature to the protocol.

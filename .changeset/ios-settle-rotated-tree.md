---
"@tapflowio/ios-agent": patch
---

Wait for iOS tree geometry to settle after a device rotation. Native and agent-device tree queries share the settle window. If the window aspect differs from the screen at the retry deadline, the agent returns the latest tree with a log entry.

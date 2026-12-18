---
"@tapflowio/ios-agent": minor
---

The iOS simulator screen is captured the way serve-sim does it: a frame is encoded when the simulator draws, up to `TAPFLOW_IOS_MAX_FPS` (60 by default), with a 5 fps floor on a still screen and a bitrate that follows the screen size. `TAPFLOW_IOS_CAPTURE=legacy` brings back the 30 fps capture for this release.

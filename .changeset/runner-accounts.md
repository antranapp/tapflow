---
'@tapflowio/relay': patch
'@tapflowio/protocol': patch
'@tapflowio/flow-runner': patch
'@tapflowio/mcp-server': patch
'tapflow': patch
---

Runner accounts: an Admin creates a runner (`POST /api/v1/runners`) and gives its `tflw_run_` token to an AI agent or a CI job. A runner can lease only the devices an Admin put in the runner pool (`runnerPool` in device prefs), drive and reset the device it leased, upload scratch builds that are kept for a day and left out of people's build lists (only of an app that already has the build's bundle ID; anything else is refused with 404), and record its own flow runs. Anything else it sends on the WebSocket gets a `runner:refused` answer, and the socket stays open; every other REST route that needs a credential answers its token with 401. The relay reads a runner token on every socket, loopback included, so a runner on the relay's own Mac is held to the same limits. `tapflow token set` accepts a runner token and checks it at `GET /api/v1/runner`. When a scratch build is purged, its runs are kept for the usual week instead of being deleted with it.

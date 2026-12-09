---
"@tapflowio/relay": patch
---

<!-- changelog: internal — only the dashboard's dev server (`pnpm dev`) builds a different link; a built dashboard keeps the relay's port as before -->

Under `pnpm dev`, when the relay reports no public address, a link the dashboard builds for a teammate (share, invite, password reset, comment) uses the dev server's port instead of the relay's, which serves no dashboard in dev.

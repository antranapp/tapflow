---
"@tapflowio/relay": patch
---

<!-- changelog: internal — an installed relay serves the dashboard on its own port, so the fallback link is unchanged there; only a dashboard served on another port (Vite under `pnpm dev`) sees a different link -->

When the relay reports no public address, a link the dashboard builds for a teammate (share, invite, password reset) uses the relay's LAN host with the port the page was loaded from, not the relay's port. Under `pnpm dev` the link pointed at the relay on 4000, which serves no dashboard there.

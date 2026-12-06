---
"@tapflowio/protocol": patch
"@tapflowio/agent-core": patch
"@tapflowio/ios-agent": patch
"@tapflowio/android-agent": patch
"@tapflowio/relay": patch
---

The Mac card in a QA Session shows free disk space. Agents report free and total space on the volume that holds the user's home directory (where simulators and Android emulator images live) as the optional `diskFreeMB` and `diskTotalMB` fields of `agent:resources`, read with one `statfs` call per 5-second report. The card draws a third bar, **Disk**, filled by how much is used and labelled by what is free. It is shown only: the health dot and admission do not look at it. An agent from before this release sends no disk reading, and its card shows no Disk bar.

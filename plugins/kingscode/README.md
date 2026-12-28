# KingsCode

Connect Claude to coding agents running on your KingsCode machines. The plugin can list your machines, summarize progress across selected projects and machines, identify blocked work and review what agents and their subagents reported. With agent access, it can also start new work in a separate Git worktree on a chosen machine, send follow-ups to threads in shared projects, stop a running thread and change a thread's permission mode.

## Setup

1. In Claude, choose **Connect** on KingsCode. A KingsCode page opens.
2. In KingsCode, open **Settings → Environments → Connect an assistant**, choose your projects and copy the code. Turn on KingsCode Connect first if it is off. On a server, run `kingscode connect assistant`.
3. Paste the code on the KingsCode page.

The computer running KingsCode must stay on. Access is read-only unless you allow agents, and you can revoke it in KingsCode at any time.

## Examples

- “Summarize activity since yesterday in the shared website project.”
- “Which KingsCode threads are waiting for my input?”
- “Review the evidence for the latest bug fix and list missing tests.”
- “Start a Codex thread in the website project to reproduce the navigation bug in a separate worktree.”

Thread contents may contain private information. The connected app and your Connect operator can see the requests and responses. The review skill uses agent reports and cannot independently inspect files. Monitoring and briefings run on demand unless the host app schedules them.

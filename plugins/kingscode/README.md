# KingsCode

Connect Claude to coding agents running on a KingsCode machine. The plugin can summarize progress across selected projects, identify blocked work and review what agents reported. With agent access, it can also start new work in a separate Git worktree and send follow-ups to threads this connection created.

## Setup

Use a trusted, OAuth-enabled KingsCode Connect server. The machine running KingsCode must remain online. Start sign-in from Claude, check the server address and callback destination, then open Settings → Environments → Agent plugins in KingsCode. Select projects, generate a five-minute code and enter it only on your server's sign-in page. Read-only is the default. Revoke each grant in KingsCode when done.

## Examples

- “Summarize activity since yesterday in the shared website project.”
- “Which KingsCode threads are waiting for my input?”
- “Review the evidence for the latest bug fix and list missing tests.”
- “Start a Codex thread in the website project to reproduce the navigation bug in a separate worktree.”

Thread contents may contain private information. The connected app and your Connect operator can see the requests and responses. The review skill uses agent reports and cannot independently inspect files. Monitoring and briefings run on demand unless the host app schedules them.

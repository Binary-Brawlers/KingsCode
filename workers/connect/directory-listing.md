# KingsCode store listing

What to enter at [claude.ai/directory/manage](https://claude.ai/directory/manage) → **Submit new** → **MCP connector**. It needs a paid Claude account.

| Field | Value |
| --- | --- |
| Name | KingsCode |
| One-liner | Check on and direct the coding agents running on your own computer. |
| Server URL | `https://connect.kingscode.dev/mcp` (the same for everyone) |
| Transport | Streamable HTTP |
| Authentication | OAuth with dynamic client registration or a client ID metadata document |
| Documentation | https://github.com/Binary-Brawlers/KingsCode/blob/main/workers/connect/plugins.md |
| Privacy policy | https://connect.kingscode.dev/privacy |
| Website | https://kingscode.dev |
| Support contact | support@kingscode.dev |
| Icon | [icon-512x512.png](../../apps/web/public/icon-512x512.png) |

## Description

KingsCode runs coding agents such as Claude Code and Codex on your own computer. Connect it to ask what your agents are doing, read their threads and find work that is waiting for you, from any device. If you allow it, Claude can also start an agent on a task and send it follow-ups.

You choose which projects to share and confirm with a one-time code. Access is read-only by default, ends after 90 days and can be revoked at any time. Agents started this way work in a separate Git worktree and ask for your approval. Your computer must be on with KingsCode running.

## Use cases

1. “What are my coding agents working on in my website project?”
2. “Which KingsCode threads are waiting for my input, and what do they need?”
3. “Start an agent in my website project to fix the broken navigation menu, then tell me the thread it is in.” (needs agent access)

## Tools

| Tool | Title | Kind |
| --- | --- | --- |
| `machine_list` | List machines | Read only |
| `project_list` | List shared projects | Read only |
| `thread_list` | List threads | Read only |
| `thread_read` | Read a thread | Read only |
| `thread_launch` | Start a coding agent | Write |
| `thread_send` | Message a coding agent | Write |
| `thread_interrupt` | Stop a coding agent | Write |
| `thread_set_permission` | Change a thread's permission mode | Write |

## Data handling

The server passes requests and results between Claude and the user's computer and does not store their contents. It stores OAuth records, machine names and hashed one-time codes.

## Reviewer access

Reviewers need a running computer to connect to. Before submitting:

1. Set up KingsCode on a machine that stays on, with its own KingsCode Cloud account and only a sample project with a few finished threads. Never use a machine with real projects.
2. When Anthropic asks for access by email, run `kingscode connect assistant` there and send a fresh code. Codes last five minutes, so agree a time first.

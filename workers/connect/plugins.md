# KingsCode agent plugins

Use one Connect server to share selected projects with Claude Duet, Grok Bot, ChatGPT or another client that supports remote MCP over Streamable HTTP and OAuth with PKCE. Each sign-in reaches one machine, which must be online. Through it the assistant can also use projects on your other machines that it is linked to, such as the other computers on your Connect account, if you share them in the same code. The settings label helps you identify a grant and does not verify the client. Always check the destination shown during sign-in.

## Use the hosted server

`https://connect.kingscode.dev/mcp` is open to anyone with a KingsCode Cloud sign-in, so there is no server to set up.

1. In your assistant, connect KingsCode from its store, or add that address as a custom connector with OAuth. A KingsCode page opens.
2. In KingsCode, open **Settings → Environments → Connect an assistant**, choose your projects and copy the code. Turn on KingsCode Connect first if it is off. On a server, run `kingscode connect assistant`.
3. Paste the code on the KingsCode page.

The rest of this page is for running your own server and for details. The store submission is prepared in [directory-listing.md](directory-listing.md).

## Enable the gateway on your own server

1. Set up [KingsCode Connect](README.md) with an explicit account allowlist and a dedicated public HTTPS hostname on port 443. The gateway is off until both bindings below are configured.
2. From `workers/connect`, run `npx wrangler kv namespace create OAUTH_KV`. Give this deployment its own namespace. Set `MCP_ORIGIN` in the existing `[vars]` section of `wrangler.toml` to the exact Connect origin without a trailing slash. Add the KV binding at the end of the file.

   ```toml
   # Under the existing [vars]
   MCP_ORIGIN = "https://connect.example.org"

   # At the end
   [[kv_namespaces]]
   binding = "OAUTH_KV"
   id = "replace-with-the-namespace-id"
   ```

3. Review the operator’s privacy and retention practices, restrict access to Worker logs and storage, and disable request body logging. `wrangler.toml` limits client registration per address and tool calls per account. Adjust those limits for your use. Deploy with `npx wrangler deploy`. Check that `GET /.well-known/oauth-protected-resource/mcp` advertises the right URL and an unauthenticated `POST /mcp` returns 401.
4. In KingsCode **Settings → Environments**, share the machine using that exact Connect origin, then expand **Connect an assistant**. Upgrade both the daemon and Worker before creating codes. Creating or revoking a grant reconnects the host socket, briefly interrupting existing relay streams.

![Agent plugin settings with an example project and a custom client](agent-plugins.png)

## Connect an app

Copy the MCP URL from KingsCode. Use a separate code for each installation.

| Client | Setup |
| --- | --- |
| [Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet) | In Claude, add a [custom web connector](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) with OAuth. Use automatic registration or Claude’s published identity. Enable the connector in your account and check Duet. |
| [Grok Bot](https://docs.grok.com/grok-bot/mcp) | In Connect apps, add a custom connector using Remote HTTPS. Enter the URL, add the plugin and sign in. |
| [ChatGPT and Codex](https://developers.openai.com/api/docs/guides/custom-mcp-server) | Add a custom MCP server in ChatGPT Plugins, choose OAuth, create a plugin and install it. [Dots](https://learn.chatgpt.com/docs/dots/computers-and-apps) can use supported account plugins. Check whether the installed plugin appears for your dot. |
| Other MCP clients | Choose **Other** and name it. Under **KingsCode isn't in your assistant's store?**, copy the address, or the JSON for clients that accept the `mcpServers` configuration format. |

Check the callback and server address before entering a code. Select up to 64 projects on this computer and on each of your other linked machines. Start with read-only access. Generate the code and paste it only into the Connect authorization page. It can be redeemed once within five minutes. Never enter a device link, an account secret or an agent token. A code grants whoever redeems it the access you selected.

Try asking the assistant to list your machines, summarize a thread and its subagents and identify unresolved questions. Read-only grants expose `machine_list`, `project_list`, `thread_list` and `thread_read`. With agent access, `thread_launch` starts work in a Git worktree, `thread_send` messages any thread in a shared project, `thread_interrupt` stops a running turn and `thread_set_permission` changes a thread's permission mode. A worktree separates changes but is not a security sandbox. Agent runs may incur provider charges. If a write times out, inspect the thread list before retrying.

### Machines and permission modes

- `machine_list` returns each shared machine with a stable `machineId`, name, OS, `online` or `offline` status, last seen time and its shared projects, plus the permission modes, which of them this connection may use and the highest one each machine's link allows (`maxPermissionMode`). `project_list` lists a project once with every machine it is on.
- `thread_list` and `thread_read` cover every shared machine. Threads report `state` (`running`, `waiting_for_input`, `done`, `stopped`, `failed` or `idle`) and any open permission request or question. `thread_read` also returns `pendingRequests` and the thread's `subagents`.
- `thread_launch` takes an optional `machineId`. A `projectId` from another machine is matched by project name. If that machine shares several projects with the name, the answer lists them instead of picking one. Without `machineId` the thread runs on the machine that has the project. The answer names the machine used, or explains that it is offline or lacks the project.
- `thread_launch` takes an optional `permissionMode` (`approval-required`, shown as Supervised, `auto-accept-edits`, `auto` or `full-access`). Without it the thread uses the user's own default permission mode on that machine and project. The answer includes `permissionMode` and `permissionModeSource`.
- The access chosen for the code is the highest mode the connection may use for launching, messaging or switching threads: read only, Supervised, or up to full access. Codes created before this change keep the Supervised limit. A thread running above the limit cannot be messaged.
- The machine you sign in to checks the machine and project list on every call. Other machines are reached only through that machine's own links, which carry the connection's limit, so a connection never reaches a machine or project you did not share.

Use **Revoke** to stop a connection, including one whose sign-in you abandoned. Grants expire after 90 days. Revocation blocks further calls, but existing work continues and previously shared messages may remain in the assistant’s history. Disconnect in the assistant too.

### Headless setup

Run `kingscode connect assistant` and answer its questions. It signs in first if needed. For scripts, replace the example project ID with an existing project ID. Keep the returned code private.

```sh
echo '{"label":"Team assistant","projectIds":["project-id"],"access":"read-only"}' | kingscode connect mcp-invite | jq -r .mcpCode
kingscode connect status | jq .mcpClients
kingscode connect mcp-revoke CLIENT_ID
```

Use `approval-required` to enable agent work. Other access levels and empty project lists are refused.

## Discovery and distribution

The public [AI Catalog and Server Card](https://ts.sdk.modelcontextprotocol.io/v2/servers/server-card.html) at `/.well-known/ai-catalog.json` and `/mcp/server-card` advertise the endpoint. This discovery convention is experimental. Clients without discovery can enter `/mcp` on the same origin. OAuth discovery, dynamic client registration and client ID metadata documents work independently of the app name. Clients need S256 PKCE and HTTPS or loopback callbacks. Only authenticated clients can discover the granted tools with `tools/list`. Clients that only support stdio or proprietary plugins require separate integration.

The Claude bundle adds four skills for delegation, monitoring, reviewing agent reports and briefings. To build a directory for your deployment, run from the repository root with a new output path.

```sh
node scripts/build-claude-plugin.mjs https://connect.example.org ./dist-plugin
claude plugin validate --profile directory ./dist-plugin
```

Review the deployed `/privacy` notice for your own service, test with a real account and follow [Anthropic’s submission process](https://claude.com/resources/articles/build-plugins-for-claude) if publishing. Installation, marketplace review, account eligibility and background scheduling are controlled by each platform.

## Trust boundary

Ordinary Connect device streams remain end-to-end encrypted. Plugin traffic is different. The assistant and the Connect Worker process prompts, tool results and authorized project conversations in plaintext at their respective endpoints. Only enable plugins with a trusted operator. The Worker stores OAuth records in KV and short-lived code hashes in the account object. The daemon retains the peer grant, derives its local credential and rechecks authorization on every request. OAuth access to the gateway does not confer general device access. No daemon port needs to be made public.

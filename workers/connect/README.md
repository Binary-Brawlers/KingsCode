# KingsCode Connect Worker (Cloudflare Workers + Durable Objects)

A self-hosted relay that lets your devices reach your KingsCode machines when neither side accepts inbound connections. Each machine's daemon keeps one WebSocket open to the relay, and each device opens its own. The relay forwards opaque text between them. End-to-end encryption is the job of the daemon and client, not this Worker.

Each account is one SQLite-backed Durable Object that stores the device and machine lists. Its WebSockets hibernate, so idle connections do not keep the object running.

**Optional [remote MCP plugins](plugins.md)** let assistants use selected projects. Unlike the device streams described here, plugin requests and responses are visible to the Worker. The gateway is disabled by default.

## 1. Create an account

Use Node.js 22.18 or newer. Generate a separate 256-bit **account secret** for each user and keep it in a password manager. The daemon derives an admin token from the secret and uses the hash of that token as the public account ID. This prints only the ID and stores the secret in a new private file outside the checkout.

```sh
umask 077
secret_file=$(mktemp)
openssl rand -hex 32 > "$secret_file"
node -e 'const crypto = require("node:crypto")
const secret = require("node:fs").readFileSync(process.argv[1], "utf8").trim()
const admin = crypto.createHmac("sha256", secret).update("kc-admin-v1").digest("hex")
console.log(crypto.createHash("sha256").update(admin).digest("hex"))' "$secret_file"
```

Set `ALLOWED_ACCOUNTS` in `wrangler.toml` to the printed ID, separating multiple IDs with commas. No Clerk keys, shared Worker secrets, per-machine Cloudflare Tunnels or public daemon ports are needed. An empty or missing allowlist denies access to every account unless `CLOUD_ORIGIN` is configured. Use a dedicated HTTPS hostname with no redirects, restrict Cloudflare account access and configure rate limits before exposing the service.

### Hosted sign-in with KingsCode Cloud

To let KingsCode Cloud users join automatically without managing account secrets, set `CLOUD_ORIGIN` in `wrangler.toml` (for example `https://cloud.kingscode.dev`). Leave `CLOUD_ORIGIN` empty on a private self-hosted relay, or any Cloud user can create an account on it.

When `CLOUD_ORIGIN` is set:
- Clients exchange a single-use Cloud ticket at `POST /v1/cloud/join` (`Authorization: Bearer <ticket>`). The relay redeems the ticket at `{CLOUD_ORIGIN}/v1/connect/redeem` to obtain Cloud's opaque `subject` ID.
- The first computer creates the Connect account and pins its machine identity. If the answer is lost, repeating the request with the same account secret and machine finishes it.
- Later computers and devices are registered as temporary joiners (15 minutes, max 16 per account) so they can connect to online computers on the account and perform an X25519 pairing handshake. Both sides display an 8-digit code derived from the commitment, ephemeral keys, and machine identity; only after the owner approves the matching code on an existing computer and confirms it on the newcomer are the account secret (for computers) or device key (for devices) delivered end-to-end encrypted.
- If all computers on an account are lost, a computer can pass `"replace": true` to start a fresh account and retire the old one. The old account's computers then get `410` from `GET devices` and end the sessions of the devices they approved.
- Every 15 minutes the relay asks `{CLOUD_ORIGIN}/v1/connect/status` whether the user is suspended. A suspended user's computers and devices are disconnected and get `403 account_suspended` until the suspension is lifted; nothing is deleted. If Cloud gives no clear answer, nothing changes. Direct connections that do not pass through the relay are not affected.

## 2. Deploy

```sh
cd workers/connect
npx wrangler login
npx wrangler deploy
```

## 3. Enroll and link

Use the HTTPS origin printed by Wrangler, without a path or trailing slash. The first host connection for a machine pins its Ed25519 identity. Every enrolled host holds the full account secret. Enroll only machines you administer.

- In desktop **Settings → Environments**, share the computer using this origin, its label and the account secret. Only for private development, `ALLOWED_ACCOUNTS = "*"` lets the daemon generate a new secret when this field is blank. Save it before closing the settings page. This permits anyone with network access to register and use the relay.
- On a headless host start `kingscode serve` or the installed service as usual. Supply the same secret over a trusted channel. This example uses jq and reads the file created above. The command returns the account secret at enrollment, so the example filters it before display.

```sh
jq -n --rawfile secret "$secret_file"   '{origin:"https://connect.example.com", label:"Linux VPS", secret:($secret|rtrimstr("\n")), routes:[]}'   | kingscode connect enable | jq 'del(.secret)'
kingscode connect status
```

- Create a **separate link for each client** in desktop settings, or run `kingscode connect invite Phone | jq -c .link`. The QR code and JSON contain a reusable device credential. Do not send them to third parties. On mobile open Connect and scan or paste the link, then tap Connect. On desktop paste it or choose **Use in this app**.
- Approve the device on each host in settings or with `kingscode connect approve DEVICE_ID`. Get the ID from `kingscode connect status`. Each new machine appears on the next foreground sync, normally within 30 seconds. It requires its own approval. The launch token stays on its host. Connect uses the normal pairing scopes, which exclude computer control.
- Use `kingscode connect revoke DEVICE_ID` to drop one approval or `kingscode connect remove DEVICE_ID` to remove account access. Removing closes broker sockets and sends a revocation to all online hosts. Hosts reconcile the device list every 30 seconds in case a notice was missed. A disconnected host cannot learn about an account removal until it reconnects. For immediate offline revocation, revoke locally. While the service is down, `kingscode connect status` reports `"reachable":false` and lists only the devices approved on that host, which you can still revoke there or in settings.
- `kingscode connect disable` stops this host, revokes its grants, clears its enrollment and attempts to remove its directory entry. If the relay is down, its offline entry may remain. Wipe the account secret file securely after enrollment. Use `--data-dir PATH` for an alternate daemon. Rebuild the mobile app to include the preview listener module.

![Desktop settings showing direct, relayed and pending machines using sample data](settings.png)

LAN mode also advertises private IPv4 endpoints. Clients open an encrypted WebSocket directly to `/api/connect/lan/{deviceId}` there. The signed-in client sends its nonce first and validates an encrypted grant response, without sending a directory token or plaintext bearer. Platforms that disallow insecure WebSocket upgrades fall back to HTTPS or the relay. Native desktop preview forwarding currently uses the encrypted relay when this LAN route is selected.

Other direct routes are canonical HTTPS origins from the daemon exposure policy or the optional `routes` array. Clients try LAN, tailnet and public hosts in order and verify a fresh Ed25519 descriptor proof for the exact authority before using the bearer. The host must advertise and sign that authority and the device must trust its HTTPS certificate. The directory and encrypted grant exchange require the service even when subsequent traffic goes direct. Route changes are evaluated on sync. Unreachable routes use the broker. Direct pairing is independent.

### Client behavior and limits

- Discovery runs on startup and every 30 seconds in the foreground. Existing manual pairings take priority. To let Connect manage an already paired host, first approve this client there, then forget the manual pairing.
- Agents on one computer can use every other computer on the account, with no link to approve. The daemon reads the machine list every 30 seconds and links the computers on it, so agents find them with `peer_list`. This gives access to all projects, but a thread started this way never gets more access than the agent that started it. All computers must run a version with this feature.
- To keep a computer out, choose **Forget** for its link where the agent runs, or revoke its session under **Authorized clients** on the computer it reaches. Either lasts until Connect is turned off on the computer where you did it. A link the owner made by hand keeps its own access level until it expires.
- Machine links are reusable credentials. Desktop and web use the existing environment credential store, which may use local storage. Mobile uses secure storage. Remove the device on a host if a link leaks.
- Relay URLs ending in `.kc.invalid` are private to the app. The desktop app and the mobile app bridge dev server previews through local listeners. Arbitrary browser windows cannot use these URLs. Standalone HTML file renders are sandboxed without scripts on the web client. The web media viewer downloads whole files up to 256 MiB. Uploads and some native responses are buffered.
- Each daemon allows 64 concurrent relay streams. Unapproved devices share eight of those while requesting access. Each device approval change currently reconnects the host tunnel. Other devices on that host may briefly reconnect.

## Encrypted stream protocol

The broker authenticates only the outer connection. The daemon derives a per-device key as hex HMAC-SHA256 of `kc-device-v1:{deviceId}` with the account secret. Keys in these HMAC operations are UTF-8 hex text. The client learns only its own key via the link. Each joined socket carries one HTTP exchange or WebSocket. Once ready, client and host exchange independent random 32-byte nonces in lowercase hex, client first. The client prefixes its nonce with `window:` on the wire only. Neither side reuses a session. Each peer allows four outstanding encrypted fragments and replies with the literal `ack` per fragment. Acknowledgements cannot change a cipher counter or act as application data.

Each AES-256-GCM key is the raw HMAC-SHA256 of `kc-connect-v1:{environmentId}:{publicKey}:{clientNonce}:{hostNonce}:{direction}` under the device key. Direction is `in` to the host or `out` to the device. The 12-byte nonce is four zero bytes then a big-endian u64 fragment counter starting at zero per direction. Each fragment encrypts a final flag byte and up to 128 KiB of UTF-8 JSON bytes, with empty AAD and an appended 16-byte tag. Encode as unpadded base64url. Authentication failure terminates the stream. Static device keys do not provide forward secrecy.

Computers reach each other the same way, as one device whose token is the hex HMAC-SHA256 of `kc-computers-v1` with the account secret. They send `computer:{clientNonce}:{environmentId}` instead of `window:{clientNonce}`, and derive keys from `kc-computer-v1:{callerEnvironmentId}:{environmentId}:{publicKey}:{clientNonce}:{hostNonce}:{direction}`. Such a stream carries one `http` exchange. The host replaces its `authorization` with the peer session it keeps for the caller, so that token is never sent. A caller ends its own session with `POST /api/auth/logout`.

- `info` returns pending approval or the host session bearer and direct routes.
- `http` carries method, path, headers and optional base64url body. The response starts with status and headers, then body chunks and an authenticated end marker. The daemon disables redirects and proxies for the local hop.
- `ws` carries a path and optional protocols or preview authorization. After an open acknowledgement, messages carry text or base64url binary. Normal daemon authentication and scopes apply, including first-frame authentication for RPC.

Machine metadata, device labels, timing and sizes are visible to the service. Protect the host database and the desktop credential store. Losing a host compromises the account secret. Re-enroll all hosts under a fresh secret and remove the old ID from the allowlist. A leaked link requires removing that device and issuing a new link.

## Wire contract

Every path is `/v1/{account}/{action}`. Send tokens as `Authorization: Bearer <token>`. Paths with a query string are refused so that tokens stay out of URLs. HTTPS is required except on loopback.

| Request                                | Token           | Result                                                                 |
| -------------------------------------- | --------------- | ---------------------------------------------------------------------- |
| `POST /v1/cloud/join`                  | Cloud ticket    | Creates or asks to join the Cloud user's Connect account               |
| `GET devices`                          | Admin           | `{"devices":[{"deviceId","label"}]}`                                   |
| `POST devices`                         | Admin           | Adds or relabels `{"deviceId","label"}` and returns it                 |
| `DELETE devices/{deviceId}`            | Admin           | `204`. Revokes the device and closes its sockets                       |
| `GET machines`                         | Admin or device | `{"machines":[{"environmentId","label","kind","publicKey","online"}]}` |
| `DELETE machines/{environmentId}`      | Admin           | `204`. Unpins the machine and closes its sockets                       |
| `GET host` (WebSocket)                 | Admin           | Connects a machine                                                     |
| `GET join/{environmentId}` (WebSocket) | First frame     | Connects a device to a machine                                         |

- A device token is 64 lowercase hex characters. `deviceId` is the lowercase hex SHA-256 of that text.
- `publicKey` is a raw Ed25519 public key as unpadded base64url.
- Errors are `{"error": code}`, except `405` and `426`, which have no body. Both `DELETE` requests succeed if the entry is already gone.

### Host socket

Send `X-KC-Machine`: unpadded base64url of the JSON `{"environmentId","label","kind","publicKey"}`. The first connection pins the public key. A later connection with a different key gets `409` until an admin deletes the machine. The label and kind can change on any connection.

| Direction     | Frame                                         |
| ------------- | --------------------------------------------- |
| Relay to host | `{"stream","deviceId","data":string or null}` |
| Host to relay | `{"stream","data":string or null}`            |

`stream` is 32 random lowercase hex characters, unique to one client socket. `data: null` means the client closed, or asks the relay to close it. A host first learns of a stream from its first frame, so it can receive `null` for a stream it has not seen. Frames for a stream that has closed or belongs to another host are ignored.

An account-wide device removal also sends every host a control frame with stream `revoke`, the removed device ID and null data.

A machine has one live host socket. A new one replaces the old one and closes its streams, so a daemon can always recover from a half-open connection. The relay sends no heartbeat. The daemon should send WebSocket protocol pings and reconnect when pongs stop. Text such as `ping` is not a heartbeat; from a host it is an invalid frame.

### Client socket

Send `{"token": "<device token>"}` as the first text frame, then wait for the literal text `ready`. Every later frame is forwarded unchanged in both directions. A frame sent before `ready` closes the socket.

### Close codes

| Code   | Meaning                                                      |
| ------ | ------------------------------------------------------------ |
| `1000` | Stream closed by the host                                    |
| `1003` | Binary frame                                                 |
| `1008` | Invalid host frame, or a client frame sent before `ready`    |
| `1009` | Frame too large                                              |
| `4401` | Unknown or revoked device token                              |
| `4403` | The KingsCode Cloud user is suspended                        |
| `4404` | Machine offline, or its connection was lost                  |
| `4408` | No token within 10 seconds                                   |
| `4409` | Host replaced by a newer connection                          |
| `4410` | Machine removed. The daemon should not reconnect by itself   |
| `4429` | Dropped as the oldest socket when a connection limit was hit |

### Limits

| Limit                          | Value                      | When exceeded          |
| ------------------------------ | -------------------------- | ---------------------- |
| Frame size                     | 1 MiB of UTF-8             | Socket closes (`1009`) |
| Devices per account            | 64                         | `409`                  |
| Machines per account           | 64                         | `409`                  |
| Streams per device and machine | 128                        | Oldest closes (`4429`) |
| Unauthenticated sockets        | 256 per account, 10 s each | Oldest closes (`4429`) |
| Device label, machine kind     | 128 and 64 characters      | `400`                  |

The frame limit covers the JSON envelope on the host side too. Keep `data` about 200 bytes under 1 MiB, and lower still if it contains characters that JSON escapes. An oversized or invalid host frame closes the host socket and all its streams.

## Threat model

- **The relay operator** sees account and device IDs, labels, public keys, connection times, frame sizes and device tokens. The relay can drop, reorder or forge frames, so peers must authenticate each other end to end. Do not rely on `deviceId` or `publicKey` from the relay alone.
- **An admin token holder** controls the account. Pinning catches a changed key, but the relay does not ask a host to prove it holds the private key.
- **Someone who knows the account ID** can open unauthenticated sockets. The limits above bound their cost but not the request rate, so add a Cloudflare rate limiting rule for `/v1/*` if the deployment is public.
- **Every computer on the account** can start agents on all the others, with up to full access. One compromised computer therefore puts all of them at risk. Only add computers you would trust with that.
- **A registered device** is trusted not to flood a machine. The relay has no per-device bandwidth limit, and Workers does not report how much a slow socket has buffered. Peers should limit how much unacknowledged data they send.

## Local checks

Run from the repository root. Tests use local SQLite and in-memory sockets.

```sh
pnpm --filter @kingscode/connect typecheck
pnpm --filter @kingscode/connect lint
pnpm --filter @kingscode/connect test
```

For the loopback integration test, use Node 22.19+ and OpenSSL 3. This starts two temporary daemon processes and a local TLS server with the Worker handlers, SQLite and WebSocket adapters. It checks discovery of a host enrolled after linking, per-host approval, HTTP and RPC access, and revocation. It does not connect to Cloudflare.

```sh
cargo build -p kingscode-daemon --bin kingscode
pnpm --filter @kingscode/connect smoke
```

# Managing a remote KingsCode environment

The macOS and Linux desktop apps can manage an SSH tunnel to KingsCode on a Linux or macOS host. The host needs OpenSSH access and a supported release for its architecture. KingsCode binds its main listener to loopback. You can keep your server's KingsCode port closed to the internet.

## Connect or migrate a forwarded address

For a new machine, choose **Settings → Environments → Add environment → SSH**. Use the same host alias, user and port you use in a terminal. Verify an unfamiliar host key with the server administrator.

If you already paired the server through a forwarded port, open its **Routes → Add route → SSH** instead. Drag SSH above the existing loopback route, which may be labeled **This device**. Confirm that SSH says **In use** and survives a reconnect before removing your old route. A saved loopback URL alone cannot recreate an external tunnel.

The environment row shows the route in use, the daemon version and round-trip time. The time comes from the latest WebSocket heartbeat, including daemon response time. It can take a few seconds to appear. When a connection fails, open **Details** for diagnostics. **Retry now** retries the saved routes. Switched-off environments stay off until you turn them on.

## Run after logout or restart

On the active SSH route, choose **Check service & Tailscale**. When an enabled user service already manages the same data directory, SSH can start it. A disabled service stays disabled. Without a service, SSH can start a detached daemon.

If **Install service** is available, finish active work first. Installation restarts the daemon and interrupts sessions. KingsCode checks that it can identify the detached process before stopping it. A partial installation may need attention on the server. Run `kingscode service status` and `kingscode service logs` before retrying.

- On Linux, a systemd user service may require lingering to start at boot and run after logout. Ask the host administrator to enable it for your account if appropriate.
- On macOS, the LaunchAgent runs in your graphical login session.

Use `kingscode service status --json` to check the manager, data directory, executable and service state. Use `kingscode service start --json` to start an enabled service and check its health. Both accept `--data-dir`. An older CLI may need an update before these commands are available.

## Update every server at once

The update button in the sidebar updates every connected server that supports it, then this app. It appears when the app has an update, and also when the app is current but a server is behind. It works the same over SSH, a forwarded port, a remote link or the relay, because the server does the work. The dialog lists each machine and how many threads are working there. Interrupted threads continue after the restart when **Settings → Continue threads after restarts** is on for that server. Servers that cannot be updated this way are listed with the reason and what to do.

A server offers this when all of these are true:

- It runs on Linux or macOS from the `install.sh` layout, and `current` points at the running release.
- An enabled KingsCode user service runs it with the same data directory.
- It has `curl` or `wget`, `sha256sum` or `shasum`, and on Linux `systemd-run`.

The first release with this feature must still be installed another way, for example with **Update to …** over SSH. Only clients with the `environment:maintain` permission can start an update.

The client sends a version and nothing else. The server refuses anything but a newer release version, downloads that release itself and checks it against the release's checksums while it keeps running. Then a separate systemd unit (`kingscode-update`) or launchd job (`com.kingscode.daemon.update`) takes over, because restarting the service would also stop anything the server started. It does the rest without any connection to a client:

1. Checks the free disk space, repairs a service definition that names one version, and stops the server.
2. Copies the database to `<data-dir>/server-update/kingscode.db`, readable only by you. Each update replaces the previous copy.
3. Switches `current`, starts the new release and waits until it is healthy with the right version and environment ID.

If the new release does not start, the updater restores the previous release and service definition. It then compares the database with the copy:

| The new release…                              | What happens                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| did not migrate the database                  | The previous release starts on the database as it is.                         |
| migrated it, but never became healthy         | The copy is restored first. Nothing was saved after it was made.              |
| migrated it and became healthy, then failed   | The new release stays, so no work is lost. The app shows this as a failure.   |

The app shows the outcome after it reconnects. The updater's log is `<data-dir>/server-update/updater.log`.

## Update over SSH

SSH installs KingsCode when it is missing. An existing installation keeps its version across reconnects. When the desktop has a newer release, choose **Update to …** on the active SSH route. KingsCode checks the target identity, stages the matching server package, verifies its release checksum and checks which process or service owns the running daemon. Confirm the restart when active work can be interrupted.

The updater supports the versioned `install.sh` layout, with an enabled matching user service or a daemon launched by SSH. It refuses a downgrade, unrecognized installation, mismatched CLI and running versions, or a process it cannot verify. In those cases, inspect `kingscode info --json` and the service definition on the host.

This uses the same script as the sidebar update, so it also copies the database first and rolls back in the same way. Both take the same lock, `.ssh-update` in the install directory, so only one can run at a time. Keep normal backups of the data directory. If the host loses power or rollback fails, verify the `current` link, inspect service logs and check `kingscode info --json` before reconnecting.

For manual upgrades, the installer attempts `kingscode service repair` without restarting the server. Repair preserves service arguments and custom timeouts. Restart the user service when ready. Reload a macOS LaunchAgent with bootout and bootstrap, or log out and back in.

## Optional settings

- **Tailscale HTTPS** requires Tailscale installed and signed in on the host. Check the service, then choose **Set up Tailscale** and confirm. Tailnet policy controls reachability and KingsCode still requires pairing. Use the advertised HTTPS address and a fresh pairing code with **Add route**. SSH credentials stay with the SSH route.
- **SSH compression** in Environments applies to new SSH control connections on this device. Leaving it off respects your SSH configuration. Compression can save bandwidth on repetitive text and costs CPU. An existing tunnel keeps its negotiated setting until it closes.
- **Predictive typing in remote terminals** under Beta previews simple keystrokes after the shell visibly echoes the first character at a recognized prompt. The preview clears if the output differs. This experimental setting is off by default. Leave it off for sensitive input because the app cannot read the remote terminal's echo flag.

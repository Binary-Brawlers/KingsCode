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

## Update over SSH

SSH installs KingsCode when it is missing. An existing installation keeps its version across reconnects. When the desktop has a newer release, choose **Update to …** on the active SSH route. KingsCode checks the target identity, stages the matching server package, verifies its release checksum and checks which process or service owns the running daemon. Confirm the restart when active work can be interrupted.

The updater supports the versioned `install.sh` layout, with an enabled matching user service or a daemon launched by SSH. It refuses a downgrade, unrecognized installation, mismatched CLI and running versions, or a process it cannot verify. In those cases, inspect `kingscode info --json` and the service definition on the host.

On startup failure the updater attempts to restore the previous executable link and service definition and checks the old daemon again. This does not undo database migrations. Keep normal backups of the data directory. If the host loses power or rollback fails, verify the `current` link, inspect service logs and check `kingscode info --json` before reconnecting.

For manual upgrades, the installer attempts `kingscode service repair` without restarting the server. Repair preserves service arguments and custom timeouts. Restart the user service when ready. Reload a macOS LaunchAgent with bootout and bootstrap, or log out and back in.

## Optional settings

- **Tailscale HTTPS** requires Tailscale installed and signed in on the host. Check the service, then choose **Set up Tailscale** and confirm. Tailnet policy controls reachability and KingsCode still requires pairing. Use the advertised HTTPS address and a fresh pairing code with **Add route**. SSH credentials stay with the SSH route.
- **SSH compression** in Environments applies to new SSH control connections on this device. Leaving it off respects your SSH configuration. Compression can save bandwidth on repetitive text and costs CPU. An existing tunnel keeps its negotiated setting until it closes.
- **Predictive typing in remote terminals** under Beta previews simple keystrokes after the shell visibly echoes the first character at a recognized prompt. The preview clears if the output differs. This experimental setting is off by default. Leave it off for sensitive input because the app cannot read the remote terminal's echo flag.

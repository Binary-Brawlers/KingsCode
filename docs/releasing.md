# Releasing KingsCode

KingsCode ships two tracks from the single `main` branch:

| Track  | Version        | GitHub release         | Who gets it                                      |
| ------ | -------------- | ---------------------- | ------------------------------------------------ |
| Stable | `X.Y.Z`        | marked **Latest**      | everyone on the Stable update track (default)    |
| Beta   | `X.Y.Z-beta.N` | marked **Pre-release** | people who chose Beta in Settings → Update track |

Every build is made by GitHub Actions (`.github/workflows/release.yml`) for macOS Apple Silicon,
macOS Intel, Windows x64 and Linux x64. The same run also builds the headless `kingscode` CLI for
Linux x64/arm64 and macOS arm64/x64. Nothing is built on a developer machine.

## Cutting a release

1. Make sure CI is green on `main`.
2. Optionally commit `release-notes/<version>.md` with the highlights (see below).
3. GitHub → **Actions** → **Release** → **Run workflow** on `main`:
   - **channel** `beta` for a prerelease, `stable` for a release.
   - **version**: leave empty in the normal flow. Fill in `X.Y.Z` only to start a new version
     (for example `0.2.0` to begin the 0.2.0 betas).
4. The workflow then:
   1. works out the version and tag from the existing tags (`scripts/release/lib.mjs`):
      - beta: continues the current beta series (`0.2.0-beta.3` → `0.2.0-beta.4`), or starts the
        next patch after the latest stable;
      - stable: promotes the version of the newest beta (`0.2.0-beta.4` → `0.2.0`);
   2. writes the release notes (`scripts/release/notes.mjs`) and creates a **draft** release;
   3. builds all four desktop platforms and all four headless targets in parallel and uploads
      their installers/tarballs to the draft (each macOS job builds both the app and the headless
      CLI, because macOS runners are scarce);
   4. once every build succeeded: uploads `SHA256SUMS.txt` and the update feed `latest.json`,
      publishes the release (which creates the tag), and updates the Beta update feed.

   If any platform fails, nothing is published; fix the problem and run the workflow again (the
   leftover draft is replaced).

A typical cycle: ship a few betas (`0.2.0-beta.1`, `-beta.2`, …), then run the workflow with
`stable` to publish `0.2.0`. The next beta becomes `0.2.1-beta.1` (or pass `0.3.0` to start a
minor).

## Release assets

| File                                            | Platform                         |
| ----------------------------------------------- | -------------------------------- |
| `KingsCode-<version>-macos-arm64.dmg`           | macOS, Apple Silicon             |
| `KingsCode-<version>-macos-x64.dmg`             | macOS, Intel                     |
| `KingsCode-<version>-windows-x64-setup.exe`     | Windows x64 (NSIS installer)     |
| `KingsCode-<version>-linux-x64.AppImage`        | Linux x64 (portable)             |
| `KingsCode-<version>-linux-x64.deb`             | Debian / Ubuntu                  |
| `KingsCode-<version>-linux-x64.rpm`             | Fedora / RHEL / openSUSE         |
| `kingscode-daemon-<version>-linux-x64.tar.gz`   | Linux x64 headless CLI           |
| `kingscode-daemon-<version>-linux-arm64.tar.gz` | Linux arm64 headless CLI         |
| `kingscode-daemon-<version>-macos-arm64.tar.gz` | macOS Apple Silicon headless CLI |
| `kingscode-daemon-<version>-macos-x64.tar.gz`   | macOS Intel headless CLI         |
| `SHA256SUMS.txt`                                | checksums of all of the above    |

The `*.app.tar.gz`, `*.sig` and `latest.json` files are for the in-app updater. Headless tarballs
are produced by `node scripts/release/release.mjs package-headless` and recorded as `kind:
"headless"` build fragments by `release.mjs fragment`; `finalize` requires one fragment for every
desktop and headless target, but only desktop fragments feed `latest.json`.

### Desktop install from a terminal

```sh
curl -fsSL https://kingscode.dev/install-desktop.sh | sh    # macOS
irm https://kingscode.dev/install-desktop.ps1 | iex         # Windows (PowerShell)
```

These install the latest stable desktop app from the files above: `*.app.tar.gz` on macOS and
`*-setup.exe` on Windows, from the updates CDN with GitHub as the fallback. Both check the file
against `SHA256SUMS.txt` before touching the installed app, stop if KingsCode is open, and need no
admin rights. Set `KINGSCODE_VERSION` to install another version. The builds aren't notarized or
code-signed, but the first-launch warnings mostly come from the mark browsers put on downloads,
which these commands don't add.

`scripts/install-desktop.sh` and `scripts/install-desktop.ps1` are published verbatim from
`apps/marketing/public/`; a unit test keeps the copies byte-identical. They go live when the
marketing site is deployed.

## Headless CLI

The standalone `kingscode` daemon (no desktop app) is for servers, Mac minis and cloud VMs. Each
tarball contains `bin/kingscode`, the built web app in `share/kingscode/web`, `LICENSE` and a short
`README.txt`. The daemon serves the web app from `<exe dir>/../share/kingscode/web` (it resolves
symlinks first, so the installer's `current` link works).

The macOS CLI needs macOS 13.3 or later, like the desktop app: the same job builds both, and sharing
compiled code requires the same deployment target.

### One-line install

```sh
curl -fsSL https://kingscode.dev/install.sh | sh
```

`scripts/install.sh` is published verbatim as `apps/marketing/public/install.sh`
(https://kingscode.dev/install.sh); a unit test keeps the two files byte-identical. It detects the
OS/arch, downloads the matching tarball plus `SHA256SUMS.txt`, verifies SHA-256, installs into
`~/.local/lib/kingscode/versions/<version>` and points `~/.local/bin/kingscode` at
`~/.local/lib/kingscode/current`. It never uses sudo and keeps older versions.

| Variable                  | Default                                                                     | Purpose                                                                                                                 |
| ------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `KINGSCODE_VERSION`       | latest release                                                              | Version to install, e.g. `0.2.8`                                                                                        |
| `KINGSCODE_DOWNLOAD_BASE` | `https://github.com/Binary-Brawlers/KingsCode/releases/download/v<version>` | Where the tarball and `SHA256SUMS.txt` come from; `file:///abs/dir` is supported (then `KINGSCODE_VERSION` is required) |
| `KINGSCODE_INSTALL_DIR`   | `$HOME/.local/lib/kingscode`                                                | Versioned install root                                                                                                  |
| `KINGSCODE_BIN_DIR`       | `$HOME/.local/bin`                                                          | Where the `kingscode` symlink goes                                                                                      |

Both server updaters, the sidebar's and SSH's, use `KINGSCODE_STAGE_ONLY=1` to verify and unpack a release before switching
`current`. In this mode the installer leaves the active release, command link and service alone.
A normal upgrade attempts to repair a version-pinned service without restarting it.
See [remote environments](remote-environments.md) for restart and rollback details.

A server is updated by the script inside the release it already runs (`crates/ssh/src/update.sh`),
which calls the new release's `kingscode`. So every release must keep `--version`, `info --json`,
`service repair` and the hidden `update-database <check|backup|state|restore>` working as they do
now, or older servers cannot update to it.

After a first install, run `kingscode service install` (systemd user unit on Linux, launchd agent on
macOS) and then `kingscode pair`.

### Testing install.sh locally

`scripts/install.sh` can install from a local directory, so no release is needed. Build a fake
release directory containing `kingscode-daemon-9.9.9-<label>.tar.gz` (a stub `bin/kingscode` plus
`share/kingscode/web/index.html`) and a matching `SHA256SUMS.txt`, then:

```sh
KINGSCODE_VERSION=9.9.9 \
KINGSCODE_DOWNLOAD_BASE="file:///tmp/fake-release" \
KINGSCODE_INSTALL_DIR=/tmp/kingscode-test/lib \
KINGSCODE_BIN_DIR=/tmp/kingscode-test/bin \
  sh scripts/install.sh
```

The `install.sh` tests in `scripts/release/lib.test.mjs` do exactly this, including a
mismatched-checksum case that must install nothing:

```sh
node --test scripts/release/lib.test.mjs
```

## Release notes

`scripts/release/notes.mjs` writes notes in this shape:

- a headline: `v0.2.0 · 42 changes from 3 contributors`;
- up to seven crisp, single-line highlights, taken from `release-notes/<version>.md` when it exists
  (its `- ` bullet lines; write it before running the workflow, e.g. by asking Claude in a local
  session to draft it from the commits). Otherwise DeepSeek writes them when the `DEEPSEEK_API_KEY`
  secret is set, else the newest commit subjects are used, so a release never waits on it;
- a `Plus N more changes.` line when the release contains additional commits beyond the highlights;
- a collapsible **Full changelog** containing GitHub's flat `What's Changed` list (falling back to
  commits in the tag range when changes were pushed directly to `main`) and the compare link.
  GitHub renders the contributor avatar strip natively at the bottom.

The highlights alone are also what the app shows in its update popover. You can edit the notes on
the release page after publishing.

## Update feeds

See [`desktop-updates.md`](desktop-updates.md#feeds). In short: Stable reads
`releases/latest/download/latest.json`; Beta reads `releases/download/beta/latest.json`, a rolling
`beta` release that every beta (and any newer stable) overwrites. Don't delete the `beta` release.

## Secrets

Set these under GitHub → Settings → Environments, not as repository secrets: `DEEPSEEK_API_KEY` in
`release-approval`, the rest in `release`. Both environments only run from `main`, and
`release-approval` waits for a maintainer to approve each release, so workflows pushed to other
branches can't read the keys. All are optional: without them releases still build, with the gaps
noted.

| Secret                                                                                                                     | Without it                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `TAURI_UPDATER_PUBKEY`, `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`                                  | no in-app updates: Check for Updates and Update track are hidden                                                              |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | macOS builds are ad-hoc signed and not notarized: users must right-click → Open (or clear the quarantine flag) the first time |
| `DEEPSEEK_API_KEY`                                                                                                         | highlights are the newest commit subjects                                                                                     |

Generate the updater key pair once with
`pnpm --dir apps/desktop exec tauri signer generate -w ~/.tauri/kingscode.key` and keep the private
key safe: losing it means existing installs can no longer verify updates.

Until there is an Apple Developer account, macOS builds are signed with a self-signed certificate
(`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY` set; the notarization
secrets `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID` left unset, so Tauri skips notarization).
This keeps macOS privacy permissions (Accessibility, Screen Recording) across updates. macOS ties
those grants to the app's signing identity, and an ad-hoc signature changes with every build, so
every update would come up without them. Gatekeeper still warns on first install because the build
isn't notarized. Never replace the certificate: a new one resets every user's permissions once.
Keep its `.p12` backed up. The release workflow imports the certificate into its own keychain and
Tauri signs by `APPLE_SIGNING_IDENTITY`: handed `APPLE_CERTIFICATE` directly, Tauri only accepts
Apple-issued certificate names and fails with "failed to resolve signing identity". Set
`APPLE_CERTIFICATE` and `APPLE_SIGNING_IDENTITY` together or not at all: the release stops before
building if only one of them is set.

Windows builds are not code-signed, so SmartScreen shows "More info → Run anyway" until the app
builds reputation or a signing certificate is added.

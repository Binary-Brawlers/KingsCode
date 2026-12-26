#!/bin/sh
# Installs the KingsCode headless daemon (`kingscode`) from a GitHub release.
#
#   curl -fsSL https://kingscode.dev/install.sh | sh
#
# Environment overrides:
#   KINGSCODE_VERSION        Version to install (e.g. 0.2.8); default: the latest release.
#   KINGSCODE_DOWNLOAD_BASE  Base URL of the release assets; default:
#                            https://github.com/Binary-Brawlers/KingsCode/releases/download/v<version>
#                            file:///abs/dir is supported for tests (KINGSCODE_VERSION is then required).
#   KINGSCODE_INSTALL_DIR    Where versions are installed; default: $HOME/.local/lib/kingscode
#   KINGSCODE_STAGE_ONLY     Set to 1 to unpack a verified release without activating it.
#   KINGSCODE_BIN_DIR        Where the `kingscode` symlink is created; default: $HOME/.local/bin
#
# Never uses sudo. Older versions are kept; `current` points at the installed one.
set -eu

# Everything runs inside main(), called on the last line, so a download cut off midway
# through `curl ... | sh` never executes a partial script.
main() {

REPO="Binary-Brawlers/KingsCode"
API_LATEST="https://api.github.com/repos/${REPO}/releases/latest"

error() {
  echo "error: $*" >&2
  exit 1
}

fetch() {
  url=$1
  dest=$2
  case "$url" in
    file://*)
      cp "${url#file://}" "$dest"
      return
      ;;
  esac
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    error "curl or wget is required to download KingsCode."
  fi
}

sha256_of() {
  file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{ print $1 }'
  else
    error "sha256sum or shasum is required to verify the download."
  fi
}

absolute_path() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    *) printf '%s\n' "$(pwd)/$1" ;;
  esac
}

# --- detect the release label -------------------------------------------------

system=$(uname -s)
machine=$(uname -m)
if [ "$system" = "Darwin" ] && [ "$machine" = "x86_64" ]; then
  # Under Rosetta, report the native Apple Silicon build.
  translated=$(sysctl -n sysctl.proc_translated 2>/dev/null || true)
  if [ "$translated" = "1" ]; then
    machine=arm64
  fi
fi
case "${system}/${machine}" in
  Linux/x86_64 | Linux/amd64) label=linux-x64 ;;
  Linux/aarch64 | Linux/arm64) label=linux-arm64 ;;
  Darwin/arm64) label=macos-arm64 ;;
  Darwin/x86_64) label=macos-x64 ;;
  *)
    error "unsupported platform ${system}/${machine}; KingsCode ships Linux (x86_64, arm64) and macOS (arm64, x86_64) builds."
    ;;
esac

# --- resolve the version and download base ------------------------------------

tmp=$(mktemp -d)
staging=""
switch_dir=""
cleanup() {
  rm -rf "$tmp"
  if [ -n "$switch_dir" ]; then
    rm -rf "$switch_dir"
  fi
  if [ -n "$staging" ] && [ -d "$staging" ]; then
    rm -rf "$staging"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

version=${KINGSCODE_VERSION:-}
base=${KINGSCODE_DOWNLOAD_BASE:-}
case "$base" in
  file://*)
    [ -n "$version" ] || error "KINGSCODE_VERSION is required with a file:// KINGSCODE_DOWNLOAD_BASE."
    ;;
esac
if [ -z "$version" ]; then
  fetch "$API_LATEST" "$tmp/latest.json"
  version=$(sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp/latest.json" | head -n 1)
  [ -n "$version" ] || error "could not read the latest version from ${API_LATEST}."
fi
version=${version#v}
case "$version" in
  "" | .* | *[!a-zA-Z0-9.+-]*) error "invalid KingsCode release version." ;;
esac
if [ -z "$base" ]; then
  base="https://github.com/${REPO}/releases/download/v${version}"
fi
base=${base%/}

# --- download and verify ------------------------------------------------------

asset="kingscode-daemon-${version}-${label}.tar.gz"
fetch "${base}/${asset}" "${tmp}/${asset}"
fetch "${base}/SHA256SUMS.txt" "${tmp}/SHA256SUMS.txt"

expected=$(awk -v name="$asset" '$2 == name { print $1; exit }' "${tmp}/SHA256SUMS.txt")
[ -n "$expected" ] || error "SHA256SUMS.txt has no checksum for ${asset}."
actual=$(sha256_of "${tmp}/${asset}")
[ "$actual" = "$expected" ] || error "checksum mismatch for ${asset}: expected ${expected}, got ${actual}."

# --- install ------------------------------------------------------------------

install_dir=$(absolute_path "${KINGSCODE_INSTALL_DIR:-$HOME/.local/lib/kingscode}")
bin_dir=$(absolute_path "${KINGSCODE_BIN_DIR:-$HOME/.local/bin}")
version_dir="${install_dir}/versions/${version}"

mkdir -p "${install_dir}/versions" "$bin_dir"
staging=$(mktemp -d "${install_dir}/versions/.${version}.XXXXXX")
tar -xzf "${tmp}/${asset}" -C "$staging" --strip-components 1
[ -f "${staging}/bin/kingscode" ] || error "the archive is missing bin/kingscode."
chmod +x "${staging}/bin/kingscode"
[ -f "${staging}/share/kingscode/web/index.html" ] ||
  error "the archive is missing share/kingscode/web/index.html."

if [ "${KINGSCODE_STAGE_ONLY:-}" = 1 ] && [ "$install_dir/current" -ef "$version_dir" ]; then
  error "refusing to stage over the active KingsCode release."
fi

backup=""
if [ -e "$version_dir" ]; then
  backup="${install_dir}/versions/.${version}.old.$$"
  rm -rf "$backup"
  mv "$version_dir" "$backup"
fi
if ! mv "$staging" "$version_dir"; then
  if [ -n "$backup" ]; then
    mv "$backup" "$version_dir"
  fi
  error "could not move the new version into ${version_dir}."
fi
staging=""
if [ -n "$backup" ]; then
  rm -rf "$backup"
fi

if [ "${KINGSCODE_STAGE_ONLY:-}" = 1 ]; then
  echo "Staged kingscode ${version} (${label}) in ${version_dir}"
  exit 0
fi

# Stage each link on the destination filesystem. Without -T (GNU) or -h
# (BSD), mv would put the new link inside the previous release directory.
switch_link() {
  destination="$2/$3"
  if [ -d "$destination" ] && [ ! -L "$destination" ]; then
    error "$destination is a directory, not a release symlink."
  fi
  switch_dir=$(mktemp -d "$2/.switch.XXXXXX")
  ln -s "$1" "$switch_dir/link"
  case "$system" in
    Darwin) mv -fh "$switch_dir/link" "$destination" ;;
    Linux) mv -fT "$switch_dir/link" "$destination" ;;
  esac
  rmdir "$switch_dir"
  switch_dir=""
}

switch_link "$version_dir" "$install_dir" current
switch_link "${install_dir}/current/bin/kingscode" "$bin_dir" kingscode

# A service installed by an older version stops every agent when the kernel kills one of their
# commands for using too much memory. Applies without a restart, and never fails the install.
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
if [ "$(uname -s)" = Linux ] && [ -f "${unit_dir}/kingscode.service" ] &&
  ! grep -qs '^[[:space:]]*OOMPolicy=' "${unit_dir}/kingscode.service" \
    "${unit_dir}/kingscode.service.d/"*.conf; then
  if mkdir -p "${unit_dir}/kingscode.service.d" &&
    printf '[Service]\nOOMPolicy=continue\n' >"${unit_dir}/kingscode.service.d/10-oom.conf"; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
fi

echo "Installed kingscode ${version} (${label}) in ${version_dir}"
case ":${PATH:-}:" in
  *":${bin_dir}:"*) ;;
  *)
    echo "Add ${bin_dir} to your PATH, for example:"
    echo "  export PATH=\"${bin_dir}:\$PATH\""
    ;;
esac
echo
echo "Next steps:"
case "$system" in
  Linux) definition="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/kingscode.service" ;;
  Darwin) definition="$HOME/Library/LaunchAgents/com.kingscode.daemon.plist" ;;
esac
if [ -f "$definition" ]; then
  if ! "$version_dir/bin/kingscode" service repair; then
    echo "Warning: service repair failed. Retry with kingscode service repair." >&2
  fi
  echo "  Restart when ready to use the installed version:"
  case "$system" in
    Linux) echo "  systemctl --user restart kingscode.service" ;;
    Darwin)
      echo '  launchctl bootout "gui/$(id -u)/com.kingscode.daemon"'
      echo '  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.kingscode.daemon.plist"'
      ;;
  esac
else
  echo "  kingscode service install"
fi
echo "  kingscode pair"
}

main "$@"

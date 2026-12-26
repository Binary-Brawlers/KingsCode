#!/bin/sh
# Installs or replaces the KingsCode desktop app on macOS from a GitHub release.
#
#   curl -fsSL https://kingscode.dev/install-desktop.sh | sh
#
# Windows: irm https://kingscode.dev/install-desktop.ps1 | iex
# Servers (no desktop app): curl -fsSL https://kingscode.dev/install.sh | sh
#
# Environment overrides:
#   KINGSCODE_VERSION        Version to install (e.g. 0.4.0); default: the latest stable release.
#   KINGSCODE_DOWNLOAD_BASE  Base URL of the app archive and SHA256SUMS.txt; default: the updates
#                            CDN, then the GitHub release. file:///abs/dir is supported for tests
#                            (KINGSCODE_VERSION is then required).
#   KINGSCODE_APP_DIR        Where KingsCode.app goes; default: /Applications, or ~/Applications
#                            when this user can't write to /Applications.
#
# Never uses sudo. The current app is replaced only after the download has been verified.
set -eu

# Everything runs inside main(), called on the last line, so a download cut off midway
# through `curl ... | sh` never executes a partial script.
main() {

REPO="Binary-Brawlers/KingsCode"
API_LATEST="https://api.github.com/repos/${REPO}/releases/latest"
CDN="https://updates.kingscode.dev/releases"

error() {
  echo "error: $*" >&2
  exit 1
}

fetch() {
  case "$1" in
    file://*) cp "${1#file://}" "$2" ;;
    *) curl -fsSL "$1" -o "$2" ;;
  esac
}

# --- check this Mac -----------------------------------------------------------

[ "$(uname -s)" = "Darwin" ] ||
  error "this installs the macOS app. For Windows and Linux, see https://kingscode.dev/#download"

machine=$(uname -m)
# Under Rosetta, install the native Apple Silicon build.
if [ "$machine" = "x86_64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = "1" ]; then
  machine=arm64
fi
case "$machine" in
  arm64) label=macos-arm64 ;;
  x86_64) label=macos-x64 ;;
  *) error "unsupported Mac: ${machine}." ;;
esac

macos=$(sw_vers -productVersion)
if ! printf '%s\n' "$macos" | awk -F. '{ exit !($1 > 13 || ($1 == 13 && $2 >= 3)) }'; then
  error "KingsCode needs macOS 13.3 or later; this Mac has ${macos}."
fi

if [ -n "${KINGSCODE_APP_DIR:-}" ]; then
  app_dir=$KINGSCODE_APP_DIR
elif [ -w /Applications ]; then
  app_dir=/Applications
else
  app_dir=$HOME/Applications
fi
case "$app_dir" in
  /*) ;;
  *) app_dir=$(pwd)/$app_dir ;;
esac
app="${app_dir}/KingsCode.app"

# Checked before the download and again before the swap.
require_closed() {
  if pgrep -f "${app}/Contents/MacOS/" >/dev/null 2>&1; then
    error "KingsCode is open. Quit it, then run this again."
  fi
}
require_closed

# --- resolve the version ------------------------------------------------------

tmp=$(mktemp -d)
staging=""
cleanup() {
  rm -rf "$tmp"
  [ -n "$staging" ] || return 0
  # Stopped or failed mid-swap: put the previous app back, and never delete the only copy.
  if [ -e "${staging}/previous.app" ] && [ ! -e "$app" ] && ! mv "${staging}/previous.app" "$app"; then
    echo "Your previous app is in ${staging}/previous.app" >&2
    return 0
  fi
  rm -rf "$staging"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

version=${KINGSCODE_VERSION:-}
base=${KINGSCODE_DOWNLOAD_BASE:-}
if [ -z "$version" ]; then
  case "$base" in
    file://*) error "KINGSCODE_VERSION is required with a file:// KINGSCODE_DOWNLOAD_BASE." ;;
  esac
  fetch "$API_LATEST" "$tmp/latest.json" || error "could not reach ${API_LATEST}."
  version=$(sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' "$tmp/latest.json" | head -n 1)
  [ -n "$version" ] || error "could not read the latest version from ${API_LATEST}."
fi
version=${version#v}
base=${base%/}
release=${base:-https://github.com/${REPO}/releases/download/v${version}}

# --- download and verify ------------------------------------------------------

asset="KingsCode-${version}-${label}.app.tar.gz"
fetch "${release}/SHA256SUMS.txt" "$tmp/SHA256SUMS.txt" ||
  error "could not download the checksums for KingsCode ${version}."
expected=$(awk -v name="$asset" '$2 == name { print $1; exit }' "$tmp/SHA256SUMS.txt")
[ -n "$expected" ] || error "SHA256SUMS.txt has no checksum for ${asset}."

echo "Downloading KingsCode ${version} (${label})..."
# The CDN is faster in many regions but only keeps current builds; GitHub has every release.
if [ -n "$base" ] || ! fetch "${CDN}/v${version}/${asset}" "$tmp/$asset" 2>/dev/null; then
  fetch "${release}/${asset}" "$tmp/$asset" || error "could not download ${asset}."
fi
actual=$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')
[ "$actual" = "$expected" ] || error "checksum mismatch for ${asset}: expected ${expected}, got ${actual}."

# --- install ------------------------------------------------------------------

mkdir -p "$app_dir"
# Staged beside the app, so putting it in place is a rename.
staging=$(mktemp -d "${app_dir}/.kingscode-install.XXXXXX") || error "cannot write to ${app_dir}."
tar -xzf "$tmp/$asset" -C "$staging"
[ -d "${staging}/KingsCode.app/Contents/MacOS" ] || error "the archive is missing KingsCode.app."

require_closed
if [ -e "$app" ]; then
  mv "$app" "${staging}/previous.app" || error "could not replace ${app}."
fi
mv "${staging}/KingsCode.app" "$app" || error "could not install ${app}."

echo "Installed KingsCode ${version} in ${app}"
echo "Open it from Applications, or run:"
echo "  open \"${app}\""
}

main "$@"

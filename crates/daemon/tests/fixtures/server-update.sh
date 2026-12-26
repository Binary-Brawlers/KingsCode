#!/bin/sh
# Installs a real daemon in an isolated HOME, run by a fake systemd, with releases to update to:
#   1.0.0 installed, active and pinned by the service definition
#   1.0.1 does not match its checksum
#   1.0.2 never starts. Migrates the database first when $HOME/migrated.db exists.
#   1.1.0 works
# Usage: server-update.sh <debug kingscode binary> <empty home>
# A debug binary reports the version in its release's VERSION file.
#
# Nothing here may reach the real service manager: the fakes come first in PATH everywhere, and
# the runtime directory and bus address lead nowhere.
set -eu
binary=$1
HOME=$(cd "$2" && pwd -P)
root="$HOME/.local/lib/kingscode"
unit="$HOME/.config/systemd/user/kingscode.service"
case "$(uname -m)" in
    x86_64) label=linux-x64 ;;
    *) label=linux-arm64 ;;
esac
mkdir -p "$HOME/bin" "$HOME/manager" "$HOME/run" "$HOME/data" "$HOME/releases" \
    "${unit%/*}" "$HOME/.local/bin"

# --- the fake service manager --------------------------------------------------

cat >"$HOME/manager/env" <<ENV
exec env -i HOME="$HOME" PATH="$HOME/bin:/usr/bin:/bin" XDG_RUNTIME_DIR="$HOME/run" \\
    DBUS_SESSION_BUS_ADDRESS="unix:path=$HOME/run/none" \\
    KINGSCODE_DOWNLOAD_BASE="file://$HOME/releases" setsid "\$@"
ENV
# Restarts the daemon when it exits, like Restart=on-failure.
cat >"$HOME/manager/supervise" <<'RUN'
#!/bin/sh
echo $$ >"$HOME/manager/session"
restarts=0
while :; do
    echo "$restarts" >"$HOME/manager/restarts"
    $(sed -n 's/^ExecStart=//p' "$HOME/.config/systemd/user/kingscode.service") \
        >>"$HOME/manager/daemon.log" 2>&1 &
    echo $! >"$HOME/manager/pid"
    wait $! || :
    echo 0 >"$HOME/manager/pid"
    restarts=$((restarts + 1))
    sleep 0.3
done
RUN
cat >"$HOME/bin/systemctl" <<'SYSTEMCTL'
#!/bin/sh
[ "$1" = --user ] || exit 1
state="$HOME/manager"
case "$2" in
    show)
        case "$*" in
            *MainPID*) cat "$state/pid" ;;
            *NRestarts*) cat "$state/restarts" ;;
            *) printf 'LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n' ;;
        esac
        ;;
    start)
        echo 0 >"$state/restarts"
        sh "$state/env" /bin/sh "$state/supervise" </dev/null >/dev/null 2>&1 &
        ;;
    stop)
        # Like a cgroup, take everything the service started, not only the daemon.
        session=$(cat "$state/session")
        kill -KILL "$session"
        pkill -TERM -s "$session"
        tries=100
        while pgrep -s "$session" >/dev/null; do
            tries=$((tries - 1))
            [ "$tries" -gt 0 ] || pkill -KILL -s "$session"
            sleep 0.1
        done
        echo 0 >"$state/pid"
        ;;
    daemon-reload | reset-failed) ;;
    *) exit 1 ;;
esac
SYSTEMCTL
# A transient unit is outside the service that asked for it, and gets the manager's environment.
cat >"$HOME/bin/systemd-run" <<'RUN'
#!/bin/sh
while [ "${1#--}" != "$1" ]; do shift; done
sh "$HOME/manager/env" "$@" </dev/null >/dev/null 2>&1 &
RUN
printf '#!/bin/sh\necho Linger=yes\n' >"$HOME/bin/loginctl"
chmod +x "$HOME/bin/"*
echo 0 >"$HOME/manager/pid"

# --- the releases ---------------------------------------------------------------

stage() {
    release="$HOME/stage/$1"
    mkdir -p "$release/bin" "$release/share/kingscode/web"
    echo "$1" >"$release/VERSION"
    echo '<!doctype html>' >"$release/share/kingscode/web/index.html"
}
pack() {
    archive="kingscode-daemon-$1-$label.tar.gz"
    tar -C "$HOME/stage" -cf - "$1" | gzip -1 >"$HOME/releases/$archive"
    (cd "$HOME/releases" && sha256sum "$archive" >>SHA256SUMS.txt)
}
stage 1.1.0
strip -o "$HOME/stage/1.1.0/bin/kingscode" "$binary"
pack 1.1.0

for version in 1.0.1 1.0.2; do
    stage "$version"
    cat >"$HOME/stage/$version/bin/kingscode" <<BROKEN
#!/bin/sh
case "\$1" in
    --version) echo "kingscode $version" ;;
    serve)
        [ ! -f "$HOME/migrated.db" ] || cp "$HOME/migrated.db" "$HOME/data/kingscode.db"
        echo "$version cannot start" >&2
        exit 1
        ;;
    *) exec "$root/versions/1.0.0/bin/kingscode" "\$@" ;;
esac
BROKEN
    pack "$version"
done
echo tampered >>"$HOME/releases/kingscode-daemon-1.0.1-$label.tar.gz"

stage 1.0.0
mkdir -p "$root/versions"
mv "$HOME/stage/1.0.0" "$root/versions/1.0.0"
cp "$HOME/stage/1.1.0/bin/kingscode" "$root/versions/1.0.0/bin/kingscode"
ln -s "$root/versions/1.0.0" "$root/current"
ln -s "$root/current/bin/kingscode" "$HOME/.local/bin/kingscode"
cat >"$unit" <<UNIT
[Service]
Type=simple
ExecStart=$root/versions/1.0.0/bin/kingscode serve --data-dir $HOME/data --port 0 --no-web
Restart=on-failure
UNIT

HOME="$HOME" PATH="$HOME/bin:$PATH" systemctl --user start kingscode.service

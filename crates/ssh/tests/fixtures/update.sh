# Runs between the bootstrap function definitions and dispatch in an isolated HOME.
# Stub both the service manager and process identity. Never touch real services.
uname() { case "$MODE" in macos-*) echo Darwin ;; *) echo Linux ;; esac; }
# GNU and BSD spell "replace this link" differently, and MODE may not match this machine.
mv() {
    case "$1" in
        -fT | -fh)
            shift
            if [ "$(command uname -s)" = Darwin ]; then
                command mv -fh "$@"
            else
                command mv -fT "$@"
            fi
            ;;
        *) command mv "$@" ;;
    esac
}
started() {
    active=$(readlink "$root/current")
    echo "${active##*/}" >> "$HOME/restarts"
    echo 456 > "$HOME/pid"
}
launchctl() {
    case "$1 $2" in
        "print gui/$(id -u)/com.kingscode.daemon")
            [ "$(cat "$HOME/pid")" != 0 ] || return 113
            printf '\tstate = running\n\truns = 1\n\tpid = %s\n' "$(cat "$HOME/pid")"
            ;;
        "bootout gui/$(id -u)/com.kingscode.daemon")
            # It can fail to wait for the job and still have stopped it.
            echo 0 > "$HOME/pid"
            return 36
            ;;
        "bootstrap gui/$(id -u)") [ "$3" = "$UNIT" ] && started ;;
        *) exit 1 ;;
    esac
}
matches_executable() { [ "$1" = 123 ]; }
systemctl() {
    [ "$1" = --user ] || exit 1
    case "$2" in
        show)
            case "$*" in
                *NRestarts*) echo 0 ;;
                *) cat "$HOME/pid" ;;
            esac
            ;;
        stop) echo 0 > "$HOME/pid" ;;
        start) started ;;
        daemon-reload | reset-failed) : ;;
        *) exit 1 ;;
    esac
}
# Expire health polls immediately on a mismatch.
date() {
    if [ -e "$HOME/polled" ]; then echo 1000; else touch "$HOME/polled"; echo 0; fi
}

export KINGSCODE_VERSION=0.4.0 KINGSCODE_SSH_PREVIOUS=0.3.7
export KINGSCODE_SSH_PID=123 KINGSCODE_SSH_DATA_DIR="$HOME/data"
export KINGSCODE_SSH_SERVICE_STATUS='fixture'
export KINGSCODE_SSH_ENVIRONMENT_JSON='"expected"'
export KINGSCODE_INSTALL_DIR="$HOME/custom install"
export KINGSCODE_SSH_SERVICE_BIN="$KINGSCODE_INSTALL_DIR/versions/0.3.7/bin/kingscode"
case "$MODE" in
    macos-*) UNIT="$HOME/Library/LaunchAgents/com.kingscode.daemon.plist" ;;
    *) UNIT="$HOME/.config/systemd/user/kingscode.service" ;;
esac
export UNIT
mkdir -p "$HOME/.local/bin" "${UNIT%/*}"
echo 123 > "$HOME/pid"
echo 'pinned --label custom' > "$UNIT"
for version in 0.3.7 0.4.0; do
    release="$KINGSCODE_INSTALL_DIR/versions/$version"
    mkdir -p "$release/bin"
    cat > "$release/bin/kingscode" <<'CLI'
#!/bin/sh
set -eu
active=$(readlink "$KINGSCODE_INSTALL_DIR/current")
version=${active##*/}
case "$1" in
    --version)
        case "$0" in
            */versions/0.4.0/*) echo 'kingscode 0.4.0' ;;
            *) echo "kingscode $version" ;;
        esac
        ;;
    service)
        case "$2" in
            status) echo 'fixture' ;;
            install) touch "$UNIT"; exit 1 ;;
            repair) echo 'stable --label custom' > "$UNIT" ;;
            *) exit 1 ;;
        esac
        ;;
    update-database)
        case "$2" in
            check) [ "$MODE" != no-space ] ;;
            # Copying underneath a running daemon could miss its last writes.
            backup) [ "$(cat "$HOME/pid")" = 0 ] || [ "$MODE" = detached-failure ] ;;
            state)
                case "$MODE" in
                    migrated | in-use) echo "$MODE" ;;
                    restore-failure) echo migrated ;;
                    *) echo unchanged ;;
                esac
                ;;
            restore) [ "$MODE" != restore-failure ] && touch "$HOME/restored" ;;
        esac
        ;;
    info)
        healthy=true
        if [ "$version" = 0.4.0 ]; then
            case "$MODE" in
                *unhealthy | detached-failure | migrated | in-use | restore-failure) healthy=false ;;
                wrong-version) version=0.3.7 ;;
            esac
        fi
        cat <<JSON
{
  "healthy": $healthy,
  "pid": $(cat "$HOME/pid"),
  "running": true,
  "environmentId": "expected",
  "port": 1234,
  "version": "$version"
}
JSON
        ;;
    *) exit 1 ;;
esac
CLI
    chmod +x "$release/bin/kingscode"
done
ln -s "$KINGSCODE_INSTALL_DIR/versions/0.3.7" "$KINGSCODE_INSTALL_DIR/current"
ln -s "$KINGSCODE_INSTALL_DIR/current/bin/kingscode" "$HOME/.local/bin/kingscode"
case "$MODE" in
    wrong-owner) matches_executable() { return 1; } ;;
    custom-bin) export KINGSCODE_SSH_BIN="$HOME/other" ;;
    dropped-*)
        # The SSH client went away: every later write raises SIGPIPE.
        mkfifo "$HOME/closed"
        # Hold a reader open while stdout attaches, then drop it. A background reader can
        # exit first, and its SIGCHLD interrupts the open on macOS.
        exec 3<> "$HOME/closed"
        exec > "$HOME/closed" 2>&1
        exec 3<&-
        ;;
    detached-failure)
        rm "$UNIT"
        KINGSCODE_SSH_SERVICE_BIN=
        detached_alive() { return 0; }
        verified_detached() { [ "$1" = "$(cat "$HOME/pid")" ]; }
        stop_detached() { return 0; }
        start_detached() {
            active=$(readlink "$root/current")
            echo "${active##*/}" >> "$HOME/restarts"
            : &
            echo "$!" > "$HOME/pid"
        }
        ;;
    partial-install | changed-service)
        rm "$UNIT"
        mkdir "$KINGSCODE_SSH_DATA_DIR"
        echo '{"pid":123}' > "$KINGSCODE_SSH_DATA_DIR/runtime.json"
        export KINGSCODE_SSH_MANAGED=yes
        if [ "$MODE" = changed-service ]; then KINGSCODE_SSH_SERVICE_STATUS=changed; fi
        verified_detached() { return 0; }
        stop_detached() { touch "$HOME/stopped"; }
        start_detached() { touch "$HOME/restarted"; }
        ;;
esac

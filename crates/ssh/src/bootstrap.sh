# Included after the installer function and per-command environment exports.
set -eu

find_binary() {
    bin=${KINGSCODE_SSH_BIN:-${KINGSCODE_BIN_DIR:-$HOME/.local/bin}/kingscode}
    if [ -x "$bin" ]; then
        return
    fi
    [ -z "${KINGSCODE_SSH_BIN:-}" ] || return 1
    bin=$(command -v kingscode)
}

start_detached() {
    umask 077
    mkdir -p "$data_dir"
    log="$data_dir/ssh-daemon.log"
    if command -v setsid >/dev/null 2>&1; then
        set -- setsid "$bin"
    else
        set -- "$bin"
    fi
    # No --print-bootstrap-json: its pairing code would go unused, and the desktop asks for
    # its own with `pair` once the daemon is up.
    nohup "$@" serve --host 127.0.0.1 --port 0 --no-web \
        </dev/null >/dev/null 2>>"$log" &
}

case "$1" in
    inspect)
        printf '%s\n' 'KINGSCODE_SSH_RESULT'
        if find_binary; then
            version=$("$bin" --version) || version=
            printf 'installed %s\n' "$version"
            "$bin" info --json
        else
            printf 'missing\n{"running":false,"port":null}\n'
        fi
        ;;
    platform)
        system=$(uname -s)
        machine=$(uname -m)
        if [ "$system/$machine" = Darwin/x86_64 ] &&
            [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
            machine=arm64
        fi
        case "$system/$machine" in
            Linux/x86_64 | Linux/amd64) label=linux-x64 ;;
            Linux/aarch64 | Linux/arm64) label=linux-arm64 ;;
            Darwin/arm64) label=macos-arm64 ;;
            Darwin/x86_64) label=macos-x64 ;;
            *)
                printf 'KingsCode does not ship a server package for %s/%s.\n' "$system" "$machine" >&2
                exit 1
                ;;
        esac
        printf '%s\n%s\n' 'KINGSCODE_SSH_RESULT' "$label"
        ;;
    install)
        install_kingscode >&2
        ;;
    service-status)
        find_binary
        printf '%s\n' 'KINGSCODE_SSH_RESULT'
        # Older CLIs reject --json with a usage error.
        "$bin" service status --json || :
        ;;
    service-start)
        find_binary
        printf '%s\n' 'KINGSCODE_SSH_RESULT'
        # A negative result is also JSON. Preserve it for the Rust caller.
        if result=$("$bin" service start --json); then
            printf 'success\n%s\n' "$result"
        else
            printf 'failure\n%s\n' "$result"
        fi
        ;;
    legacy-service-start)
        printf '%s\n' 'KINGSCODE_SSH_RESULT'
        if [ -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/kingscode.service" ]; then
            export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
            systemctl --user start kingscode.service >&2
        elif [ -f "$HOME/Library/LaunchAgents/com.kingscode.daemon.plist" ]; then
            launchctl kickstart "gui/$(id -u)/com.kingscode.daemon" >&2
        else
            printf 'absent\n'
            exit 0
        fi
        printf 'started\n'
        ;;
    start)
        find_binary
        data_dir=${KINGSCODE_DATA_DIR:-$HOME/.kingscode}
        start_detached
        ;;
    service-install)
        find_binary
        printf '%s\n' 'KINGSCODE_SSH_RESULT'
        data_dir=${KINGSCODE_SSH_DATA_DIR:?}
        runtime="$data_dir/runtime.json"
        pid=$KINGSCODE_SSH_PID
        if [ -e "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/kingscode.service" ] ||
            [ -e "$HOME/Library/LaunchAgents/com.kingscode.daemon.plist" ]; then
            printf 'already-installed\nA KingsCode service definition already exists.\n'
            exit 0
        fi
        if [ "$(uname -s)" = Linux ]; then
            export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
        fi
        if [ -n "$pid" ]; then
            # info --json checked this daemon via runtime.json. Recheck immediately
            # before signalling it, without transmitting the file's bearer token.
            if ! grep -Eq "\"pid\"[[:space:]]*:[[:space:]]*$pid[[:space:]]*[,}]" "$runtime"; then
                printf 'daemon-conflict\nThe running daemon changed. Reconnect before installing.\n'
                exit 0
            fi
            expected="$bin serve --host 127.0.0.1 --port 0 --no-web"
            actual=$(ps -ww -p "$pid" -o args= 2>/dev/null || :)
            # Accept an interpreter prefix only for the same managed PID. On
            # reconnect require the exact CLI invocation and executable identity.
            if [ "$KINGSCODE_SSH_MANAGED" = yes ]; then
                case "$actual" in
                    "$expected" | *" $expected") verified=yes ;;
                    *) verified=no ;;
                esac
            elif [ "$actual" = "$expected" ] &&
                { [ ! -d /proc ] || [ "/proc/$pid/exe" -ef "$bin" ]; }; then
                verified=yes
            else
                verified=no
            fi
            if [ "$verified" != yes ]; then
                printf 'daemon-conflict\nRefusing to stop a daemon that was not launched by SSH bootstrap.\n'
                exit 0
            fi
            if ! kill -TERM "$pid"; then
                printf 'stop-failed\nCould not stop the detached KingsCode daemon.\n'
                exit 0
            fi
            remaining=50
            while kill -0 "$pid" 2>/dev/null; do
                # A zombie has already released the data directory lock.
                case $(ps -p "$pid" -o stat= 2>/dev/null || :) in Z*) break ;; esac
                if [ "$remaining" -eq 0 ]; then
                    printf 'stop-failed\nTimed out waiting for the detached KingsCode daemon to exit.\n'
                    exit 0
                fi
                sleep 0.2
                remaining=$((remaining - 1))
            done
        elif [ -e "$runtime" ]; then
            printf 'daemon-conflict\nCannot verify the daemon using this data directory.\n'
            exit 0
        fi
        if message=$("$bin" service install --data-dir "$data_dir" 2>&1); then
            printf 'installed\n%s\n' "$message"
        else
            if [ -n "$pid" ]; then
                start_detached
            fi
            printf 'install-failed\n%s\n' "$message"
        fi
        ;;
    pair)
        find_binary
        printf '%s\n' 'KINGSCODE_SSH_RESULT'
        exec "$bin" pair --json --no-qr --scopes owner --ttl 5m \
            --label "$KINGSCODE_SSH_PAIR_LABEL" --url "http://127.0.0.1:$KINGSCODE_SSH_REMOTE_PORT"
        ;;
    *)
        exit 1
        ;;
esac

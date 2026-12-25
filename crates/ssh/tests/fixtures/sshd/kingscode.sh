#!/bin/sh
# Release CLI stub. The integration test owns the HTTP listener at the advertised port.
set -eu

state=${KINGSCODE_DATA_DIR:?}
starts=$state/starts
port=${KINGSCODE_TEST_PORT:?}
version=${KINGSCODE_TEST_VERSION:?}
environment_id=${KINGSCODE_TEST_ENVIRONMENT_ID:?}

[ ! -f "$state/port" ] || port=$(cat "$state/port")
service=absent
[ ! -f "$state/service" ] || service=$(cat "$state/service")

read_running_pid() {
    if [ -f "$starts" ] && [ ! -s "$starts" ]; then
        pid=$$
        return 0
    fi
    [ -s "$starts" ] && pid=$(tail -n 1 "$starts") && kill -0 "$pid" 2>/dev/null
}

printf '%s\n' "$1" >> "$state/commands"
case "$1" in
    --version)
        printf 'kingscode %s\n' "$version"
        ;;
    info)
        case " $* " in *' --json '*) ;; *) exit 2 ;; esac
        if read_running_pid; then
            printf '{"running":true,"pid":%s,"port":%s,"version":"%s","environmentId":"%s","dataDir":"%s"}\n' \
                "$pid" "$port" "$version" "$environment_id" "$state"
        else
            printf '{"running":false,"pid":null,"port":null,"version":"%s"}\n' "$version"
        fi
        ;;
    service)
        case "$2" in
            status)
                [ "$3" = --json ] || exit 2
                [ "$service" != legacy ] || exit 2
                installed=true enabled=true matches=true
                case "$service" in
                    absent) installed=false matches=null enabled=null ;;
                    disabled) enabled=false ;;
                    mismatch) matches=false ;;
                esac
                printf '{"schema":1,"manager":"systemd","supported":true,"installed":%s,"enabled":%s,"dataDirMatches":%s,"state":"inactive","linger":true}\n' \
                    "$installed" "$enabled" "$matches"
                ;;
            install)
                [ "$3" = --data-dir ] && [ "$4" = "$state" ] || exit 2
                [ ! -f "$state/runtime.json" ] || exit 3
                if [ -f "$state/fail-install" ]; then
                    echo 'fixture install error' >&2
                    exit 1
                fi
                echo enabled > "$state/service"
                : > "$starts"
                echo 'fixture installed'
                ;;
            start)
                [ "$3" = --json ] || exit 2
                if [ "$service" != enabled ]; then
                    printf '{"ok":false,"code":"%s","message":"fixture start failed"}\n' "$service"
                    exit 1
                fi
                : > "$starts"
                printf '%s\n' '{"ok":true,"code":"started","message":"started"}'
                ;;
            *) exit 2 ;;
        esac
        ;;
    serve)
        case " $* " in *' --no-web '*) ;; *) exit 2 ;; esac
        trap 'rm -f "$state/runtime.json" "$starts"; exit 0' TERM
        printf '{"pid":%s}\n' "$$" > "$state/runtime.json"
        # The test runner reads this marker even when sshd runs the stub as another user.
        (umask 022; printf '%s\n' "$$" >> "$starts")
        printf '{"ready":true,"port":%s,"httpUrl":"http://127.0.0.1:%s","version":"%s","environmentId":"%s","pairingCode":"fixture-bootstrap-code","pairingExpiresAt":"2099-01-01T00:00:00Z"}\n' \
            "$port" "$port" "$version" "$environment_id"
        # Stay alive across SSH control connections and exit when the test removes its tempdir.
        while [ -d "$state" ]; do sleep 1; done
        ;;
    pair)
        case " $* " in *' --json '*) ;; *) exit 2 ;; esac
        read_running_pid || exit 1
        printf '%s\n' '{"code":"fixture-pair-code","expiresAt":"2099-01-01T00:00:00Z"}'
        ;;
    *)
        printf 'Unexpected kingscode invocation: %s\n' "$*" >&2
        exit 2
        ;;
esac

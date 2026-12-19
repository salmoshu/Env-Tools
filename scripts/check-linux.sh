#!/usr/bin/env bash
# Run in Git Bash or Linux. Only functions are extracted. No installer, host
# service, package manager or real sudo command is run by these tests.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
count=0
while IFS= read -r -d '' file; do
    bash -n "$file"
    count=$((count+1))
done < <(git ls-files -z -- '*.sh' '*/codex-profile/codex')
((count > 0))
printf 'Parsed %d shell scripts and wrappers.\n' "$count"

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
(
    source <(sed -n '/^# --- sshd configuration/,/^# --- run sshd/p' linux/openssh/setup_openssh.sh)
    IS_SYSTEMD=false
    SVC=ssh
    SSHD_BIN=fake-sshd
    PORT=22
    config="$work/conf"
    log() { printf '%s\n' "$1" >>"$work/test.log"; }
    die() { log "$1"; exit 1; }
    sleep() { :; }
    port_listeners() {
        case "$scenario:$(cat "$work/status")" in
            conflict:*) echo '80/docker' ;;
            wrong:new) echo '304/postgres' ;;
            *:new) echo 'LISTEN 0 128 *:22 *:* users:(("sshd",pid=102,fd=3))' ;;
        esac
    }
    sudo() {
        case "$1" in
            fake-sshd)
                [[ $scenario != invalid ]] || return 2
                if [[ $2 == -T ]]; then
                    awk '/^Port / {print "port", $2}' "$4"
                    if [[ $scenario == duplicate ]]; then echo 'port 2222'; fi
                fi
                ;;
            service)
                case "$3" in
                    status) [[ $(cat "$work/status") != stopped ]] ;;
                    start|reload)
                        echo "$3" >>"$work/actions"
                        if grep -q '^Port 22$' "$config"; then
                            echo new >"$work/status"
                            if [[ $scenario == fail ]]; then return 3; fi
                        else echo old >"$work/status"
                        fi
                        ;;
                    stop) echo stop >>"$work/actions"; echo stopped >"$work/status" ;;
                    *) exit 40 ;;
                esac
                ;;
            mktemp|cp|cmp|mv|rm|awk|tee) command "$@" ;;
            *) echo "unexpected sudo: $*" >&2; exit 41 ;;
        esac
    }
    printf '#Port 22\n  pORt = 2222\nPort 2223 # remove\nMatch Group test\n    X11Forwarding no\n' >"$work/before"
    for scenario in conflict invalid duplicate fail wrong success; do
        for old in old stopped; do
            cp "$work/before" "$config"
            echo "$old" >"$work/status"
            : >"$work/actions"
            set +e
            configure_sshd "$config"
            code=$?
            set -e
            if [[ "$scenario" == success ]]; then
                [[ $code == 0 && $(cat "$work/status") == new ]]
                printf 'Port 22\n#Port 22\nMatch Group test\n    X11Forwarding no\n' | cmp - "$config"
            else
                [[ $code != 0 && $(cat "$work/status") == "$old" ]]
                cmp "$work/before" "$config"
                if [[ $scenario == fail || $scenario == wrong ]]; then
                    [[ $(wc -l <"$work/actions") -eq 2 ]]
                else
                    [[ ! -s "$work/actions" ]]
                fi
            fi
        done
    done
    ! only_sshd $'112/sshd\n113/other'
    echo 'Verified sshd preflight, 2222 -> 22 and rollback for running/stopped services.'
)

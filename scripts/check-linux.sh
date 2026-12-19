#!/usr/bin/env bash
# Run in Git Bash or Linux. Only functions are extracted. No installer, host
# service, package manager or real sudo command is run by these tests.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
scripts=()
while IFS= read -r -d '' file; do
    bash -n "$file"
    scripts+=("$file")
done < <(git ls-files -z -- '*.sh' '*/codex-profile/codex')
((${#scripts[@]} > 0))
printf 'Parsed %d shell scripts and wrappers.\n' "${#scripts[@]}"
if command -v shellcheck >/dev/null; then
    shellcheck -x -S error "${scripts[@]}"
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
(
    # The sourced fragment is exercised with the functions below.
    # shellcheck source=/dev/null
    source <(sed -n '/^# --- sshd configuration/,/^# --- run sshd/p' linux/openssh/setup_openssh.sh)
    export IS_SYSTEMD=false SVC=ssh SSHD_BIN=fake-sshd PORT=22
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

(
    source linux/nodejs/runtime-check.sh
    # Generate an index larger than the OS pipe buffer, with a non-LTS first
    # entry and many older entries on the same line.
    awk 'BEGIN {
      printf "[{\"version\":\"v25.0.0\",\"lts\":false}, {\"version\": \"v24.0.1\", \"lts\": \"Krypton\"}"
      for(i=0;i<16000;i++) printf ",{\"version\":\"v20.10.1\",\"lts\":\"Iron\"}"
      print "]"
    }' >"$work/index.json"
    [[ $(latest_node_lts "$work/index.json") == v24.0.1 ]]
    (
        command() { return 1; }
        [[ $(latest_node_lts "$work/index.json") == v24.0.1 ]]
    )
    echo '[{"version":"v25.0.0","lts":false}]' >"$work/no-lts.json"
    if latest_node_lts "$work/no-lts.json"; then exit 1; fi
    node() { echo "$nodever"; }
    npm() { echo "$npmver"; return "$npmrc"; }
    nodever=v18.0.0 npmver=8.0.0 npmrc=0
    node_runtime_ready
    npmver=7.9.9; if node_runtime_ready; then exit 1; fi
    npmver=10.1.0 npmrc=127; if node_runtime_ready; then exit 1; fi
    nodever=v16.5.1 npmrc=0; if node_runtime_ready; then exit 1; fi
    echo 'Verified large Node release index, missing/broken npm and version floors.'
)
(
    # The sourced fragment is exercised with the functions below.
    # shellcheck source=/dev/null
    source <(sed -n '/^codex_wrapper_dir() {/,/^npm_targets=()/p' linux/ai-tools/setup_ai_tools.sh)
    export DIR="$PWD/linux/ai-tools"
    HOME="$work/profile with spaces"
    export HOME CODEX_HOME="$HOME/.codex"
    log() { :; }
    prefix="$HOME/.local"
    mkdir -p "$prefix/bin"
    CODEX_REAL_SHIM="$prefix/bin/codex"
    printf '#!/usr/bin/env bash\nprintf "real cli %%s\\n" "$1"\n' >"$prefix/real"
    chmod +x "$prefix/real"
    ln -s ../real "$CODEX_REAL_SHIM"
    cp "$prefix/real" "$work/original"
    install_codex_profile
    install_codex_profile
    cmp "$work/original" "$CODEX_REAL_SHIM"
    [[ $(command -v codex) != "$CODEX_REAL_SHIM" ]]
    [[ $(codex test) == "real cli test" ]]
    [[ $(grep -c '^# env-tools codex' "$HOME/.bashrc") == 1 ]]
    echo 'Verified npm prefix ~/.local, shim preservation, wrapper dispatch and idempotence.'
)

#!/usr/bin/env bash
# Shared by Node setup and the AI tools bootstrap. Check executable versions,
# not just PATH hits. Minimums match the launch tooling used by this project.
node_runtime_ready() {
    local node_version npm_version
    node_version=$(node --version 2>/dev/null) || return 1
    [[ $node_version =~ ^v([0-9]+)\.[0-9]+\.[0-9]+$ ]] && ((10#${BASH_REMATCH[1]} >= 18)) || return 1
    npm_version=$(npm --version 2>/dev/null) || return 1
    [[ $npm_version =~ ^([0-9]+)\.[0-9]+\.[0-9]+$ ]] && ((10#${BASH_REMATCH[1]} >= 8))
}

# Read the index from a file so no producer is killed by an early grep under
# pipefail. The final fallback handles nodejs.org's flat entries on minimal hosts.
latest_node_lts() {
    local file=$1 ver
    if command -v python3 >/dev/null 2>&1; then
        ver=$(python3 -c 'import json,sys
entries=json.load(open(sys.argv[1],encoding="utf-8"))
print(next((r["version"] for r in entries if isinstance(r.get("lts"),str) and r["lts"]), ""))' "$file") || return 1
    elif command -v jq >/dev/null 2>&1; then
        ver=$(jq -r '[.[] | select(.lts | type == "string" and length>0)][0].version' "$file") || return 1
    else
        ver=$(awk 'BEGIN{RS="}"}
            /"lts"[[:space:]]*:[[:space:]]*"[^"]+"/ &&
            match($0,/"version"[[:space:]]*:[[:space:]]*"v[0-9]+\.[0-9]+\.[0-9]+"/) {
                v=substr($0,RSTART,RLENGTH); sub(/^.*:"?[^v]*v/,"v",v); sub(/"$/,"",v); print v; exit
            }' "$file") || return 1
    fi
    [[ $ver =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
    printf '%s\n' "$ver"
}

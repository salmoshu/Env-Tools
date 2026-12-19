#!/usr/bin/env bash
# AI CLI 工具安装/更新 (Linux)
# 用法:
#   setup_ai_tools.sh                  # 安装/更新全部工具
#   setup_ai_tools.sh --codex          # 仅 codex
#   setup_ai_tools.sh --kimi --codex   # 指定多个
#   setup_ai_tools.sh --entire         # 仅 entire
#   setup_ai_tools.sh --all            # 全部工具
#   setup_ai_tools.sh --verbose        # 展开完整安装日志（默认折叠视图）
# 依赖 nodejs（npm），缺失时自动调用 ../nodejs/setup_nodejs.sh 安装。
# Codex 安装或已是最新且校验成功后，在 ~/.local/bin 安装受管多账号 wrapper
# （codex 与 codex-resolve.cjs）；每次调用重新读取 active 并注入 CODEX_HOME，
# 显式 CODEX_HOME 始终优先，不读取凭证文件。
# kimi 若为非 npm 方式安装（官方脚本二进制），更新时走官方安装脚本。
# entire 为 Go 二进制（与 npm 无关），始终走官方安装脚本
# （curl -fsSL https://entire.com/install.sh | bash），默认装到 ~/.local/bin，
# 同时安装 entire 与 git-remote-entire。
#
# 输出约定（与 windows/ai-tools/setup_ai_tools.ps1 行为对齐）：
#   交互终端下按安装对象（codex / kimi / entire）分条陈述，每个对象的
#   过程消息折叠为最新 3 行、原位刷新；--verbose 或非 TTY 时退化为全量流式输出。
#   全部结束后打印一份安装简报（每个对象：安装/更新/已是最新/失败 + 版本变化）。
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ENVTOOLS_VERSION="$(cat "$DIR/../../VERSION" 2>/dev/null || true)"
if [ -n "$ENVTOOLS_VERSION" ]; then
    printf 'Env-Tools v%s\n' "$ENVTOOLS_VERSION"
fi

LOG_DIR="$DIR/log"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/setup.log"

log() {
    local line
    line="$(date '+%Y-%m-%d %H:%M:%S')  $1"
    echo "$line" | tee -a "$LOG"
}

KIMI_NPM_PKG="@moonshot-ai/kimi-code"
KIMI_LATEST_URL="${KIMI_LATEST_URL:-https://code.kimi.com/kimi-code/latest}"
KIMI_INSTALL_URL="https://code.kimi.com/kimi-code/install.sh"
ENTIRE_INSTALL_URL="https://entire.com/install.sh"
# npm 默认源失败时回退的国内镜像
NPM_MIRROR="https://registry.npmmirror.com"
VERBOSE=false

pkg_of() {
    case "$1" in
        codex)     echo '@openai/codex' ;;
        kimi)      echo "$KIMI_NPM_PKG" ;;
    esac
}

version_of() {
    command -v "$1" >/dev/null 2>&1 && "$1" --version 2>/dev/null | head -1
}

codex_version_of() {
    [ -n "${CODEX_REAL_SHIM:-}" ] && [ -f "$CODEX_REAL_SHIM" ] || return 0
    "$CODEX_REAL_SHIM" --version 2>/dev/null | head -1
}

npm_tool_version_of() {
    if [ "$1" = codex ]; then
        codex_version_of
    else
        version_of "$1"
    fi
}

# 从 --version 输出中提取 x.y.z（各 CLI 输出格式不一，如 "codex-cli 0.25.0"）
extract_semver() {
    grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1
}

# npm registry 上该包的最新版本；默认源查询失败时回退国内镜像（通过
# NPM_SOURCE_NOTE 告知调用方，由调用方按协议输出，不直接污染线程日志）；
# 仍失败（离线等）输出空，调用方按"需要安装"兜底
NPM_SOURCE_NOTE=''
latest_npm_version() {
    NPM_SOURCE_NOTE=''
    local ver
    ver="$(npm view "$1" version --loglevel=error --cache "$NPM_CACHE" 2>/dev/null | tail -1)"
    if [ -z "$ver" ]; then
        ver="$(npm view "$1" version --loglevel=error --cache "$NPM_CACHE" --registry "$NPM_MIRROR" 2>/dev/null | tail -1)"
        [ -n "$ver" ] && NPM_SOURCE_NOTE="默认源查询失败，已改用国内镜像 ($NPM_MIRROR)"
    fi
    printf '%s' "$ver"
}

# 原生 Kimi 与界面提示统一使用官方 CDN；官方查询失败时才回退 npm registry。
latest_kimi_version() {
    local ver
    ver="$(curl -fsSL --max-time 15 "$KIMI_LATEST_URL" 2>/dev/null | extract_semver)"
    if [ -z "$ver" ]; then
        emit kimi "官方版本查询失败，改用 npm ($KIMI_NPM_PKG)" >&2
        ver="$(latest_npm_version "$KIMI_NPM_PKG")"
    fi
    printf '%s' "$ver"
}

# 本地版本与官方最新一致时跳过安装。返回 0=已是最新，1=需要安装
is_up_to_date() {
    local local_ver="$1" latest="$2"
    [ -n "$local_ver" ] && [ -n "$latest" ] && [ "$local_ver" = "$latest" ]
}

# --- 解析参数 -------------------------------------------------------------------
targets=()
for arg in "$@"; do
    case "$arg" in
        --all)       targets=(codex kimi entire) ;;
        --codex)     targets+=(codex) ;;
        --kimi)      targets+=(kimi) ;;
        --entire)    targets+=(entire) ;;
        --verbose|-v) VERBOSE=true ;;
        *)
            log "未知参数: $arg（可选: --all / --codex / --kimi / --entire / --verbose）"
            exit 2
            ;;
    esac
done
if ((${#targets[@]} == 0)); then
    targets=(codex kimi entire)
fi

log "=== ai-tools setup start (targets: ${targets[*]}) ==="

# 脚本的 npm 下载（view 元数据 + install 包）全部放进独立临时缓存，随脚本
# 结束删除，不污染用户的全局 npm 缓存（~/.npm/_cacache）
RESULT_DIR="$(mktemp -d)"
NPM_CACHE="$RESULT_DIR/npm-cache"

# --- 输出机制 -------------------------------------------------------------------
# 后台工作线程只向线程日志写两种协议行：
#   LOG|<对象>|<文本>                          —— 归属到具体安装对象的过程消息
#   （对象结果仍写 <对象>.result 文件：status<TAB>name<TAB>before<TAB>after）
# 主线程增量读取线程日志，按对象分条渲染：折叠模式下每个对象只保留最新 3 行
# 原位刷新；非折叠模式流式打印 [对象] 文本。两种模式都会把干净文本写入 $LOG。
collapsed=false
if [[ -t 1 ]] && [ "${TERM:-dumb}" != "dumb" ] && ! $VERBOSE; then collapsed=true; fi
trap '$collapsed && printf "\033[?25h"; rm -rf "$RESULT_DIR"' EXIT

spinner=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
tick=0
cols="${COLUMNS:-$(tput cols 2>/dev/null || echo 80)}"
width=$((cols > 30 ? cols - 16 : 60))

declare -A TOOL_LINES=() pump_off=() pump_buf=()
panel_drawn=0

append_tool_line() {
    local tool="$1" text="$2"
    [ -z "${text//[[:space:]]/}" ] && return
    if [ -z "${TOOL_LINES[$tool]:-}" ]; then
        TOOL_LINES[$tool]="$text"
    else
        TOOL_LINES[$tool]="$(printf '%s\n%s\n' "${TOOL_LINES[$tool]}" "$text" | tail -n 3)"
    fi
}

handle_line() {
    local line="$1" tool text
    case "$line" in
        LOG\|*)
            text="${line#LOG|}"; tool="${text%%|*}"; text="${text#*|}"
            append_tool_line "$tool" "$text"
            printf '%s  [%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$tool" "$text" >>"$LOG"
            $collapsed || printf '[%s] %s\n' "$tool" "$text"
            ;;
        *)
            [ -z "${line//[[:space:]]/}" ] && return
            printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$line" >>"$LOG"
            $collapsed || printf '%s\n' "$line"
            ;;
    esac
}

# 折叠面板：每个安装对象一行标题 + 最新 3 行过程消息，原位重绘
render_panel() {
    ((panel_drawn > 0)) && printf '\033[%dA' "$panel_drawn"
    panel_drawn=0
    local tool line mark
    for tool in "${targets[@]}"; do
        if [ -f "$RESULT_DIR/$tool.result" ]; then
            if grep -q '^OK' "$RESULT_DIR/$tool.result"; then mark='\033[32m✓\033[0m'; else mark='\033[31m✗\033[0m'; fi
        else
            mark="${spinner[$((tick % 10))]}"
        fi
        printf '\033[2K%b \033[1m[%s]\033[0m\n' "$mark" "$tool"
        panel_drawn=$((panel_drawn + 1))
        while IFS= read -r line; do
            [ -z "$line" ] && continue
            # 过程文本与上一行的 `[` 左对齐，不再按工具名长度缩进。
            printf '\033[2K\033[2m  %s\033[0m\n' "${line:0:$width}"
            panel_drawn=$((panel_drawn + 1))
        done <<< "${TOOL_LINES[$tool]:-}"
    done
}

# 增量读取所有线程日志（保留跨次读取的不完整行）
pump() {
    local i f size off chunk line last1
    for i in "${!thread_logs[@]}"; do
        f="${thread_logs[$i]}"
        [ -f "$f" ] || continue
        off=${pump_off[$i]:-0}
        size=$(stat -c %s "$f" 2>/dev/null || echo 0)
        ((size > off)) || continue
        last1="$(tail -c 1 -- "$f" 2>/dev/null)"
        chunk="$(tail -c +$((off + 1)) -- "$f")"
        pump_off[$i]=$size
        # 命令替换会吃掉结尾换行：文件以换行结尾则补回，否则末行不完整、留到下次
        chunk="${pump_buf[$i]:-}$chunk"
        [ -z "$last1" ] && [ -n "$chunk" ] && chunk+=$'\n'
        pump_buf[$i]=''
        while [[ "$chunk" == *$'\n'* ]]; do
            line="${chunk%%$'\n'*}"
            chunk="${chunk#*$'\n'}"
            handle_line "$line"
        done
        pump_buf[$i]="$chunk"
    done
}

pump_flush() {
    local i
    for i in "${!thread_logs[@]}"; do
        [ -n "${pump_buf[$i]:-}" ] && handle_line "${pump_buf[$i]}"
        pump_buf[$i]=''
    done
}

# 依赖安装（nodejs）的迷你折叠视图：标题 + 最新 3 行
fold_watch() {
    local tag="$1" f="$2" pid="$3" n=0 first=true line i
    printf '\033[?25l'
    while kill -0 "$pid" 2>/dev/null; do
        ((n > 0)) && printf '\033[%dA' "$n"
        n=0; first=true
        while IFS= read -r line; do
            if $first; then
                printf '\033[2K%s \033[1m[%s]\033[0m \033[2m%s\033[0m\n' "${spinner[$((tick % 10))]}" "$tag" "${line:0:$width}"
                first=false
            else
                printf '\033[2K\033[2m%*s%s\033[0m\n' $((${#tag} + 5)) '' "${line:0:$width}"
            fi
            n=$((n + 1))
        done < <(tail -n 3 "$f" 2>/dev/null | tr -d '\r' | sed 's/\x1b\[[0-9;]*m//g')
        if $first; then
            printf '\033[2K%s \033[1m[%s]\033[0m 等待输出…\n' "${spinner[$((tick % 10))]}" "$tag"
            n=1
        fi
        tick=$((tick + 1)); sleep 0.1
    done
    if ((n > 0)); then
        printf '\033[%dA' "$n"
        for ((i = 0; i < n; i++)); do printf '\033[2K\n'; done
        printf '\033[%dA' "$n"
    fi
    printf '\033[?25h'
}

# shellcheck source=linux/nodejs/runtime-check.sh
source "$DIR/../nodejs/runtime-check.sh" || exit 1
# --- 依赖：nodejs / npm -----------------------------------------------------------
if ! node_runtime_ready; then
    log '需要 Node.js >= 18 且 npm >= 8，先部署 nodejs ...'
    nj_start=$SECONDS
    if $collapsed; then
        bash "$DIR/../nodejs/setup_nodejs.sh" >"$RESULT_DIR/nodejs.log" 2>&1 &
        nj_pid=$!
        fold_watch nodejs "$RESULT_DIR/nodejs.log" "$nj_pid"
        wait "$nj_pid"; nj_rc=$?
        cat "$RESULT_DIR/nodejs.log" >>"$LOG"
        if [ "$nj_rc" -eq 0 ]; then
            printf '\033[32m✓\033[0m \033[1m[nodejs]\033[0m 部署完成（%ds）\n' $((SECONDS - nj_start))
        else
            printf '\033[31m✗\033[0m \033[1m[nodejs]\033[0m 部署失败（%ds）\n' $((SECONDS - nj_start))
            tail -n 30 "$RESULT_DIR/nodejs.log"
        fi
    else
        bash "$DIR/../nodejs/setup_nodejs.sh"
        nj_rc=$?
    fi
    if [ "$nj_rc" -ne 0 ]; then
        log 'ERROR: nodejs 部署失败'
        exit 1
    fi
    # 便携版部署时 runtime/bin 不在当前 PATH 中，手动补上
    [ -d "$DIR/../nodejs/runtime/bin" ] && export PATH="$DIR/../nodejs/runtime/bin:$PATH"
    hash -r 2>/dev/null || true
    if ! node_runtime_ready; then
        log 'ERROR: 部署后 Node.js 或 npm 仍不符合要求'
        exit 1
    fi
fi
log "npm 就绪: $(version_of node) (node)"

CODEX_REAL_SHIM=''
if [[ " ${targets[*]} " == *" codex "* ]]; then
    CODEX_NPM_PREFIX="$(npm prefix -g 2>/dev/null | tail -1)"
    if [ -z "$CODEX_NPM_PREFIX" ] || [[ "$CODEX_NPM_PREFIX" != /* ]]; then
        log "ERROR: 无法获取有效的 npm prefix（npm prefix -g 返回: '$CODEX_NPM_PREFIX'）"
        exit 1
    fi
    CODEX_REAL_SHIM="$CODEX_NPM_PREFIX/bin/codex"
    if [[ -f $CODEX_REAL_SHIM ]] && grep -q '^REAL_CODEX=' "$CODEX_REAL_SHIM"; then
        log "ERROR: npm 真实入口已被旧包装器占用，保留原文件，请先调整 npm prefix: $CODEX_REAL_SHIM"
        exit 1
    fi
fi

# --- 并行安装/更新 --------------------------------------------------------------
# npm 全局目录不能安全地由多个 npm 进程同时写入，因此 npm 工具合并为一个线程；
# 非 npm 安装的 kimi/entire 使用官方脚本，各作为独立线程并行执行。

write_result() {
    printf '%s\t%s\t%s\t%s\n' "$2" "$1" "${3:-?}" "${4:-?}" >"$RESULT_DIR/$1.result"
}

emit() { printf 'LOG|%s|%s\n' "$1" "$2"; }

npm_worker() {
    local names=("$@") pkgs=() install_names=() name before after latest local_ver after_ver n
    local verify_failed=false
    local -A before_map=() latest_map=()
    for name in "${names[@]}"; do
        before_map[$name]="$(npm_tool_version_of "$name")"
        local_ver="$(printf '%s' "${before_map[$name]}" | extract_semver)"
        emit "$name" "查询最新版本 ($(pkg_of "$name")) ..."
        latest="$(latest_npm_version "$(pkg_of "$name")")"
        latest_map[$name]="$latest"
        [ -n "$NPM_SOURCE_NOTE" ] && emit "$name" "$NPM_SOURCE_NOTE"
        if is_up_to_date "$local_ver" "$latest"; then
            emit "$name" "已是最新 ($local_ver)，跳过安装"
            write_result "$name" OK "${before_map[$name]:-未安装}" "${before_map[$name]:-未安装}"
        else
            if [ -n "$latest" ]; then
                emit "$name" "当前 ${local_ver:-未安装}，最新 $latest，准备安装/更新"
            else
                emit "$name" '无法查询最新版本（离线?），按需要安装处理'
            fi
            install_names+=("$name")
            pkgs+=("$(pkg_of "$name")@latest")
        fi
    done
    if ((${#pkgs[@]} == 0)); then
        return 0
    fi
    for name in "${install_names[@]}"; do
        emit "$name" "安装/更新中: npm install -g ${pkgs[*]}"
    done
    # 默认源失败时回退国内镜像重试一次
    if ! npm_install_broadcast "${pkgs[@]}"; then
        for name in "${install_names[@]}"; do
            emit "$name" "默认源安装失败，改用国内镜像重试: $NPM_MIRROR"
        done
        if ! npm_install_broadcast --registry "$NPM_MIRROR" "${pkgs[@]}"; then
            for name in "${install_names[@]}"; do
                emit "$name" 'ERROR: 安装/更新失败'
                write_result "$name" FAIL "${before_map[$name]:-未安装}"
            done
            return 1
        fi
    fi
    hash -r 2>/dev/null || true
    for name in "${install_names[@]}"; do
        after="$(npm_tool_version_of "$name")"
        after_ver="$(printf '%s' "$after" | extract_semver)"
        if [ -z "$after_ver" ]; then
            if [ "$name" = codex ]; then
                emit "$name" "ERROR: npm 返回成功，但真实 Codex shim 无法执行: ${CODEX_REAL_SHIM:-未定位}"
            else
                emit "$name" "ERROR: npm 返回成功，但升级后 PATH 中找不到 $name"
            fi
            write_result "$name" FAIL "${before_map[$name]:-未安装}" ''
            verify_failed=true
        elif [ -n "${latest_map[$name]}" ] && [ "$after_ver" != "${latest_map[$name]}" ]; then
            emit "$name" "ERROR: npm 返回成功，但版本校验失败 ($after_ver != ${latest_map[$name]})"
            write_result "$name" FAIL "${before_map[$name]:-未安装}" "$after"
            verify_failed=true
        else
            emit "$name" "完成: ${before_map[$name]:-未安装} -> $after"
            write_result "$name" OK "${before_map[$name]:-未安装}" "$after"
        fi
    done
    $verify_failed && return 1
}

# 合并安装（多个 npm 包一次 install，npm 全局目录不能并发写），
# npm 原始输出广播给每个待装对象
npm_install_broadcast() {
    local line n
    npm install -g --loglevel=error --progress=false --cache "$NPM_CACHE" "$@" 2>&1 |
        while IFS= read -r line; do
            [ -z "$line" ] && continue
            for n in "${install_names[@]}"; do emit "$n" "npm: $line"; done
        done
    return "${PIPESTATUS[0]}"
}

# kimi 官方脚本升级。install.sh 在非 TTY 下用 curl --silent 下载 ~64MB
# tarball，既无超时也无进度输出，网络被限速时对外表现为"卡住"。这里把
# install.sh 的 TMPDIR 指到已知目录，轮询下载文件大小输出心跳；持续
# KIMI_STALL_SECS 秒无进展判定停滞，杀掉整个进程组；失败时翻转代理设置
# （直连 ↔ 系统代理）自动重试一次。
KIMI_STALL_SECS=60

# 从累积缓冲取出完整行转发到线程日志（去 \r 与 ANSI 颜色）；不完整末行留在缓冲里
kimi_emit_lines() {
    local -n _buf=$1
    local line
    while [[ "$_buf" == *$'\n'* ]]; do
        line=${_buf%%$'\n'*}
        _buf=${_buf#*$'\n'}
        line="$(printf '%s' "$line" | tr -d '\r' | sed 's/\x1b\[[0-9;]*m//g')"
        [ -n "${line//[[:space:]]/}" ] && emit kimi "$line"
    done
}

kimi_worker() {
    local before after after_ver latest local_ver rc attempt
    local KIMI_TMP="$RESULT_DIR/kimi-tmp" OUTF
    before="$(version_of kimi)"
    # 原生二进制与界面提示同用官方 CDN；npm 仅作版本查询备用
    emit kimi '查询最新版本 (code.kimi.com) ...'
    latest="$(latest_kimi_version)"
    [ -n "$NPM_SOURCE_NOTE" ] && emit kimi "$NPM_SOURCE_NOTE"
    local_ver="$(printf '%s' "$before" | extract_semver)"
    if is_up_to_date "$local_ver" "$latest"; then
        emit kimi "已是最新 ($local_ver)，跳过安装"
        write_result kimi OK "${before:-未安装}" "${before:-未安装}"
        return 0
    fi
    if ! command -v curl >/dev/null 2>&1; then
        emit kimi 'ERROR: 更新 kimi 需要 curl'
        write_result kimi FAIL "${before:-未安装}"
        return 1
    fi

    # tarball 总大小（HEAD 请求，best-effort，用于心跳里的百分比）
    local arch="" total_bytes=""
    case "$(uname -m)" in
        x86_64|amd64)  arch=x64 ;;
        arm64|aarch64) arch=arm64 ;;
    esac
    if [ -n "$arch" ] && [ -n "$latest" ]; then
        # -L 跟随重定向，取最终响应的 content-length（中间跳转而的长度是错误页大小）
        total_bytes="$(curl -fsSIL --max-time 10 \
            "${KIMI_INSTALL_URL%/install.sh}/binaries/${latest}/kimi-code-linux-${arch}.tar.gz" \
            2>/dev/null | tr -d '\r' | awk 'tolower($1) == "content-length:" {v=$2} END {print v}')"
        [[ "$total_bytes" =~ ^[0-9]+$ ]] || total_bytes=""
    fi

    # 代理豁免状态决定重试方向：no_proxy 已豁免 kimi.com → 重试走代理；
    # 未豁免（已在走代理）→ 重试直连。完全没有代理环境变量时只能单次尝试。
    local have_proxy="" bypassed="" attempts=1
    [ -n "${http_proxy:-}${https_proxy:-}${HTTP_PROXY:-}${HTTPS_PROXY:-}" ] && have_proxy=1
    case ",${no_proxy:-},${NO_PROXY:-}," in *kimi.com*) bypassed=1 ;; esac
    [ -n "$have_proxy" ] && attempts=2

    local use_setsid=false
    command -v setsid >/dev/null 2>&1 && use_setsid=true

    rc=1
    for ((attempt = 1; attempt <= attempts; attempt++)); do
        rm -rf "$KIMI_TMP"; mkdir -p "$KIMI_TMP"
        OUTF="$KIMI_TMP/install.out"
        local -a run_env=()
        if ((attempt == 2)); then
            if [ -n "$bypassed" ]; then
                emit kimi '重试：本次取消 no_proxy 对 kimi.com 的豁免，改经系统代理下载'
                run_env=(env "no_proxy=" "NO_PROXY=")
            else
                emit kimi '重试：本次绕过系统代理，直连下载 (no_proxy 豁免 kimi.com)'
                run_env=(env "no_proxy=kimi.com,.kimi.com" "NO_PROXY=kimi.com,.kimi.com")
            fi
        fi
        emit kimi "安装/更新中: 官方安装脚本 ($KIMI_INSTALL_URL)，当前 ${before:-未安装}"
        if $use_setsid; then
            setsid "${run_env[@]}" bash -c '
                curl -fsSL --max-time 60 "$1" | TMPDIR="$2" bash
                st=("${PIPESTATUS[@]}")
                exit $(( st[0] != 0 || st[1] != 0 ))
            ' _ "$KIMI_INSTALL_URL" "$KIMI_TMP" >"$OUTF" 2>&1 &
        else
            "${run_env[@]}" bash -c '
                curl -fsSL --max-time 60 "$1" | TMPDIR="$2" bash
                st=("${PIPESTATUS[@]}")
                exit $(( st[0] != 0 || st[1] != 0 ))
            ' _ "$KIMI_INSTALL_URL" "$KIMI_TMP" >"$OUTF" 2>&1 &
        fi
        local job=$!
        # worker 被主脚本 INT/TERM  trap 杀掉时，连带杀掉安装进程组，
        # 避免 setsid 独立进程组泄漏成孤儿继续占网
        # shellcheck disable=SC2064
        trap "kill -- -$job 2>/dev/null; kill $job 2>/dev/null; exit 130" INT TERM

        local off=0 sz buf="" f last_size=-1 since_progress=$SECONDS last1
        local next_beat=0 beat_ts="" beat_sz=0 mib tmib pct dt speed_txt size_txt
        while kill -0 "$job" 2>/dev/null; do
            # 增量转发 install.sh 输出；任何字节增长都视为存活证据
            if [ -f "$OUTF" ]; then
                sz=$(stat -c %s "$OUTF" 2>/dev/null || echo 0)
                if ((sz > off)); then
                    since_progress=$SECONDS
                    # 命令替换会吃掉结尾换行：文件以换行结尾则补回，
                    # 否则末行不完整，留在 buf 里等下次拼齐
                    last1=$(tail -c 1 -- "$OUTF" 2>/dev/null)
                    buf+=$(tail -c +$((off + 1)) -- "$OUTF")
                    [ -z "$last1" ] && buf+=$'\n'
                    off=$sz
                    kimi_emit_lines buf
                fi
            fi
            # 下载心跳：tarball（或裸二进制回退）的大小与速度
            f=$(ls -t "$KIMI_TMP"/tmp.*/kimi-code* 2>/dev/null | head -1)
            if [ -n "$f" ]; then
                sz=$(stat -c %s "$f" 2>/dev/null || echo 0)
                if ((sz != last_size)); then
                    since_progress=$SECONDS
                    if ((SECONDS >= next_beat)); then
                        mib=$(awk -v b="$sz" 'BEGIN{printf "%.1f", b/1048576}')
                        if [ -n "$total_bytes" ] && ((total_bytes > 0)); then
                            tmib=$(awk -v b="$total_bytes" 'BEGIN{printf "%.1f", b/1048576}')
                            pct=$((sz * 100 / total_bytes))
                            size_txt="$mib / $tmib MiB ($pct%)"
                        else
                            size_txt="$mib MiB"
                        fi
                        speed_txt=""
                        if [ -n "$beat_ts" ]; then
                            dt=$((SECONDS - beat_ts))
                            ((dt > 0)) && speed_txt=", $(( (sz - beat_sz) / dt / 1024 )) KiB/s"
                        fi
                        emit kimi "下载中: $size_txt$speed_txt"
                        beat_ts=$SECONDS; beat_sz=$sz; next_beat=$((SECONDS + 5))
                    fi
                    last_size=$sz
                fi
            fi
            if ((SECONDS - since_progress >= KIMI_STALL_SECS)); then
                emit kimi "下载 ${KIMI_STALL_SECS}s 无进展，判定停滞，中止本次尝试"
                kill -- -"$job" 2>/dev/null; kill "$job" 2>/dev/null
                break
            fi
            sleep 2
        done
        wait "$job" 2>/dev/null; rc=$?
        trap - INT TERM
        # 收尾：转发剩余输出（含不完整末行）
        if [ -f "$OUTF" ]; then
            sz=$(stat -c %s "$OUTF" 2>/dev/null || echo 0)
            if ((sz > off)); then
                last1=$(tail -c 1 -- "$OUTF" 2>/dev/null)
                buf+=$(tail -c +$((off + 1)) -- "$OUTF")
                [ -z "$last1" ] && buf+=$'\n'
            fi
            kimi_emit_lines buf
            [ -n "${buf//[[:space:]]/}" ] && emit kimi "$(printf '%s' "$buf" | tr -d '\r' | sed 's/\x1b\[[0-9;]*m//g')"
        fi
        [ "$rc" -eq 0 ] && break
    done

    if [ "$rc" -eq 0 ]; then
        hash -r 2>/dev/null || true
        after="$(version_of kimi)"
        # 非终端启动的环境（如桌面图标拉起的 Electron）PATH 可能缺 kimi bin
        # 目录，回退到官方脚本默认安装位置探测，避免误报失败
        if [ -z "$(printf '%s' "$after" | extract_semver)" ] && [ -x "$HOME/.kimi-code/bin/kimi" ]; then
            after="$("$HOME/.kimi-code/bin/kimi" --version 2>/dev/null | head -1)"
        fi
        after_ver="$(printf '%s' "$after" | extract_semver)"
        if [ -z "$after_ver" ]; then
            emit kimi 'ERROR: 安装脚本返回成功，但升级后 PATH 中找不到 kimi'
            write_result kimi FAIL "${before:-未安装}"
            return 1
        elif [ -n "$latest" ] && [ "$after_ver" != "$latest" ]; then
            emit kimi "ERROR: 版本校验失败 ($after_ver != $latest)"
            write_result kimi FAIL "${before:-未安装}" "$after"
            return 1
        fi
        emit kimi "完成: ${before:-未安装} -> $after"
        write_result kimi OK "${before:-未安装}" "$after"
    else
        emit kimi "ERROR: 安装/更新失败 (install.sh exit=$rc)"
        write_result kimi FAIL "${before:-未安装}"
        return 1
    fi
}

# entire 版本：输出形如 "Entire CLI 0.11.5"（偶有更新提示行夹杂，优先取产品行）。
# 官方脚本装到 ~/.local/bin；非终端启动的环境（如桌面图标拉起的 Electron）PATH
# 可能缺该目录，回退到默认安装位置探测，避免误报未安装
entire_version_of() {
    local bin="" out=""
    if command -v entire >/dev/null 2>&1; then
        bin=entire
    elif [ -x "$HOME/.local/bin/entire" ]; then
        bin="$HOME/.local/bin/entire"
    else
        return 0
    fi
    out="$("$bin" version 2>/dev/null)"
    printf '%s\n' "$out" | grep -m1 'Entire CLI' && return 0
    printf '%s\n' "$out" | grep -m1 -E '[0-9]+\.[0-9]+\.[0-9]+' || true
}

# entire 官方脚本安装。官方没有独立的最新版本查询端点（install.sh 即最新版
# 安装器），不做"已是最新"预判而直接安装；前后版本一致时简报自然显示"已是最新"
entire_worker() {
    local before after after_ver
    local -a st
    before="$(entire_version_of)"
    if ! command -v curl >/dev/null 2>&1; then
        emit entire 'ERROR: 安装/更新 entire 需要 curl'
        write_result entire FAIL "${before:-未安装}"
        return 1
    fi
    emit entire "安装/更新中: 官方安装脚本 ($ENTIRE_INSTALL_URL)，当前 ${before:-未安装}"
    curl -fsSL "$ENTIRE_INSTALL_URL" 2>/dev/null | bash 2>&1 |
        while IFS= read -r line; do
            line="$(printf '%s' "$line" | tr -d '\r' | sed 's/\x1b\[[0-9;]*m//g')"
            [ -n "${line//[[:space:]]/}" ] && emit entire "$line"
        done
    st=("${PIPESTATUS[@]}")
    if (( st[0] != 0 || st[1] != 0 )); then
        emit entire "ERROR: 安装/更新失败 (curl=${st[0]} install.sh=${st[1]})"
        write_result entire FAIL "${before:-未安装}"
        return 1
    fi
    hash -r 2>/dev/null || true
    after="$(entire_version_of)"
    after_ver="$(printf '%s' "$after" | extract_semver)"
    if [ -z "$after_ver" ]; then
        emit entire 'ERROR: 安装脚本返回成功，但升级后 PATH 中找不到 entire'
        write_result entire FAIL "${before:-未安装}"
        return 1
    fi
    emit entire "完成: ${before:-未安装} -> $after"
    write_result entire OK "${before:-未安装}" "$after"
}

# Never unlink an npm shim to make room for our wrapper. If npm owns
# ~/.local/bin, or that path has an unrelated entry, use a separate directory.
codex_wrapper_dir() {
    local real=$1 bin="$HOME/.local/bin" other="$HOME/.local/share/env-tools/codex/bin"
    local real_dir
    real_dir=$(readlink -m -- "$(dirname -- "$real")") || return 1
    for bin in "$bin" "$other"; do
        [[ "$real_dir" != "$(readlink -m -- "$bin")" ]] || continue
        [[ ! -L $bin/codex && ! -L $bin/codex-resolve.cjs ]] || continue
        if [[ -e $bin/codex ]]; then
            [[ -f $bin/codex && ! "$real" -ef "$bin/codex" ]] && grep -q '^REAL_CODEX=' "$bin/codex" || continue
        elif [[ -e $bin/codex-resolve.cjs ]]; then
            continue
        fi
        printf '%s\n' "$bin"
        return 0
    done
    return 1
}

install_codex_profile() {
    local real="${CODEX_REAL_SHIM:-}" bin
    local template_dir="$DIR/codex-profile"
    if [ -z "$real" ] || [ ! -x "$real" ]; then
        log "ERROR: 真实 Codex shim 不存在或不可执行: ${real:-未定位}"
        return 1
    fi
    bin=$(codex_wrapper_dir "$real") || { log "ERROR: 找不到未被占用的 Codex 包装器目录"; return 1; }
    local wrapper="$bin/codex" resolver="$bin/codex-resolve.cjs"
    if [ ! -f "$template_dir/codex" ] || [ ! -f "$template_dir/codex-resolve.cjs" ]; then
        log "ERROR: Codex wrapper 模板不完整: $template_dir"
        return 1
    fi
    if ! mkdir -p "$bin"; then
        log "ERROR: 无法创建 Codex wrapper 目录: $bin"
        return 1
    fi

    local quoted_real quoted_bin template
    printf -v quoted_real '%q' "$real"
    template="$(<"$template_dir/codex")"
    # 模板可能来自 CRLF 检出的 Windows 目录（9P 挂载原样读取），
    # 不归一化会让 shebang 变成 bash\r，wrapper 完全无法执行。
    template="${template//$'\r'/}"
    template="${template//__CODEX_REAL_SHIM__/$quoted_real}"
    local stage
    stage=$(mktemp -d "$bin/.codex-XXXXXXXX") || return 1
    if ! printf '%s\n' "$template" >"$stage/codex" ||
       ! chmod +x "$stage/codex" ||
       ! cp -- "$template_dir/codex-resolve.cjs" "$stage/codex-resolve.cjs" ||
       ! mv -fT -- "$stage/codex-resolve.cjs" "$resolver" ||
       ! mv -fT -- "$stage/codex" "$wrapper"; then
        log "ERROR: Codex 包装器写入失败，临时目录 $stage"
        return 1
    fi
    rmdir "$stage"

    # 与 nodejs 安装器一致，用 marker 幂等写入新终端的 PATH。
    printf -v quoted_bin '%q' "$bin"
    local marker="# env-tools codex $quoted_bin"
    if ! grep -qF "$marker" "$HOME/.bashrc" 2>/dev/null; then
        if ! {
            printf '\n%s\n' "$marker"
            printf 'export PATH=%s:"$PATH"\n' "$quoted_bin"
        } >>"$HOME/.bashrc"; then
            log "ERROR: 无法更新 ~/.bashrc 以加入 Codex wrapper 目录: $bin"
            return 1
        fi
    fi
    export PATH="$bin:$PATH"
    hash -r 2>/dev/null || true
    log "Codex 受管多账号 wrapper 已安装: $bin"
}

npm_targets=()
kimi_script=false
entire_script=false
for name in "${targets[@]}"; do
    if [ "$name" = entire ]; then
        # entire 是 Go 二进制，不在 npm 通道，始终走官方安装脚本
        entire_script=true
    elif [ "$name" = kimi ] \
        && ! npm ls -g --depth=0 "$KIMI_NPM_PKG" >/dev/null 2>&1; then
        kimi_script=true
    else
        npm_targets+=("$name")
    fi
done

pids=() thread_tags=() thread_logs=() thread_tools=()

start_worker() {
    local tag="$1" tools="$2" logfile="$3"
    shift 3
    "$@" >"$logfile" 2>&1 &
    pids+=("$!")
    thread_tags+=("$tag")
    thread_logs+=("$logfile")
    thread_tools+=("$tools")
}

if ((${#npm_targets[@]} > 0)); then
    start_worker npm "${npm_targets[*]}" "$RESULT_DIR/npm.log" npm_worker "${npm_targets[@]}"
fi
if $kimi_script; then
    start_worker kimi kimi "$RESULT_DIR/kimi.log" kimi_worker
fi
if $entire_script; then
    start_worker entire entire "$RESULT_DIR/entire.log" entire_worker
fi

trap 'kill "${pids[@]}" 2>/dev/null; exit 130' INT TERM
threads_alive() {
    local pid
    for pid in "${pids[@]}"; do kill -0 "$pid" 2>/dev/null && return 0; done
    return 1
}

$collapsed && printf '\033[?25l'
while threads_alive; do
    pump
    if $collapsed; then
        render_panel
        tick=$((tick + 1))
        sleep 0.1
    else
        sleep 0.3
    fi
done
for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
trap - INT TERM

# 线程异常退出（未写结果文件）按失败兜底
for i in "${!thread_tools[@]}"; do
    for name in ${thread_tools[$i]}; do
        [ -f "$RESULT_DIR/$name.result" ] || write_result "$name" FAIL '' ''
    done
done

pump
pump_flush

# npm 安装/更新（包括已是最新）成功后，才安装或修复 Codex 受管入口。
if [[ " ${targets[*]} " == *" codex "* ]] && [ -f "$RESULT_DIR/codex.result" ] && grep -q '^OK' "$RESULT_DIR/codex.result"; then
    codex_before=''
    codex_after=''
    IFS=$'\t' read -r _ _ codex_before codex_after <"$RESULT_DIR/codex.result"
    if ! install_codex_profile; then
        write_result codex FAIL "${codex_before:-未安装}" "${codex_after:-}"
    fi
fi
if $collapsed; then
    render_panel   # 终态（✓/✗ + 每个对象最后 3 行）
    printf '\033[?25h'
    # 失败对象展开日志尾部
    for i in "${!thread_tags[@]}"; do
        failed_thread=false
        for name in ${thread_tools[$i]}; do
            [ -f "$RESULT_DIR/$name.result" ] && grep -q '^OK' "$RESULT_DIR/$name.result" || failed_thread=true
        done
        if $failed_thread; then
            printf '%s\n' "---- [${thread_tags[$i]}] 日志尾部 ----"
            grep -v '^RESULT|' "${thread_logs[$i]}" | sed 's/^LOG|[^|]*|//' | tail -n 30
        fi
    done
fi

# --- 安装简报 -------------------------------------------------------------------
echo '' | tee -a "$LOG"
echo '安装简报:' | tee -a "$LOG"
echo "  node/npm : $(version_of node) / npm $(npm --version 2>/dev/null | head -1)" | tee -a "$LOG"
failed=()
for name in "${targets[@]}"; do
    status=FAIL; before=''; after=''
    [ -f "$RESULT_DIR/$name.result" ] && IFS=$'\t' read -r status _ before after <"$RESULT_DIR/$name.result"
    if [ "$status" = OK ]; then
        mark='✓'
        if [ "$before" = '未安装' ]; then
            text="安装成功 ($after)"
        elif [ "$before" = "$after" ]; then
            text="已是最新 ($after)"
        else
            text="更新成功 ($before -> $after)"
        fi
    else
        mark='✗'
        text="失败（详见日志 $LOG）"
        failed+=("$name")
    fi
    printf '  %s %-9s: %s\n' "$mark" "$name" "$text" | tee -a "$LOG"
done

if ((${#failed[@]} > 0)); then
    log "=== ai-tools setup done，失败: ${failed[*]} ==="
    exit 1
fi
log '=== ai-tools setup done ==='

#!/usr/bin/env bash
# Node.js 环境部署 (Linux)
# - Node.js >= 18 且 npm >= 8 可用时跳过
# - 优先使用系统包管理器安装 (apt / dnf / yum / pacman)
# - 无支持的包管理器时回退为便携版：下载官方 LTS 压缩包解压到 <project>/runtime
#   并把 PATH 导出写入 ~/.bashrc
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ENVTOOLS_VERSION="$(cat "$DIR/../../VERSION" 2>/dev/null || true)"
if [ -n "$ENVTOOLS_VERSION" ]; then
    printf 'Env-Tools v%s\n' "$ENVTOOLS_VERSION"
fi

LOG_DIR="$DIR/log"
RUNTIME_DIR="$DIR/runtime"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/setup.log"

log() {
    local line
    line="$(date '+%Y-%m-%d %H:%M:%S')  $1"
    echo "$line" | tee -a "$LOG"
}

# shellcheck source=linux/nodejs/runtime-check.sh
source "$DIR/runtime-check.sh"
log '=== nodejs setup start ==='

if node_runtime_ready; then
    log "已就绪，node $(node --version)，npm $(npm --version)，跳过部署"
    log '=== nodejs setup done ==='
    exit 0
fi

# --- 方案一：系统包管理器 -----------------------------------------------------
install_via_pkg_mgr() {
    if command -v apt-get >/dev/null 2>&1; then
        log '使用 apt-get 安装 nodejs npm ...'
        sudo apt-get update -y && sudo apt-get install -y nodejs npm
    elif command -v dnf >/dev/null 2>&1; then
        log '使用 dnf 安装 nodejs ...'
        sudo dnf install -y nodejs
    elif command -v yum >/dev/null 2>&1; then
        log '使用 yum 安装 nodejs ...'
        sudo yum install -y nodejs
    elif command -v pacman >/dev/null 2>&1; then
        log '使用 pacman 安装 nodejs npm ...'
        sudo pacman -S --noconfirm nodejs npm
    else
        return 1
    fi
}

if install_via_pkg_mgr; then
    if node_runtime_ready; then
        log "安装完成，node $(node --version)，npm $(npm --version)"
        log '=== nodejs setup done ==='
        exit 0
    fi
    log '包管理器安装后仍缺少可用的 Node.js >= 18 或 npm >= 8，回退到便携版部署'
else
    log '未找到支持的包管理器 (apt/dnf/yum/pacman)，使用便携版部署'
fi

# --- 方案二：官方 LTS 便携版 ---------------------------------------------------
download() {
    if command -v curl >/dev/null 2>&1; then
        curl -fSL "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then
        wget -O "$2" "$1"
    else
        log 'ERROR: 需要 curl 或 wget 来下载 node'
        return 1
    fi
}

log '查询 nodejs.org 最新 LTS 版本 ...'
stage=$(mktemp -d "$DIR/.node-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
download https://nodejs.org/dist/index.json "$stage/index.json"
VER=$(latest_node_lts "$stage/index.json") || { log 'ERROR: 无法解析 LTS 版本'; exit 1; }
case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) log 'ERROR: 此架构暂不支持便携安装'; exit 1 ;;
esac
name="node-$VER-linux-$arch"
TARBALL="$name.tar.xz"
URL="https://nodejs.org/dist/$VER/$TARBALL"
log "下载 $URL"
download "$URL" "$stage/$TARBALL"
download "https://nodejs.org/dist/$VER/SHASUMS256.txt" "$stage/SHASUMS256.txt"
(
    cd "$stage" || exit 1
    awk -v file="$TARBALL" '$2 == file' SHASUMS256.txt | sha256sum -c - || exit 1
    tar -xJf "$TARBALL" || exit 1
    [[ -x "$name/bin/node" && -x "$name/bin/npm" ]] || exit 1
    export PATH="$stage/$name/bin:$PATH"
    node_runtime_ready && [[ $(node --version) == "$VER" ]] || exit 1
) || { log 'ERROR: 便携包校验或试运行失败，保留原运行时'; exit 1; }

if [[ -L $RUNTIME_DIR || ( -e $RUNTIME_DIR && ! -d $RUNTIME_DIR ) ]]; then log "ERROR: 不覆盖符号链接 $RUNTIME_DIR"; exit 1; fi
if [[ -e $RUNTIME_DIR ]]; then mv -- "$RUNTIME_DIR" "$stage/previous"; fi
if ! mv -- "$stage/$name" "$RUNTIME_DIR"; then
    if [[ -d $stage/previous ]] && ! mv -- "$stage/previous" "$RUNTIME_DIR"; then
        trap - EXIT
        log "ERROR: 恢复失败，请从 $stage/previous 恢复"
    fi
    exit 1
fi
export PATH="$RUNTIME_DIR/bin:$PATH"
if ! node_runtime_ready; then
    trap - EXIT
    mv -- "$RUNTIME_DIR" "$stage/failed"
    if [[ -d $stage/previous ]]; then mv -- "$stage/previous" "$RUNTIME_DIR"; fi
    log "ERROR: 便携版运行失败，诊断目录 $stage"
    exit 1
fi
if [[ -d $stage/previous ]]; then
    trap - EXIT
    log "旧运行时保留在 $stage/previous"
fi
MARKER='# env-tools nodejs'
LEGACY_MARKER='# machine-setup nodejs'
if ! grep -qF "$MARKER" "$HOME/.bashrc" 2>/dev/null \
    && ! grep -qF "$LEGACY_MARKER" "$HOME/.bashrc" 2>/dev/null; then
    printf '\n%s\nexport PATH=%q:"$PATH"\n' "$MARKER" "$RUNTIME_DIR/bin" >>"$HOME/.bashrc"
    log "已将 $RUNTIME_DIR/bin 写入 ~/.bashrc（新开的终端生效）"
fi
log "便携版部署完成，node $(node --version)，npm $(npm --version)，位置 $RUNTIME_DIR"
log '=== nodejs setup done ==='

#!/usr/bin/env bash
# OpenSSH Server 部署 (Linux)
# - 已安装 sshd 时跳过安装，否则用系统包管理器安装 (apt / dnf / yum / pacman)
# - 启动方式：systemd 用 systemctl，无 systemd（如旧版 WSL）回退 service
# - 配置/启动前检测目标端口占用：被非 sshd 进程占用则报错退出；
#   被本机已运行的 sshd 占用视为幂等（沿用现有实例）
# - 默认端口 22，不做防火墙配置（桌面发行版/WSL 默认无入站限制）
# 用法:
#   setup_openssh.sh              # 默认端口 22
#   setup_openssh.sh --port 2222  # 指定端口
set -euo pipefail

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

die() {
    log "ERROR: $1"
    log '=== openssh setup aborted ==='
    exit 1
}

PORT=22
while (($# > 0)); do
    case "$1" in
        --port)
            (($# >= 2)) || die '--port 需要端口号参数'
            PORT="$2"
            shift 2
            ;;
        --port=*)
            PORT="${1#--port=}"
            shift
            ;;
        *)
            die "未知参数: $1（可选: --port N）"
            ;;
    esac
done
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] && ((10#$PORT >= 1 && 10#$PORT <= 65535)) \
    || die "无效端口: $PORT（应为 1-65535）"
PORT=$((10#$PORT))

log '=== openssh setup start ==='
log "目标端口: $PORT"

# --- 检测/安装 sshd -------------------------------------------------------------
find_sshd() {
    command -v sshd 2>/dev/null && return 0
    for p in /usr/sbin/sshd /sbin/sshd; do
        [ -x "$p" ] && { echo "$p"; return 0; }
    done
    return 1
}

install_openssh() {
    if command -v apt-get >/dev/null 2>&1; then
        log '使用 apt-get 安装 openssh-server ...'
        sudo apt-get update -y && sudo apt-get install -y openssh-server
    elif command -v dnf >/dev/null 2>&1; then
        log '使用 dnf 安装 openssh-server ...'
        sudo dnf install -y openssh-server
    elif command -v yum >/dev/null 2>&1; then
        log '使用 yum 安装 openssh-server ...'
        sudo yum install -y openssh-server
    elif command -v pacman >/dev/null 2>&1; then
        log '使用 pacman 安装 openssh ...'
        sudo pacman -S --noconfirm openssh
    else
        return 1
    fi
}

SSHD_BIN="$(find_sshd || true)"
if [ -z "$SSHD_BIN" ]; then
    install_openssh || die '未找到支持的包管理器 (apt/dnf/yum/pacman)，无法安装 openssh-server'
    SSHD_BIN="$(find_sshd || true)"
    [ -n "$SSHD_BIN" ] || die '安装后仍未检测到 sshd'
    log "openssh-server 安装完成 ($SSHD_BIN)"
else
    log "检测到 sshd: $SSHD_BIN，跳过安装"
fi

# --- sshd configuration -----------------------------------------------------------
port_listeners() {
    if command -v ss >/dev/null 2>&1; then
        sudo ss -tlnpH "sport = :$PORT"
    elif command -v netstat >/dev/null 2>&1; then
        sudo netstat -tlnp | awk -v p=":$PORT" '$4 ~ p"$"'
    else
        return 1
    fi
}

only_sshd() {
    # Unidentified owners and mixed listeners are not proof of a successful start.
    [[ -n $1 ]] && ! grep -Ev '("sshd",|[0-9]+/sshd([[:space:]]|$))' <<<"$1" >/dev/null
}

service_action() {
    if $IS_SYSTEMD; then
        sudo systemctl "$1" "$SVC"
    else
        sudo service "$SVC" "$1"
    fi
}

is_running() {
    if $IS_SYSTEMD; then
        sudo systemctl is-active --quiet "$SVC"
    else
        service_action status >/dev/null 2>&1
    fi
}

restore_sshd() {
    local result=$? failed=false
    trap - EXIT INT TERM HUP
    set +e
    if [[ -n $candidate ]]; then sudo rm -f -- "$candidate"; fi
    if ((result != 0)) && $changed; then
        sudo cp -p -- "$backup" "$config" || failed=true
        if $was_running; then
            if is_running; then service_action reload || failed=true
            else service_action start || failed=true
            fi
            is_running || failed=true
        elif is_running; then
            service_action stop || failed=true
        fi
        if $failed; then log "自动恢复未完成，请检查服务及备份 $backup"
        else log "已恢复原配置和运行状态，备份 $backup"
        fi
    fi
    exit "$result"
}

# Only change the live config after validating both syntax and effective ports.
# Subshell confines the rollback traps and the snapshot to this transaction.
configure_sshd() (
    set -euo pipefail
    config=$1
    was_running=false
    changed=false
    candidate=''
    backup=''
    trap restore_sshd EXIT
    trap 'exit 1' INT TERM HUP
    [[ -f "$config" && ! -L "$config" ]] || die "需要常规配置文件 $config"
    is_running && was_running=true
    listeners=$(port_listeners) || die '无法检查端口，请安装 ss 或 netstat 并确认 sudo 权限'
    if [[ -n $listeners ]] && { ! $was_running || ! only_sshd "$listeners"; }; then
        die "端口 $PORT 已被占用，原服务未改动。请用 --port 选择其他端口。"
    fi
    if $IS_SYSTEMD && sudo systemctl is-active --quiet "$SVC.socket"; then
        die "$SVC.socket 正在管理监听端口，请先检查 socket 配置。原服务未改动。"
    fi

    candidate=$(sudo mktemp "$config.envtools.XXXXXXXX")
    sudo cp -p -- "$config" "$candidate"
    # Port must be global, before Match blocks. Also replace an earlier custom
    # port when the caller explicitly requests the default 22.
    sudo awk -v p="$PORT" '
        BEGIN { print "Port " p }
        tolower($0) !~ /^[[:space:]]*port([[:space:]]+|[[:space:]]*=[[:space:]]*)[0-9]+[[:space:]]*(#.*)?$/ {print}
    ' "$config" | sudo tee "$candidate" >/dev/null
    sudo "$SSHD_BIN" -t -f "$candidate" || die '候选配置验证失败，原服务未改动'
    ports=$(sudo "$SSHD_BIN" -T -f "$candidate" | awk '$1=="port" {print $2}') || die '无法解析生效配置'
    [[ "$ports" == "$PORT" ]] || die '生效端口不唯一或与目标不符，请检查 Include 文件'
    if $was_running && only_sshd "$listeners" && sudo cmp -s "$candidate" "$config"; then
        log "端口 $PORT 已由 sshd 监听，配置一致"
        exit 0
    fi
    backup=$(sudo mktemp "$config.backup-XXXXXXXX")
    sudo cp -p -- "$config" "$backup"
    log "已备份 sshd_config 到 $backup"
    changed=true
    sudo mv -f -- "$candidate" "$config"
    candidate=''
    if $was_running; then service_action reload
    else service_action start
    fi
    for ((i=0; i<20; i++)); do
        listeners=$(port_listeners) || die '无法验证端口归属'
        if is_running && only_sshd "$listeners"; then
            if $IS_SYSTEMD; then
                sudo systemctl enable "$SVC" || log '服务已启动，未能设置开机自启'
            fi
            log "sshd 正在监听端口 $PORT"
            exit 0
        fi
        sleep 0.5
    done
    die "sshd 未监听端口 $PORT，正在回滚"
)

# --- run sshd ---------------------------------------------------------------------
SVC=sshd
[ -f /etc/debian_version ] && SVC=ssh
IS_SYSTEMD=false
[ "$(ps -p 1 -o comm= 2>/dev/null)" = 'systemd' ] && IS_SYSTEMD=true
if [[ $SVC == ssh && ! -d /run/sshd ]]; then sudo mkdir -p -m 0755 /run/sshd; fi
configure_sshd /etc/ssh/sshd_config
log "本机测试: ssh -p $PORT ${USER:-user}@localhost"
log '=== openssh setup done ==='

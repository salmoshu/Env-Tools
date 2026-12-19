# OpenSSH Server 部署笔记

本文记录 `windows/openssh` 与 `linux/openssh` 两个组件的结构与端口约定，供后续维护参考。

## 结构

- `windows/openssh/setup_openssh.ps1`：安装 + 配置一体。
  未检测到 OpenSSH 时优先用组件目录内的 `OpenSSH-Win64*.msi` 静默安装
  （`msiexec /qn ADDLOCAL=Server`），本地没有则从 GitHub 官方发布
  （PowerShell/Win32-OpenSSH）下载最新 MSI 再装；随后进入配置流程。
- `windows/openssh/OpenSSH-Win64-v10.0.0.0.msi`：随库分发的安装包（约 6.5MB，
  保证离线可用、版本可控）。要升级版本时替换此文件即可，脚本自动取目录内最新的 MSI。
- `linux/openssh/setup_openssh.sh`：包管理器安装（apt/dnf/yum/pacman）+ 启动，
  有 systemd 用 `systemctl enable --now`，无 systemd（旧版 WSL）回退 `service`。
- 日志：各自的 `log/setup.log`。
- 状态查询：Linux 用 `./scripts/tools.sh openssh --status`，Windows 用 `scripts/tools.ps1 openssh --status`
  （Windows 部署脚本结尾也会打印一次状态）。

## 端口约定：WSL 占 22，Windows 用 2222

本机的 Ubuntu 20.04 与 22.04（WSL）监听 TCP 22，WSL 镜像网络会把该端口映射到
Windows 侧，导致 Windows `sshd` 在 TCP 22 上报：

```text
Bind to port 22 failed: Permission denied
Cannot bind any address
```

两端默认分别使用 Linux 22 和 Windows 2222。Linux 显式传 `--port 22` 可恢复默认端口。
脚本先检查端口占用，再用 `sshd -t` 校验候选配置，并用 `sshd -T` 确认生效端口唯一。
Linux 需要 `ss` 或 `netstat` 查看监听者。若端口由 systemd 的 socket 单元接管，请先核对该单元的监听配置。

运行中的 Linux 服务优先使用 reload，原来已停止的服务使用 start。发布候选配置后会核对监听者。
如果生效失败，脚本尝试恢复备份及原运行状态。Windows 还会恢复启动类型和本次变更的防火墙规则。
部署日志位于组件的 `log/setup.log`，回滚未完成时应按日志检查备份。
远程维护时保留原连接，在第二个终端确认目标端口可登录后再关闭旧会话。

## 用法

```powershell
# Windows（PowerShell，自动提权）
scripts/setup.ps1 openssh                  # 默认端口 2222
scripts/setup.ps1 openssh -Port 2223       # 自定义端口
scripts/setup.ps1 openssh -FirewallProfile Any   # 所有网络类型放行（公用网络慎用）
```

```bash
# Linux
./scripts/setup.sh openssh                 # 默认端口 22
./scripts/setup.sh openssh --port 2222     # 自定义端口
./scripts/tools.sh openssh --status        # 查看服务状态与监听端口
```

## Windows 侧行为细节（继承自原一键部署工具）

- 防火墙规则 `OpenSSH-Server-In-TCP` 默认只对「专用/域」网络放行；检测到公用网络
  时会给出 `Set-NetConnectionProfile ... -NetworkCategory Private` 的提示。
- 采用唯一的 `sshd_config.backup-<id>` 保存原配置。候选配置及本次新建的私钥会设置 ACL，旧私钥保持原样。
- 支持 MSI 版和 Windows 可选功能版。服务指向自定义二进制或带自定义启动参数时会提示人工核对。

## 维护注意

- `windows/openssh/setup_openssh.ps1` 必须保存为 **UTF-8 带 BOM**（Windows PowerShell
  5.1 对无 BOM 的 .ps1 按 GBK 解码，中文字符串会乱码，详见 docs/kdesk-notes.md 坑 2）。
- 登录用 Windows 账户密码，不是 Windows Hello PIN。
- `scripts/setup.ps1` / `scripts/setup.sh` 带工具参数时请只指定一个组件，参数会透传给该组件脚本。

# Env-Tools

Env-Tools 提供 Windows 和 Linux 部署脚本，以及基于 Electron、React 和 Rust 的桌面应用。
桌面端可查看会话与套餐用量、管理开发工具、检查磁盘占用和清理计划。

下载安装或从源码启动前，参阅[桌面使用与构建指南](app/README.md)。[0.8.10 候选版说明](docs/releases/v0.8.10.md)列出了本轮行为变化和迁移注意事项。

## 目录结构

```text
scripts/             部署与运维入口
  setup.ps1            Windows 总入口（自动提权，右键运行会交互询问组件）
  setup.sh             Linux / Git Bash 总入口（Git Bash 下自动转交 setup.ps1）
  tools.sh             已部署应用的统一操作入口（Linux；Git Bash 下自动转交 tools.ps1）
  tools.ps1            已部署应用的统一操作入口（Windows，功能与 tools.sh 一致）
windows/             Windows 侧组件（kdesk / nodejs / ai-tools / zcode / openssh）
linux/               Linux 侧组件（nodejs / ai-tools / openssh）
app/                 桌面应用（Electron + React + Rust 本地 API 后端）
docs/                部署与维护文档（见下方索引）
```

## 快速开始

Windows（PowerShell，自动弹 UAC 提权）：

```powershell
scripts\setup.ps1                  # 交互选择，7 为 ZCode，8 为 OpenSSH
scripts\setup.ps1 all              # 部署全部组件
scripts\setup.ps1 nodejs           # 只部署某个组件
scripts\setup.ps1 kdesk nodejs     # 部署多个组件
scripts\setup.ps1 codex            # 独立安装/更新 Codex Agent
scripts\setup.ps1 kimi entire      # 安装/更新指定的多个组件
scripts\setup.ps1 openssh -Port 2223     # openssh 指定端口（Windows 默认 2222）
```

Linux（bash）：

```bash
./scripts/setup.sh                       # 部署全部组件
./scripts/setup.sh nodejs                # 只部署某个组件
./scripts/setup.sh kimi                  # 独立安装/更新 Kimi Code Agent
./scripts/setup.sh codex entire          # 安装/更新指定的多个组件
./scripts/setup.sh openssh --port 2222   # openssh 指定端口（Linux 默认 22）
```

注意：带工具参数（`--codex`、`-Port` 等）时请只指定一个组件，参数会原样透传给
该组件的脚本。

## 组件一览

| 组件 | Windows | Linux | 说明 |
| --- | --- | --- | --- |
| `kdesk` | ✓ | — | 元气桌面免安装便携部署 + 快照对抗自动升级，详见 [docs/kdesk-notes.md](docs/kdesk-notes.md) |
| `nodejs` | ✓ | ✓ | 检查 Node.js ≥ 18 和 npm ≥ 8，缺少时部署 |
| `zcode` | ✓ | — | ZCode 桌面版安装与更新，校验安装器退出码和实际版本 |
| `kimi` | ✓ | ✓ | Agent：Kimi Code 安装与更新，支持多账号 profile |
| `codex` | ✓ | ✓ | Agent：OpenAI Codex 安装与更新，含多账号受管启动器 |
| `entire` | ✓ | ✓ | 开发工具：Entire CLI 独立安装与更新 |
| `openssh` | ✓ | ✓ | OpenSSH Server 安装与配置，详见 [docs/openssh-notes.md](docs/openssh-notes.md) |

组件管理按 **Agent**（Kimi Code、Codex、ZCode）、**开发工具**（Entire CLI、Node.js）、
**系统工具**（KDesk、OpenSSH Server）分类，支持筛选。CLI 的共用安装引擎仍在
`windows/ai-tools/` 和 `linux/ai-tools/`；旧的 `setup ai-tools --kimi/--codex/--entire`
调用方式继续兼容，维护经验见 [docs/ai-tools-notes.md](docs/ai-tools-notes.md)。

## 日常操作（tools.sh / tools.ps1）

Linux 用 `./scripts/tools.sh`，Windows 用 `scripts\tools.ps1`，参数完全一致：

```bash
./scripts/tools.sh openssh --status   # 查看 sshd 服务状态、监听端口与连接示例
./scripts/tools.sh                    # 查看完整用法
```

Windows 的组件页可切换 Windows 和 WSL。Linux 的组件页直接管理本机。
安装前请确认目标，组件页只操作该目标。查看 SSH 远程用量时，账号和重置操作只读。

用量分析、套餐配额、账号和 API Key 通过桌面端管理，
凭证配置说明见 [docs/usage-monitor.md](docs/usage-monitor.md)。

## 文档索引

- [docs/ai-tools-notes.md](docs/ai-tools-notes.md) — AI CLI 安装/升级与额度接口的维护经验
- [docs/usage-monitor.md](docs/usage-monitor.md) — 额度监控的凭证配置与使用说明
- [docs/kdesk-notes.md](docs/kdesk-notes.md) — kdesk 一键部署的结构与排障笔记
- [docs/kdesk-research-notes.md](docs/kdesk-research-notes.md) — kdesk 免安装部署的研究结论与运维速查
- [docs/openssh-notes.md](docs/openssh-notes.md) — OpenSSH 双平台部署与端口约定

## 验证代码

Windows 使用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/check-windows.ps1`。
Linux 使用 `bash scripts/check-linux.sh`。两者都在临时目录模拟部署失败场景。
桌面与后端的检查命令见[开发指南](app/README.md#开发)。

## 维护注意

- **所有 `.ps1` 必须保存为 UTF-8 带 BOM**：Windows PowerShell 5.1 对无 BOM 的
  脚本按 GBK 解码，中文字符串会乱码。改完用 `head -c 3 file.ps1` 确认是
  `EF BB BF`（详见 docs/kdesk-notes.md 坑 2）。
- **端口约定**：WSL 的 sshd 占 22，Windows 组件默认用 2222 避开冲突（详见
  docs/openssh-notes.md）。
- 各组件日志写在各自目录的 `log/setup.log`（kdesk 另有 `log/deploy.log`）。
- `windows/openssh/OpenSSH-Win64-*.msi` 随库分发保证离线可装，升级时替换该文件即可。

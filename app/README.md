# Env-Tools Desktop App

整个 Env-Tools 的统一桌面入口（v0.3.0 起）：

- **前端**：React 18 + Vite（渲染层，构建产物 `dist/`，随仓库提交以便 Windows
  启动器直接同步、无需在 Windows 侧再构建）
- **外壳**：Electron（`electron/main.js` 双窗口、置顶、升级/安装脚本编排）
- **本地后端**：Rust + axum（`backend-rs/`，监听 127.0.0.1，提供 `/api/health`、
  `/api/analytics`、`/api/usage`、`/api/settings`、`/api/api-keys`、
  `/api/accounts`、`/api/codex-accounts`、`/api/backend-status`；带单飞缓存与
  超时管理）。额度采集、原生会话解析和历史入库均由 `env-tools-api` 处理。

## 窗口

当前版本：Kimi Code、OpenAI Codex、GLM / BigModel、DeepSeek 均支持多账号，
按 provider 分别保存 active 并同步到各窗口。默认与额外账号均可新增、重命名、
使用和移除；默认账号还可恢复，操作不删除凭证或会员配置。Kimi/Codex 使用独立
profile 登录，GLM/DeepSeek 使用逐账号 API Key。Codex 受管启动器让后续新启动的
CLI 使用当前账号，正在运行的进程不受影响。账号菜单收起仅显示名称，展开才显示
窗口用量；套餐配额标题不再附加“全部来源合并”。设置页的 **Agent / 智能体**
按厂商分块管理上述功能，并支持逐账号会员购买/续费日期与时长。组件管理按
Agent / 开发工具 / 系统工具分组并提供分类筛选；Windows 端分别探测本机和选定的 WSL 发行版，Linux 端直接探测本机。设置页兼容中英文、深浅色和窄窗口布局。

首次打开时，套餐配额区只显示「添加配额卡片」。点击后可选择要显示的 Agent 或 API，
也可直接进入对应的账号或 API Key 配置。点击「管理卡片」可调整选择，全部取消后
会保留空白状态。设置页的「显示」还支持拖动排序。悬浮看板同步显示有额度窗口的卡片。

- **全量窗口 "Env-Tools"**（默认打开）：Usage Analytics（多 agent 会话分析 +
  套餐配额，支持本机、WSL、SSH 和本机加 WSL 的汇总视图）、组件管理、磁盘管理和设置。
  磁盘页首次打开才载入，离开后停止专属采样。清理操作会重新检查扫描时记录的文件信息。
  查看远端时会禁用本机账号写操作，具体规则见[用量指南](../docs/usage-monitor.md)。
- **用量看板 "AI Usage Monitor"**：可置顶的额度进度条。顶部选择全部或单个 Agent，
  窗口自动贴合内容。调矮后可滚动查看其余进度条；点击左上角 Env-Tools Logo 返回
  主窗口并关闭看板。

## 目录

```text
electron/          Electron 主进程、preload、置顶脚本、图标
src/               React 源码（pages/ components/ styles）
dist/              Vite 构建产物（提交，启动器直接复制）
backend-rs/        Rust axum 本地 API 网关（cargo build --release）
scripts/           打包（electron-packager + NSIS setup）与 dev 编排
```

## 开发

项目构建与 CI 使用 Node.js 22、pnpm 11 和 Rust stable。以下命令从 `app/` 执行。

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
pnpm run build
pnpm run smoke
node scripts/verify-release.mjs
cd backend-rs
cargo test --locked -- --test-threads=1
cargo build --release --locked
cd ..
pnpm dev
```

`smoke` 在独立的 Chromium 配置中加载生产渲染包并模拟 IPC。可以通过 `CHROME_PATH` 指定浏览器。
测试检查重置确认、本机与 SSH 账号切换、工具页平台、仪表盘空闲请求、磁盘页采样、卸载预览和启动项选择。Rust 部分集成测试使用临时文件和系统回收站，建议在隔离用户或 CI 运行。标记为 `ignore` 的实机测试需单独选择。

`pnpm dev` 使用 Vite 热更新。修改 `electron/` 后重启开发进程。`pnpm start` 加载已有 `dist/`。
开发实例默认使用端口 8748，安装版默认 8747。修改界面后重新生成并提交 `dist/`，Windows 启动器会同步整套静态资源。

## 打包与验收

先构建当前平台的后端和渲染包。Windows 需要 NSIS，带 WSL 自举能力的发布包还需要 Linux 构建的 `env-tools-api`。

```bash
# Linux，先用隔离的合成日志检查后端，再在有显示服务的环境运行桌面检查
node scripts/smoke-analytics.mjs backend-rs/target/release/env-tools-api
node scripts/package.mjs --platform linux --out release
node scripts/verify-release.mjs --platform linux --package release/Env-Tools-linux-x64 --smoke

# Windows，替换 Linux 二进制文件路径
node scripts/package.mjs --platform win32 --out release --linux-agent /path/to/linux/env-tools-api
node scripts/verify-release.mjs --platform win32 --package release/Env-Tools-win32-x64 --smoke
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/smoke-install.ps1
```

`--smoke` 运行包内后端的 `--version`，再用 `--envtools-smoke` 启动隐藏窗口。
窗口使用临时配置和模拟 IPC，读取真实 preload 与前端资源，不采集用户账号或扫描磁盘。

Linux 若无图形会话，可在桌面检查前加 `xvfb-run -a`。后端测试使用临时 HOME 和本地端口，
只请求隔离数据的分析与历史接口。Windows 的 `smoke-install.ps1` 会将刚打包的 ZIP 解压到临时目录，
模拟文件部署、启动失败回滚和卸载。它不会执行 NSIS 安装器、注册快捷方式或写入卸载注册表。

Windows 的新安装默认使用 `%LOCALAPPDATA%\Programs\Env-Tools`。从旧默认位置升级时，磁盘历史保留在
`%LOCALAPPDATA%\Env-Tools`。用户自己添加的文件和被修改的程序文件在卸载时会保留。
静默卸载默认保留所有记录。交互式卸载可以额外清除磁盘历史
`capacity-history.json`、`space-history.jsonl` 和 `trash-log.jsonl`。
该选项不涉及账号、会话、额度历史或自定义数据目录。

## 更新和回滚

- 标签必须等于 `v` 加仓库 `VERSION`。校验同时覆盖 `package.json`、`Cargo.toml` 和 `Cargo.lock`。
- 两个平台的测试和生产包检查通过后，发布任务按固定平台和版本文件名生成 `latest.json` 与 `SHA256SUMS`。
- 应用内更新校验完整下载和 SHA-256。Windows 安装器会先保留旧程序文件，写入后进行离线启动检查，失败时尝试恢复。
- 便携包在同卷临时目录解压，检查布局和版本后切换程序目录。新进程五秒内退出时，更新器会尝试恢复并重启原版本。旧进程未退出时会中止，先关闭程序再重试。

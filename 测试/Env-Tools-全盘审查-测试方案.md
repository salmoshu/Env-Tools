# Env-Tools 全盘审查修复测试方案

代码基线为 `v0.8.9` 的 `62d58ece24cfc7442707d7a04d109ed1145c7ec3`。候选版本为 `0.8.10`。
本轮将原建议中的三个修复批次合并验收。复测以候选分支代码为准。

## 关键场景

| 范围 | 输入和步骤 | 验收条件 | 主要测试 |
| --- | --- | --- | --- |
| Windows 入口 | 分别传菜单键 7 和 8、多个组件、模拟 UAC 拒绝和失败退出 | 正确路由，失败返回非零 | `scripts/check-windows.ps1` |
| 目标与账号 | 相同主机不同 SSH 用户和端口，连续切换目标，让旧响应最后返回 | 旧数据不覆盖新目标，远端无法发起本机变更 | `app/scripts/targets.test.mjs`、`smoke-renderer.mjs` |
| Codex 登录 | 模拟缺凭证、注册文件写入失败、移除当前账号和指定镜像目录 | 切换失败时恢复旧文件及活动账号，未选目录保持不变 | `accounts::switch::tests` |
| 深度扫描 | 切换盘符、大小写不同的 Linux 路径、虚拟记录在首位或中间 | 根路径明确，缓存互不覆盖，排行无越界 | `disk-scan.test.mjs`、`deep`、`spacehistory` |
| 清理确认 | 环境、模型、缓存、扫描后替换、锁定路径和硬链接 | 提示符合恢复能力，变化时阻止操作，快速结果可识别为估算 | `jharu_api`、`scanner`、`usage`、`rules` |
| 磁盘性能 | 生产包启动后模拟闲置 60 秒，进概览 4.2 秒再离开，延迟最终清单 | 仪表盘无专属磁盘请求，概览 3 次轻量采样，离开后停止，预览可用 | `smoke-renderer.mjs` |
| 会话和来源 | 一个 Kimi 会话使用三种模型，跨目录同 ID，Mira、T3 Code、Orca 来源 | 筛选保留 350 Token，各目录及客户端维度独立 | `analytics_tests` |
| Pi 与大日志 | 变更活动账号，追加半行、同大小重写、超过 4 MiB 的活跃日志 | 不按当前账号重算历史，恢复后每条完整记录只计一次 | `analytics_tests`、`analytics::logs` |
| 周额度 | 历史归档、读取失败、写入失败、账号离线、只选某天 | 可回看历史，异常有标记，日期边界正确 | `quota_history`、`quota::deepseek`、`quota-display.test.mjs` |
| ZCode 入库 | 先插入未完成 A，再完成 B，重启后补全 A | 不漏记、不重复，WAL 数据库同样成立 | `analytics::zcode` |
| 两端 OpenSSH | 模拟冲突、校验失败、监听和防火墙失败，Linux 改回 22 | 预检失败不停止服务，切换失败恢复配置及运行状态 | 两端 `scripts/check-*` |
| 组件部署 | 原生 Linux、WSL 空格与引号、大型 LTS 索引、缺 npm、npm 前缀为 `~/.local` | 目标一致，无 SIGPIPE，不覆盖真实 shim | `component-tools.test.mjs` 和两端脚本 |
| 安装器 | 旧版迁移、模拟启动失败、正常更新、静默与主动清除历史 | 故障时恢复旧程序，未管理文件和未勾选的数据保留 | `scripts/check-windows.ps1`、`smoke-install.ps1`、`apply_update` |
| 发布 | 错误标签、缺资产、缺摘要、内容不符、缺失模块、后台版本不一致 | 失败时阻止继续，双平台生产包通过离线启动 | `release.test.mjs`、`update.test.mjs`、`verify-release.mjs` |

## 隔离和执行

从仓库根运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/check-windows.ps1` 或 `bash scripts/check-linux.sh`。
部署模拟只提取被测函数，在临时目录替换系统服务、网络和安装器调用。
在 `app/` 按[构建指南](../app/README.md)运行前端测试、类型检查、生产构建和浏览器冒烟。
后端依赖使用锁文件。以隔离的 HOME 和数据目录运行 Rust 测试，涉及真实回收站的用例只在隔离测试环境执行。
Linux 使用 `smoke-analytics.mjs` 启动实际后端，构造超过 4 MiB 的 Pi 日志、未完行和 Kimi 混合模型数据。
写入 7 个完整自然周的 5h 与 7d 样本共 42 条，重复写入不增加记录。切换模拟账号、归档和重启后，
检查账号列表、窗口容量、会话 ID 与增量 Token。Windows 的 ZIP 文件部署检查使用占位卸载器，
模拟新版本启动失败后校验恢复的每个受管文件，再确认默认卸载保留用户文件和磁盘历史。
浏览器时间为虚拟时间，固定测试数据不用于推算真实 CPU、内存或磁盘带宽改善百分比。

## 发布前实机检查

在专用 Windows 虚拟机中从旧版升级，核对原有历史、快捷方式、卸载条目和回滚。
在可恢复的 Windows、Linux 测试主机上用第二条会话确认 SSH 端口变更和回退。
使用专门测试账号及脱敏样本复核跨账号同步、提供商窗口与 ZCode 写入顺序。
真实付费重置、用户目录清理及公网发布均不属于默认测试。

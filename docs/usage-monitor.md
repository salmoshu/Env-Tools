# Env-Tools：Kimi / Codex / DeepSeek / GLM 终端额度监控

完全独立于 Sub2API、PostgreSQL、Docker 和 Web 服务的本地终端应用，仅使用
Python 3 标准库。

## 桌面应用（v0.3.0 起）

Env-Tools 自 v0.3.0 起收敛为统一的 Electron 桌面应用（仓库 `app/`，React +
Rust 本地后端），包含三块：

- **Usage Analytics**（全量窗口默认页）：多 agent 会话用量分析 + 套餐配额
  总览。数据来自本地会话日志（Kimi Code、Kimi Work 与 Codex CLI 的会话记录；
  GLM / DeepSeek 以自定义模型接入其它 CLI，按模型名归因），顶部 Agent 下拉可查看
  整体或单独某个 agent / API（Kimi Code / Kimi Work / Codex / GLM / DeepSeek）的用量。图表、
  KPI、会话明细的口径与 v0.2.0 一致，另新增按 agent 的占比条与每个模型的
  归属标注。
- **Board**（用量看板小悬浮窗）：每个额度窗口一行，显示周期、进度条和已用百分比。
  标题栏可选全部或单个 Agent，选择会单独保存。看板沿用主窗口的账号和显示顺序，
  只列出有额度窗口的 Agent。版本升级、账号切换、重置和余额明细保留在主窗口。
- **Tools**：Env-Tools 其它组件（ai-tools / nodejs / kdesk / openssh）的图形
  化安装与升级入口，动作统一运行仓库根的 setup 脚本并实时滚动输出；
  openssh 支持状态查看。此前需要脚本操作的内容（安装、升级、状态查询）全部
  改由 GUI 完成；被取代的旧纯 JS 看板归档在 `archive/electron-app-plain`。

技术栈：渲染层 React 18 + Vite；外壳 Electron；本地 API 网关为 Rust + axum
（`app/backend-rs`，WSL 内监听 127.0.0.1，带单飞缓存；缺席时自动回退为
Electron 直连 python 数据引擎，契约一致）。数据解析仍在 `usage_monitor.py`。
终端入口（`tools.sh ai-tools --usage`、`--watch` 的 Ctrl+E 拉窗）继续可用，
watch 自动拉起的窗口即本应用。

## 连接目标（v0.4.0 起）

全量窗口顶部新增 **Target** 选择器：以当前所在系统（This machine）为主，同时
可以把 WSL 发行版作为独立目标连接。选择一个 WSL 目标时应用会自动完成自举：
把 agent 二进制与数据引擎写入该发行版的 `~/.local/share/env-tools/` 并启动
（端口 19100，经 localhost 访问），之后用量分析全部由目标内的 Rust 原生引擎
完成——Windows 应用不再要求把仓库部署进 WSL，也不依赖仓库路径。目标内的
配额查询仍由数据引擎经 python 读取（凭证留在目标本机）。

原生引擎（v0.4.0 起）：会话用量分析已用 Rust 在 agent 内实现（内存增量扫描，
首次约 1 秒、后续毫秒级），聚合口径与 `--json --analytics` 完全一致；Plan
配额、设置、API Key、升级等功能仍由 python 数据引擎承载。

配额引擎全原生（v0.7.0 起）：**Kimi/Codex 的 OAuth 刷新流也已迁入 Rust
agent**，四家配额、会话分析、设置与 API key 全部原生实现，桌面应用不再
依赖 python（终端 CLI 保留 python 版）。凭证跨家目录发现：Windows 侧缺少
Kimi 网页凭证（kimi-web.json）时自动读取 WSL 家目录（9P UNC），会员名称
（如 Allegro）与月总量不再显示 unknown；`/api/analytics?aggregate=1` 可
把本机与 WSL 的会话数据汇总成一份视图。

Windows 原生模式 + 自动升级（v0.6.0 起）：

- **Native-first**：Windows 启动脚本默认不再走 WSL——数据引擎全原生随包
  分发（v0.7.0 起连内嵌 Python 也移除），解压即可用。WSL 降级为可选目标：
  `Start-EnvTools.ps1 -UseWsl` 或在 Target 选择器里连接（自举链路不变）。
- **配额按目标路由**：配额查询与分析统一跟随 Target 选择器——本机目标走本
  机 agent，WSL/SSH 目标走对应 agent 的 `/api/usage`，另有 "All sources
  (merged)" 汇总目标一次合并本机与 WSL 数据。选哪个目标，分析和配额就都
  是那个目标的。
- **自动升级**：设置页 About 面板可检查更新并一键升级。v0.7.0 起仓库公开，
  全程匿名——读取 Release 的 `latest.json`（版本号 + 资产名 + sha256）→
  下载并校验 → Windows 静默运行新版 NSIS setup（/S），Linux 保持两阶段目
  录交换（等进程退出 → 旧目录改名 .old → 新目录就位 → 重启，启动失败自动
  回滚）。无需任何 GitHub token。

SSH 远端目标（v0.5.0 起）：Tools 页可登记 SSH 主机（host/port/user，需密钥
认证）并一键连接——应用把 Linux agent 上传到远端
`~/.local/share/env-tools/`、以随机 token 启动（端口 19100），并通过本地
端口转发隧道访问；远端主机随即出现在 Analytics 的 Target 选择器里，分析
数据（原生引擎）经隧道获取。安全边界：scp/ssh 全部参数数组调用、不拼接
shell；私钥不进配置与日志；远端流量走 SSH 隧道 + token。已知限制：Tools
的安装/升级动作目前仅支持本机与 WSL 目标（脚本材料在仓库侧），SSH 目标仅
提供用量分析。

## 凭证

v0.7.39 起，Kimi Code、OpenAI Codex、GLM / BigModel、DeepSeek 均支持多账号。
各 provider 在 `~/.config/ai-usage-monitor/` 下分别使用 `<provider>-accounts.json`
保存账号和 active（Codex 仍为 `codex-accounts.json`），互不影响。默认账号沿用
原有的 `~/.kimi-code`、`~/.codex`、`~/.glm`、`~/.deepseek`；额外 profile 为
`<provider>-accounts/<id>`，其中 Codex 保存 `auth.json`，Kimi 保存
`credentials/kimi-code.json`（可选 `kimi-web.json`），GLM/DeepSeek 保存
`credentials.json`。环境变量中的 Key 和完整凭证路径覆盖只作用于默认账号。

所有账号都可新增、重命名、使用和移除，默认账号还可恢复；操作只改变注册状态，
不删除凭证或会员配置。删除 active 后会回退到默认或首个账号，允许空账号列表。
额外账号用同一名称重新添加时可复用原 ID 及保留的凭证。配额与错误按账号隔离，
账号菜单收起仅显示名称，展开才显示 5h / 7d 等窗口用量。SSH 远端仅切换显示，
不修改本机 active。v0.7.45 起下拉**只切换查看对象**（看不同账号的额度），
真正的账号切换由旁边的「使用」按钮触发；切换时若检测到仍在运行的 Codex
会话（app-server / codex-acp / 桌面版），会弹框提醒「需重启会话」（8 秒自动
消失，也可手动关闭）。

Codex 配额优先通过官方 `codex app-server` 的 `account/rateLimits/read` 查询
（不创建对话、不做模型推理，官方负责 token 续期），CLI 不可用或查询失败时
回退直连 `wham/usage`。本地 token 的 `chatgpt_plan_type` 与接口 `planType`
不一致时以 `Local plan:` 并列显示，不做别名转换或回退；API key 登录没有
ChatGPT 订阅窗口，卡片直接说明，不显示 0% 或无限额度。每次切换前在
`~/.codex/previous-auth.json` 留一份切换前凭据副本。

- Kimi：默认读取 `~/.kimi-code/credentials/kimi-code.json`，并在即将过期时
  自动刷新。首次使用前请在 Kimi Code CLI 中登录。
- Kimi 月度总量与会员信息（可选）：官网订阅页的「总使用量」（月总量，跨 Kimi
  网页版与 Kimi Code 共享）、会员名称（如 Allegro）与当前周期终止/续费时间，
  只由网页版网关提供，CLI 凭证无法访问（`/coding/v1/usages` 已不再返回会员
  等级字段）。v0.8.1 起优先使用应用内引导：Kimi 卡片出现「重新授权 Kimi」时
  点击，按弹窗步骤打开 `kimi.com`，在开发者工具 Application → Local Storage →
  `https://www.kimi.com` 中复制 `refresh_token` 粘贴并验证；后端会先向官网换取
  新 token、再取会员信息，成功后写入 `~/.kimi-code/credentials/kimi-web.json`
  （默认账号；读取优先级高于 WSL 回退，权限 0600），也支持 `POST
  /api/kimi/web-credential`（`{account_id, refresh_token}`）。

  手工写入同样可行：

  ```json
  {"refresh_token": "粘贴的值"}
  ```

  之后脚本会用官网同款接口自动刷新该凭证（写回同文件），无需重复复制；
  网页端退出登录后需重新授权。可用 `KIMI_WEB_CREDENTIALS_PATH` 或
  `--kimi-web-credentials` 指定其他路径，`KIMI_WEB_SUBSCRIPTION_URL` /
  `KIMI_WEB_STATS_URL` 可覆盖接口地址。未配置时自动跳过，不影响其它窗口；
  此时会员名称保持 unknown，到期时间可用设置页 Membership 手动配置。
  网页接口返回 401 时，卡片会区分「授权过期（需重新登录）」与网络临时失败。
- Codex：默认读取 `~/.codex/auth.json`。首次使用前执行 `codex login`。
  v0.7.39 起可在桌面应用 **设置 → 智能体 → OpenAI Codex** 中添加多个独立
  profile；默认账号继续使用 `~/.codex`，新增账号使用
  `~/.config/ai-usage-monitor/codex-accounts/<id>`。为指定账号点击登录后，
  应用会在对应的 `CODEX_HOME` 下启动 `codex login`，不会覆盖其它账号的凭证。
  主窗口的 Codex 账号下拉项显示 5h / 7d 已用百分比，未登录账号也保留在选项中。
  选择账号后，主窗口和悬浮看板同步显示其额度。
  点击「切换」会决定后续新启动的 Codex 使用哪个 profile。普通 `codex` 命令
  通过受管启动器读取该选择：首次需在 **工具 → Codex** 执行一次安装/更新，
  让启动器进入 PATH。正在运行的进程不会热切换；显式设置的 `CODEX_HOME`
  始终优先于 Env-Tools 的当前账号。Windows 与每个 WSL 发行版分别保存选择，
  并分别安装启动器；首次修改 PATH 后，旧终端或 IDE 可能需要重启。
  切换时当前账号的 `auth.json` 会同步到各 WSL 发行版：除对应 profile 外，
  还镜像到 `~/.codex/auth.json`，因此未安装（或启动器失效）的发行版同样
  会使用新账号；启动器模板与写出一律 LF，避免 CRLF 破坏 shebang。
- DeepSeek：使用 API Key（platform.deepseek.com 的 API keys 页面生成，与
  `/usage` 网页看到的余额是同一套账户数据）。三种配置方式（按优先级）：
  1. `--deepseek-key` 命令行参数；
  2. 环境变量 `DEEPSEEK_API_KEY`；
  3. 凭证文件 `~/.deepseek/credentials.json`（`{"api_key": "..."}`，权限 0600），
     可用 `DEEPSEEK_CREDENTIALS_PATH` 或 `--deepseek-credentials` 指定其他路径。
  监控会查询 `GET /user/balance` 显示余额，并按「相邻两次采集的余额净减少量」
  累计本地消费（充值/赠送造成的负增量不计）。起始日写在
  `~/.cache/ai-usage-monitor/deepseek-spend.json.started`，只创建一次；状态文件
  损坏时自动回退 `.bak`，起始日不会退回当天（v0.8.1 修复了该漂移）。
  可用 `DEEPSEEK_USE_PROXY`（默认走系统代理）与 `DEEPSEEK_TIMEOUT`（默认 30 秒）
  调整请求行为，用 `DEEPSEEK_BALANCE_URL` 覆盖接口地址。
- GLM（智谱 BigModel）：面向 **GLM Coding Plan** 订阅用户，使用 BigModel 平台的
  API Key 查询 Coding Plan 的套餐配额，与开放平台 API 余额无关。
  配置方式（按优先级）：
  1. `--glm-key` 命令行参数；
  2. 环境变量 `GLM_API_KEY`（也兼容 `ZHIPU_API_KEY` 和
     `ZHIPUAI_API_KEY`）；
  3. 凭证文件 `~/.glm/credentials.json`（`{"api_key": "..."}`，权限 0600），
     可用 `GLM_CREDENTIALS_PATH` 或 `--glm-credentials` 指定其他路径。
  监控会用 Bearer 鉴权查询 `GET /api/monitor/usage/quota/limit`（官方
  [Coding Plan 订阅管理页](https://bigmodel.cn/coding-plan/personal/overview)
  在用的接口），展示三个窗口：5 小时 token 额度、每周 token 额度（均为已用
  百分比 + 重置倒计时），以及工具/联网搜索月额度（绝对次数 + 剩余量）。
  可用 `GLM_USE_PROXY`（默认走系统代理）、`GLM_TIMEOUT`（默认 30 秒）和
  `GLM_QUOTA_URL` 调整请求；国际版（z.ai）用户可将 `GLM_QUOTA_URL` 设为
  `https://api.z.ai/api/monitor/usage/quota/limit`。
  未在 config.json 手动配置会员时间时，还会查询同一管理页的
  `GET /api/biz/subscription/list`（可用 `GLM_SUBSCRIPTION_URL` 覆盖，
  默认从 `GLM_QUOTA_URL` 同源推导），把订阅的续费（重置）日期作为会员到期
  时间显示；自动续费的套餐以 renews 措辞展示。

## 会员到期时间

每个模型都可以显示会员到期时间（终止日期 + 剩余时长，终端与 Electron 同步
展示）。配置写入 monitor 同目录的 `config.json`，可在 Electron **智能体**
设置页按厂商和账号分别管理（购买/续费日期 + 时长月数，留空即隐藏），也可直接
编辑文件。默认账号使用 `kimi` / `openai` / `glm` / `deepseek` 小节，额外账号
使用对应的 `<前缀>:<账号ID>`；Codex 的前缀固定为 `openai`，例如 `openai:work`。
每行包含 `membership_purchased_at`（无时区按本机时区解释）与
`membership_duration_months`（默认 1 个月）。旧配置继续属于默认账号，不会复制
或继承到其它账号。各账号独立保存，移除注册项不会删除会员配置或凭证。

Kimi（需网页凭证）与 GLM 未手动配置时会自动使用各自账号订阅接口返回的周期
终止/续费日期；Codex 与 DeepSeek 无法自动取得时在对应账号行手动填写。也可通过
`--config` 或环境变量 `AI_USAGE_CONFIG_PATH` 使用其他配置文件。

程序不会复制或输出访问令牌。也可以通过
`KIMI_CREDENTIALS_PATH`、`CODEX_AUTH_PATH`
或命令行参数指定文件。

Windows Electron 看板自 v0.2.0 起默认打开**全量模式**窗口（Usage Analytics），
标题栏的 `Board` 按钮可打开悬浮用量看板。
两窗共享额度快照，每 60 秒刷新；悬浮窗也可点标题栏刷新按钮立即获取最新用量。
切换看板的 Agent 或展开下拉菜单时，窗口高度自动贴合内容。悬浮窗固定 320px 宽，
不允许手动拉伸或最大化，月度窗口在中英文界面均标为 `month`。主窗口齿轮可打开设置页。

全量模式参考 [kimi-usage-dashboard](https://github.com/coconilu/kimi-usage-dashboard)
集成了本地会话用量分析（数据源为 Kimi Code CLI 的会话日志
`~/.kimi-code/sessions/**/wire.jsonl`，只读取 turn 级 `usage.record`，全程不
联网）。

v0.7.48 起，Windows 本机还会自动扫描 Kimi Work 内嵌内核的
`%APPDATA%/kimi-desktop/daimon-share/daimon/runtime/kimi-code/home/`，以独立的
`Kimi Work` agent 展示；可用 `KIMI_WORK_HOME` 覆盖该数据根目录。统计覆盖写入这些
本地日志的 Agent/Work 会话，不代表未落本地日志的云端对话。

v0.8.8 起支持 DeepSeek Harness（dsh）：自动扫描 `$DSH_HOME`（未设置时为
`~/.dsh`）下的 `sessions/**/session.v*.jsonl(.zstd)`，按会话头部的工作目录
归入项目，读取 `assistant/message` 中的 input/output/cacheRead/cacheWrite
用量，并以独立 `DeepSeek Harness` agent 展示。旧格式或未压缩的 `.jsonl`
同样支持；WSL 目标会读取对应用户主目录下的 `.dsh`。

v0.8.9 起支持 Pi Coding Agent。Env-Tools
从 `~/.pi/agent/sessions` 读取会话头和用量记录，将 Pi 单独列入 Agent 筛选、会话历史和
Token 速率。Windows 本机和 Linux 后端也可通过 `PI_CODING_AGENT_SESSION_DIR`
或 `PI_CODING_AGENT_DIR` 指向自定义目录。Windows 下选择 WSL 目标时读取对应用户的默认目录。
[Pi 会话格式](https://docs.pi.dev/latest/session-format)

- 周窗口额度按所选账号、周起始日和日期范围绘制本地历史。选择 DeepSeek 时，显示
  按余额净减少估算的金额及原币种。周金额从 v0.8.9 的采样开始累积，每笔余额变化计入
  观察当天。已有累计金额接续显示。
- KPI 卡片包括近 7 天 token、今日 token、今日缓存命中率和 Token 速率。
  速率卡约每 5 秒独立读取活跃日志，用最近 30 秒内已完成请求的输出 token 与
  生成时长之和计算短窗平均速率，避免单次请求让数字频繁跳动，同时及时跟随
  模型与负载变化。日志缺少请求级计时时回退到可用的会话速率或吞吐。Codex 的请求计时可能包含首 token
  等待，正在生成但尚未写入用量事件的请求不会提前显示速率。
  卡片足够宽时显示项目、`Agent/模型` 与速率，窄窗口只显示项目和速率。
  同名项目以 #1/#2 区分，悬浮可查看完整会话 ID。Agent 取实际产生会话的 CLI
  （如 `Kimi Code/k3.1-pro`），不取自定义模型名里的计费前缀。
  会话工作目录缺失时补查 Mira、T3 Code 和 Orca 的本地会话元数据。Mira 会话优先
  显示项目名，其次显示 Bot 名称，最后回退到 Mira。
- 图表：每日 token 趋势（input/output/cacheRead/cacheCreation 堆叠）、今日按
  小时趋势、模型占比（Top 8 + 其他）、每日 × 模型堆叠、缓存命中率折线、项目
  排行 Top 15（按会话工作目录聚合）、GitHub 风格近一年活动日历。每日 Token
  及其以下各区块右上角均有“铺满视图”按钮，可将该区块铺满主体区域查看
  （Esc 或“还原”退出）。
- 会话明细：按 token 总量排序，点击 Start / End / Total 表头可切换排序。
- 顶部 Range 下拉切换统计窗口（7/14/30/90 天）；数据每 5 分钟自动重扫，也可
  点击标题栏刷新按钮立即重扫。解析位置按文件增量缓存在
  `~/.cache/ai-usage-monitor/kimi-usage-cache.json`，重复请求只读取日志新增
  字节。Kimi Code 数据根目录可用 `KIMI_CODE_HOME` 环境变量覆盖。
- 全量模式同时以紧凑卡片展示各套餐配额（与用量看板同源），含 5h/周/月窗口
  进度、重置倒计时与会员到期时间。
- 数据源环境（WSL / Windows）跟随设置页 Environment 的选择：扫描的是所选环
  境用户目录下的会话日志。

WSL 终端里也可以直接输出同一份分析 JSON：
`usage_monitor.py --json --analytics --days 30`。

点击主窗口标题栏的齿轮按钮可打开设置页。

- **Display**：勾选并排序主窗口和悬浮看板显示的 Agent。看板还可单独筛选，
  两处选择在重启后都会保留。
- **Theme**：亮 / 暗主题切换，默认跟随系统（System）；选择持久化在本机。
- **Agent（智能体）**：主体按厂商分块，四家均支持账号新增、重命名、使用、
  移除和默认恢复，以及逐账号会员配置。Kimi/Codex 为指定账号启动登录时分别
  注入 `KIMI_CODE_HOME` / `CODEX_HOME`；GLM/DeepSeek 为每个账号单独保存
  API Key。保存后看板立即刷新，Kimi（需网页凭证）与 GLM 留空时自动显示
  对应账号的订阅续费日期。API Key 输入框不会回显已保存的 Key；留空表示保留
  原值。默认账号仍使用 `~/.deepseek/credentials.json` 和
  `~/.glm/credentials.json`，额外账号写入各自 profile 的 `credentials.json`
  （权限 0600）。环境变量只作用于默认账号且拥有更高优先级，不会被读取、输出
  或复制给额外账号。
- **GLM 重置卡**：默认账号沿用 ZCode 凭证。额外账号只有在注册项中设置
  `zcode_credentials_path`，或将凭证放在 `<profile>/zcode/v2/credentials.json`
  时才显示并允许使用重置卡；未绑定时拒绝操作，不会回退到默认账号的凭证。
- **Environment**（仅在 WSL 中检测到 Windows 侧可达时出现）：切换看板数据
  源。WSL 和 Windows 中的 agent 版本与凭据可能不同；切换后用量、版本号、
  升级操作和 API Key 配置均作用于所选环境。选择持久化在
  `~/.config/ai-usage-monitor/settings.json`（可用 `AI_USAGE_SETTINGS_PATH`
  覆盖），终端 watch 同样跟随该设置，也可用 `--environment wsl|windows`
  临时覆盖。选择 WSL 时还必须指定已安装的发行版（例如 `Ubuntu-22.04`）。
  注意网络请求始终由 WSL 后端发出，代理按 WSL 环境变量。
- **About**：仓库版本号、当前数据源环境与后端脚本路径。

主窗口标题栏与终端头部显示仓库统一版本号（根目录 `VERSION` 文件，所有内部
应用与脚本共用）；数据源被切换到非本机环境时标题栏会显示环境标记。

Kimi 请求默认绕过 `HTTP_PROXY`/`HTTPS_PROXY` 直连，以避免部分本地代理造成
TLS EOF；Codex 请求仍遵循系统代理设置。如果所在网络必须通过代理访问 Kimi，
设置 `KIMI_USE_PROXY=1` 即可恢复使用系统代理。

## 使用

Linux 用 `./tools.sh`，Windows 用 `powershell -File tools.ps1`（参数完全一致，
monitor 本身跨平台）。中文 Windows 的 GBK 控制台无法编码 `░`/`█`/`═` 等字符，
这些字符会降级显示为 `?`（不会崩溃）。用法：

```bash
# 显示一次
./tools.sh ai-tools --usage --no-color

# 持续监控，默认每 3 分钟刷新
./tools.sh ai-tools --usage

# 持续监控时可按 Ctrl+R 立即刷新，按 Ctrl+C 退出
# 持续监控时按 Ctrl+L，再按 K/C，手动启动 Kimi/Codex 网页授权

# 每 60 秒只监控 Codex
./tools.sh ai-tools --usage --watch --interval 60 --provider codex

# 只监控 Kimi
./tools.sh ai-tools --usage --provider kimi

# 只监控 DeepSeek（需 DEEPSEEK_API_KEY）
./tools.sh ai-tools --usage --provider deepseek

# 只监控 GLM（需 GLM_API_KEY / ZHIPU_API_KEY）
./tools.sh ai-tools --usage --provider glm

# 供其他本地脚本读取
./tools.sh ai-tools --usage --json
```

完整参数：

```bash
./tools.sh ai-tools --usage --help
```

进度条中的 `|` 标记当前时刻在配额窗口内的位置（由窗口总长与重置时间推算）。
用量填充超过 `|` 说明额度消耗比时间跑得快，可适当放慢使用；反之则有余量。
Kimi/Codex 的 5h、7d 窗口直接带窗口总长；Kimi 月总量按月周期重置，
窗口起点按重置时间往前推一个自然月估算（28~31 天自适应）。

Electron 按账号、套餐、窗口长度、重置周期与日志来源隔离样本。5h、7d 和月额度分别校准，
不要求一个套餐同时提供几个窗口。每次快照以实际 `fetched_at` 累计窗口内的已观测
token。容量优先根据同一稳定时段内多对观测的 `Δtoken ÷ Δ使用比例` 的中位数估算，
再对多个独立重置周期的结果按时间加权取中位数。微小百分比变化可能只是取整，因此不
单独用来反推容量。扫描覆盖不完整的样本和已经饱和的比较终点不参与校准。发生明显
跳变或重置后重新分段，正常采样恢复后仍能用于校准。刷新和校准期间保留最近一次可用
的估算容量，或当前重置周期内上一次可用的观测用量，没有历史时只显示百分比。

额度卡始终显示服务商的百分比，开启额度显示后，在百分比后补充估算等效 token
或仅有的观测用量。已用等效 token 由当前百分比乘以校准容量得到。周图按账号和来源
显示各自然周的 5h、7d 套餐额度上限估算，不画已用量。每周按截至当周的样本及当时
的套餐校准，本周使用已经采集的数据。没有对应窗口或样本不足时留空，不以零或当前
套餐的额度代替历史数值。自然周用于陈列估算，不等同于服务商的重置周期。
5h、7d 虚线使用同账号、最新已采样套餐与同一来源口径下的全部留存历史。
每个重置周期只取一个稳定时段的斜率估算，按对数中位绝对偏差剔除异常周期，
再按观测到的百分比跨度加权平均。有柱子不代表有充分的参考线样本。
由于源端不提供统一的 token 上限或全设备日志，模型、缓存计权、其他设备与本机同时
消耗等因素仍可能影响估计。套餐额度的提示展示范围和置信等级。

OpenAI 返回 usage limit reset 机会时，终端和 Electron 主窗口会额外显示
`Reset chance: N remaining · Not usable until limit reached`；触及适用限额后，
后半句变为 `M usable now` 并以绿色提示。它是手动重置机会，不是额度窗口的
自动重置倒计时。

Codex 和 GLM 的重置机会到期信息会按登录账号分别缓存在
`~/.cache/ai-usage-monitor/reset-expiry/`，应用重启后仍可恢复。接口漏回日期时
沿用已知且未过期的日期，新日期会更新缓存；次数变化、明确用完或重置成功时
清理对应旧记录。GLM 状态查询失败时仍可查看缓存日期，待查询恢复后再提供重置操作。
鼠标悬停或点击重置次数文字可查看逐项到期时间浮层，支持明暗主题及键盘焦点，鼠标保持默认样式。
浮层内常驻重置按钮，不受当前用量限制；机会耗尽或数据为缓存时保留入口并禁用。
外层快捷按钮在对应窗口已使用 **80%** 时出现；GLM 的 5h / 7d 分别判断。
确认重置后立即关闭确认框，右侧显示对应账号和窗口的持续状态，完成后在原通知中显示结果。
主窗口与悬浮看板均支持 **F5** 刷新配额和会话分析，不重载页面；连续按键不会重复发起在途刷新。

主窗口各 Agent 标题右侧会显示本机已安装的 CLI 版本，如 `Kimi Code (0.33.0)`；
探测到更新版本时追加黄色的目标版本号 `Kimi Code (0.30.0 → 0.33.0)`，提示应升级 CLI。
当前版本取自本机 `<cli> --version`，每次启动实时检测；最新版本 Kimi 查
`code.kimi.com/kimi-code/latest`，Codex 查 npm registry。仅最新版本的
远程探测结果缓存于 `~/.cache/ai-usage-monitor/versions.json`，每小时
（`VERSION_CHECK_INTERVAL`）最多探测一次；探测失败沿用旧值并做小时级退避。

点击黄色版本徽章弹出升级浮层，确认后原地升级。升级期间浮层实时滚动安装
脚本的输出（kimi 官方脚本路线的 tarball 下载含 MiB/百分比/速率心跳，
每 5 秒一拍）并显示已用时长；可随时 Cancel 整组中止安装进程。下载持续
60 秒无任何进展判定为停滞：自动杀掉安装进程组，并翻转代理设置
（直连 ↔ 系统代理，需存在 `http_proxy` 等环境变量）重试一次；整体超过
20 分钟未完成按超时失败。失败（含停滞/超时/取消）时浮层不自动关闭，
末尾日志保留在浮层里供排查，完整过程见 `ai-tools/log/setup.log`。

v0.7.44 起组件管理支持多个组件同时安装/升级：只有正在安装的组件按钮
显示"进行中"并被禁用，其余组件可照常操作；主窗口配额卡发起的升级也会同步显示
在组件管理页对应组件上。安装日志按组件打标签，日志面板可切换"全部组件 /
单个组件"过滤，Cancel 只中止当前选中的组件（未选具体组件时中止全部）。

Codex 的登录令牌由 Codex CLI 管理；如果终端提示登录失效，请执行
`codex login`。可以用 `CODEX_USAGE_URL` 覆盖额度接口地址，以适配后续官方
客户端的接口调整。

## Electron 看板刷新策略

新窗口订阅额度时会立即收到已有快照。后续定时刷新只在内容变化时推送，
避免整页重复渲染。用量分析的加载指示延迟 200ms 才出现。

应用会并行查询 Kimi、Codex、DeepSeek 和 GLM，并按设置顺序展示结果。
某个服务断网或接口异常时，主窗口显示对应的错误，不阻塞其他卡片。后台请求采用
比终端模式更短的单次网络超时（10 秒，Codex 因必须经代理访问 chatgpt.com
放宽到 20 秒），同一轮最多重试一次（下一轮定时刷新还会继续尝试），
完整刷新超过 45 秒会终止；定时刷新、
手动刷新和升级后的刷新若同时发生，会共用同一个进行中的请求，避免重复进程抢占
网络而产生假超时。

Electron 后台没有交互终端，因此不会自动启动 `codex login`。Codex 凭证缺失或
过期时会立即显示错误；可在设置页 **Login** 中手动启动网页授权，也可以在 WSL
终端按 `Ctrl+L` 登录后再刷新看板。

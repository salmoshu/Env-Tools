# 用量分析与套餐配额

Env-Tools 桌面端用本机 Rust 后端 `env-tools-api` 读取会话日志并采集账户额度。
安装和启动方法见[桌面应用说明](../app/README.md)。
旧终端额度监控命令已移除。`scripts/tools.sh` 和 `scripts/tools.ps1` 提供 OpenSSH 状态查询。

## 第一次使用

1. 打开主窗口，在「用量分析」选择目标、日期和 Agent。会话分析来自日志，不要求额外购买或调用模型。
2. 在「设置 → 智能体」添加账号或录入 API Key，回到主窗口点击「添加配额卡片」。不同账号的错误分别显示。
3. 下拉框决定当前查看的账号。「使用」才会切换后续启动的客户端。看板可置顶，通过左上角标志返回主窗口。
4. 按 `F5` 刷新。实时查询失败时可继续查看本地留存的周记录。请留意最后成功时间、未保存和来源不完整提示。

## 查看哪个目标

| 选择 | 日志与速率 | 额度卡 | 账号切换、登录、重置 |
| --- | --- | --- | --- |
| 本机 | 本机用户 | 本机后端 | 可用，操作前核对账号 |
| 汇总 | 本机及可访问的 WSL 用户目录 | 本机后端 | 只对本机账号生效 |
| WSL 发行版 | 该发行版的用户日志 | 本机后端，只读 | 不可用 |
| SSH 连接 | 对应远端后端 | 对应远端后端，只读 | 不可用 |

这里的本机后端指应用启动时选定的后端。Windows 默认启动随包附带的原生后端。
显式使用 `Start-EnvTools.ps1 -UseWsl` 会把主后端放到指定发行版，需先在那里编译同版本的 Rust 后端。
单纯查看 WSL 日志不需要这样启动。

组件管理的安装目标与用量页选择分开。Windows 可以在本机与可管理的 WSL 发行版间切换，原生 Linux 直接管理本机。
在组件页用主机、端口、用户名登记 SSH 目标，远端应当支持非交互密钥登录。不同端口和用户各自建立连接。
汇总不会自动包含 SSH 主机。切换目标时，上一目标尚未返回的额度查询会作废。

## 凭证

v0.7.39 起，Kimi Code、OpenAI Codex、GLM / BigModel、DeepSeek 均支持多账号。
各供应商 在 `~/.config/ai-usage-monitor/` 下分别使用 `<provider>-accounts.json`
保存账号和 active（Codex 仍为 `codex-accounts.json`），互不影响。默认账号沿用
原有的 `~/.kimi-code`、`~/.codex`、`~/.glm`、`~/.deepseek`；额外 profile 为
`<provider>-accounts/<id>`，其中 Codex 保存 `auth.json`，Kimi 保存
`credentials/kimi-code.json`（可选 `kimi-web.json`），GLM/DeepSeek 保存
`credentials.json`。环境变量中的 Key 和完整凭证路径覆盖只作用于默认账号。

所有账号都可新增、重命名、使用和移除，默认账号还可恢复；操作只改变注册状态，
不删除凭证或会员配置。移除当前 Codex 账号需要先有可用的回退账号。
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
ChatGPT 订阅窗口，卡片直接说明，不显示 0% 或无限额度。有旧登录文件时，切换前在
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

  之后后端会用官网接口自动刷新该凭证（写回同文件），无需重复复制；
  网页端退出登录后需重新授权。可用 `KIMI_WEB_CREDENTIALS_PATH` 指定其他路径，`KIMI_WEB_SUBSCRIPTION_URL` /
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
  应用先校验目标登录文件并核对写入结果，随后保存活动账号。未登录、同步目录写入失败、
  默认凭证缺失等情况会报错。请先在对应账号下完成登录，再重新切换。
  Windows 和 WSL 间仅同步在设置中明确选择的用户目录。同步会复制登录文件，
  选择前请核对目标用户和路径。未选用户的登录状态保持不变。
- DeepSeek：使用 API Key（platform.deepseek.com 的 API keys 页面生成，与
  `/usage` 网页看到的余额是同一套账户数据）。可在设置页录入，默认账号也可使用以下配置：
  1. 环境变量 `DEEPSEEK_API_KEY`；
  2. 凭证文件 `~/.deepseek/credentials.json`（`{"api_key": "..."}`，权限 0600），
     可用 `DEEPSEEK_CREDENTIALS_PATH` 指定其他路径。
  监控会查询 `GET /user/balance` 显示余额，并按「相邻两次采集的余额净减少量」
  累计本地消费（充值/赠送造成的负增量不计）。起始日写在
  `~/.cache/ai-usage-monitor/deepseek-spend.json.started`，只创建一次；状态文件
  损坏时自动回退 `.bak`，起始日不会退回当天（v0.8.1 修复了该漂移）。
  可用 `DEEPSEEK_USE_PROXY`（默认走系统代理）与 `DEEPSEEK_TIMEOUT`（默认 30 秒）
  调整请求行为，用 `DEEPSEEK_BALANCE_URL` 覆盖接口地址。
- GLM（智谱 BigModel）：面向 **GLM Coding Plan** 订阅用户，使用 BigModel 平台的
  API Key 查询 Coding Plan 的套餐配额，与开放平台 API 余额无关。
  配置方式（按优先级）：
  1. 环境变量 `GLM_API_KEY`（也兼容 `ZHIPU_API_KEY` 和
     `ZHIPUAI_API_KEY`）；
  2. 凭证文件 `~/.glm/credentials.json`（`{"api_key": "..."}`，权限 0600），
     可用 `GLM_CREDENTIALS_PATH` 指定其他路径。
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

每个模型都可以显示会员到期时间（终止日期和剩余时长）。配置写入 `~/.config/ai-usage-monitor/config.json`，可在 Electron **智能体**
设置页按厂商和账号分别管理（购买/续费日期 + 时长月数，留空即隐藏），也可直接
编辑文件。默认账号使用 `kimi` / `openai` / `glm` / `deepseek` 小节，额外账号
使用对应的 `<前缀>:<账号ID>`；Codex 的前缀固定为 `openai`，例如 `openai:work`。
每行包含 `membership_purchased_at`（无时区按本机时区解释）与
`membership_duration_months`（默认 1 个月）。旧配置继续属于默认账号，不会复制
或继承到其它账号。各账号独立保存，移除注册项不会删除会员配置或凭证。

Kimi（需网页凭证）与 GLM 未手动配置时会自动使用各自账号订阅接口返回的周期
终止/续费日期；Codex 与 DeepSeek 无法自动取得时在对应账号行手动填写。也可通过环境变量 `AI_USAGE_CONFIG_PATH` 使用其他配置文件。

## 会话来源和 Token 统计

Agent 代表产生会话的客户端。模型列描述实际模型。计入某个订阅账号还需要可核对的供应商和账号证据。
例如 Kimi Code 调用 Kimi、GLM、DeepSeek 的三次请求会同时出现在 Kimi 筛选结果中。
日志的来源目录与原生会话 ID 共同区分不同环境，Codex 保留完整标识。Mira、T3 Code 和
Orca 的辅助信息按相应用户目录读取，缺少辅助信息时使用日志中的项目线索。

Kimi Code 主要读取 `~/.kimi-code/sessions/**/wire.jsonl`。Codex 的默认目录为 `~/.codex`。
Windows 汇总 WSL 数据时也会寻找受管的命名账号目录。新日志按完整行读取，
尚未写完的行会等下一次追加。ZCode 数据库里先写入、稍后完成的请求会保留待查标记。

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
- 统计范围可选全部、7 天、30 天、90 天、365 天或自定义日期。数据每 5 分钟自动重扫，
  也可点击刷新按钮立即重扫。日志位置按来源缓存在 `scan-cache-<scope>.json`。
  增量读取只处理新增的完整行，文件被替换、截断或连续性校验失败时会重新读取。
  Kimi Code 数据根目录可用 `KIMI_CODE_HOME` 环境变量覆盖。
- 全量模式同时以紧凑卡片展示各套餐配额（与用量看板同源），含 5h/周/月窗口
  进度、重置倒计时与会员到期时间。

Pi 使用 `openai-codex`、`kimi-code` 等供应商时，只在原始记录能证明所属账号时计入对应账号。
账号不明的请求仍参与客户端用量统计，不按今天选中的账号重分配。切换账号后重扫同一批日志不会因此改写原归属。

## 周窗口和手动重置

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

周历史读取近期记录和归档，按选择的日期范围显示。供应商离线时，已归档的账号仍可选。
来源读取失败、账号无法判定、采样未能写入时应优先检查提示。DeepSeek 图展示余额变化估算，
只覆盖筛选范围内的日期，不能代替服务商账单。

手动重置会消耗对应账号的可用次数。操作前请在本机或汇总视图核对机器、账号和窗口。
配额自动重置倒计时与手动重置次数分别显示。

Codex 和 GLM 的重置机会到期信息会按登录账号分别缓存在
`~/.cache/ai-usage-monitor/reset-expiry/`，应用重启后仍可恢复。接口漏回日期时
沿用已知且未过期的日期，新日期会更新缓存；次数变化、明确用完或重置成功时
清理对应旧记录。GLM 状态查询失败时仍可查看缓存日期，待查询恢复后再提供重置操作。
鼠标悬停或点击重置次数文字可查看逐项到期时间浮层，支持明暗主题及键盘焦点，鼠标保持默认样式。
浮层内常驻重置按钮，不受当前用量限制；机会耗尽或数据为缓存时保留入口并禁用。
外层快捷按钮在对应窗口已使用 **80%** 时出现；GLM 的 5h / 7d 分别判断。
确认重置后立即关闭确认框，右侧显示对应账号和窗口的持续状态，完成后在原通知中显示结果。
主窗口与悬浮看板均支持 **F5** 刷新配额和会话分析，不重载页面；连续按键不会重复发起在途刷新。

## 刷新和故障排查

- 共享同一轮配额采集，后台定时刷新通常每 60 秒触发一次。各供应商单独报告错误。
- 未出现新会话时，先核对目标、日期和客户端筛选，再检查对应用户目录的访问权限。
- 看到过期提示时可重试。缺少有效样本的历史区间会留空。多个设备同时消耗同一订阅可能降低估算可信度。
- Codex 登录失效时，在指定账号下重新授权。已运行的进程需要重启才能使用新选择。请勿把密钥或完整登录文件贴入日志和工单。
- 在组件页查看安装目标、版本、升级输出和退出结果。多个任务可按标签分别查看和取消。
  组件脚本完整记录位于对应组件的 `log/setup.log`。

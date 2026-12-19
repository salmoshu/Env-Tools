//! 会话用量分析引擎（v0.4.0 起原生实现，口径与原 Python 实现的
//! --analytics 完全一致）。
//!
//! 扫描 Kimi Code / Kimi Work（sessions/**/wire.jsonl 的 turn 级
//! usage.record）与 Codex CLI（~/.codex/sessions/**/rollout-*.jsonl 的
//! token_count 事件，取 last_token_usage 单轮增量），GLM / DeepSeek 以自定义
//! 模型接入其它 CLI，按模型名归因。与 Python 版的差异只在性能形态：解析
//! 位置（offset）保留在本进程内存中，作为常驻服务重复请求只读取新增字节。

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Datelike, Local, TimeZone, Timelike};

mod daily;
pub(crate) mod launchers;
pub use daily::{Page, Period};
pub(crate) use launchers::{is_generic_work_dir, launcher_sessions, LauncherSessions};

pub const RECORD_RETENTION_DAYS: i64 = 400;
pub const SESSION_CAP: usize = 500;
pub const AGENTS: [&str; 10] = [
    "all", "kimi", "kimi-work", "codex", "glm", "deepseek", "omp", "zcode", "dsh", "pi",
];
/// 速率卡全屏"活跃明细"窗口：近 1 天（15m/60m 速率 KPI 仍按各自短窗计算）
pub const ACTIVE_WINDOW_SECS: i64 = 86_400;
const LIVE_DISCOVERY_PERIOD: Duration = Duration::from_secs(15);
const LIVE_LOOKBACK_SECS: i64 = 2 * ACTIVE_WINDOW_SECS;
const LIVE_INITIAL_TAIL_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum Source {
    Kimi,
    /// Kimi Work（内嵌 Kimi Code 内核的 sessions/**/wire.jsonl）
    KimiWork,
    Codex,
    /// ZCode（~/.zcode/cli/db/db.sqlite 的 model_usage，模型经 BigModel/GLM）
    ZCode,
    /// OMP Coding Agent（~/.omp/agent/sessions/**.jsonl 的 assistant 消息
    /// usage 记录；底层模型任意，统一归 omp agent）
    Omp,
    /// DeepSeek Harness（$DSH_HOME 或 ~/.dsh 下 sessions/**/session.v*.jsonl[.zstd]
    /// 的 assistant/message usage 记录；底层模型任意，统一归 dsh agent）
    Dsh,
    /// Pi Coding Agent JSONL sessions.
    Pi,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct TurnRecord {
    pub ts: i64,
    pub model: String,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_creation: i64,
    pub sid: String,
    /// 请求级配额账号；空值回退到文件级 home 归因。
    #[serde(default)]
    pub quota_account: Option<String>,
    /// 该次请求的纯生成时长（秒）。ZCode（SQLite duration−TTFT）与
    /// kimi（usage.record − llm.request）逐请求可得；codex 由
    /// token_usage_record 与边界事件（工具产出/用户消息/上一响应完成）
    /// 的时间差推导，含 TTFT/prefill。其余来源为 0（回退吞吐口径）。
    pub gen_seconds: f64,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct FileState {
    /// 已解析到的字节位置；-1 表示文件已消失（记录保留，避免历史缩水）。
    /// zcode 数据源（SQLite）下语义为 model_usage 的 rowid 水位
    pub offset: i64,
    pub records: Vec<TurnRecord>,
    pub source: Source,
    /// codex：session_id → 工作目录（rollout 一文件一会话）
    pub cwds: HashMap<String, String>,
    /// kimi：待配对的 llm.request 起始时刻（毫秒，0 = 无）。usage.record
    /// 到达时与之相减得到该次请求时长，实现 TPOT 口径的生成速度。
    /// 不落盘：跨进程复用半截配对起点没有意义
    #[serde(skip)]
    pub pending_llm_ms: i64,
    /// codex：生成时段起点（毫秒，0 = 无）。边界事件（task_started/
    /// 工具产出/用户消息/上一条 token_usage_record）推进；下一条
    /// token_usage_record 与之相减得该次响应时长。不落盘，理由同上
    #[serde(skip)]
    pub codex_boundary_ms: i64,
    /// codex：token_usage_record 算出的本响应生成时长，待赠给紧随其后
    /// 的 token_count 记录（该记录承载 usage 展示）。不落盘
    #[serde(skip)]
    pub pending_span_secs: f64,
    /// 速率流已采纳的 usage 事件，避免随后的兼容 token_count 再记一笔。
    #[serde(skip)]
    live_usage: Option<(i64, [i64; 4])>,
    /// codex：当前模型，跨增量批次携带。token_count 行自身不带模型名，
    /// 模型只出现在 turn_context / thread_settings_applied / world_state
    /// 行；增量段内没遇到这些行时沿用上次值，否则该段记录全部落成
    /// (unknown)。随扫描缓存落盘，进程重启续扫也不断档
    #[serde(default)]
    pub current_model: String,
    /// 配额估算按账号隔离；旧缓存无请求级账号时回退到文件级归因。
    #[serde(default)]
    pub quota_account: String,
}

/// 进程内增量状态：跨请求累积，重复调用只读取各文件新增字节。
#[derive(Default)]
pub struct AnalyticsState {
    history: daily::History,
    recent_only: bool,
    retry_save: bool,
    pub files: HashMap<String, FileState>,
    /// kimi session_index.jsonl：session_id → 工作目录（每次扫描重新读取）
    pub session_index: HashMap<String, String>,
    session_labels: HashMap<String, String>,
    launchers: LauncherSessions,
    scanned: bool,
    /// 上次扫描的秒级时间戳：节流窗内跳过重扫（WSL/聚合走 9P，全量 stat 20s+）；
    /// /api/cache-clear 置 0 以强制重扫
    pub last_scan_secs: i64,
    live_discovered_at: Option<Instant>,
}

/// 磁盘持久化的增量扫描缓存：跨进程存活，避免每次启动全量冷扫
///（本机数秒、WSL 9P 数十秒）。按 scope 各一份 JSON；原子写
///（tmp+rename）；损坏/版本不符时回退全量冷扫，不会更糟。
#[derive(serde::Serialize)]
struct ScanCacheRef<'a> {
    version: u32,
    files: &'a HashMap<String, FileState>,
}

#[derive(serde::Deserialize)]
struct ScanCache {
    version: u32,
    files: HashMap<String, FileState>,
}

// v2：codex TPOT——gen_seconds 需要 token_usage_record 全量回填，
// 旧缓存（v1）里 codex 记录 gen_seconds 恒为 0，触发一次冷扫重建
// v3：codex 模型跨批次持久化——旧缓存里增量段记录 model 恒为
// "(unknown)"（token_count 行不带模型），触发一次冷扫重建历史
// v4：kimi 新事件体系（k3.1+）TPOT 配对——llm.request 消失，改由
// step.begin 配对；旧缓存里新版会话 gen_seconds 恒为 0（gen_rate=null
// 回退墙钟口径），触发一次冷扫重建
// v5：请求级配额账号归因，旧文件级 default/OMP 数据需重扫。
// v6：新增 DeepSeek Harness（dsh）会话源，旧缓存缺该来源。
const SCAN_CACHE_VERSION: u32 = 6;

impl AnalyticsState {
    pub fn set_launcher_sessions(&mut self, sessions: LauncherSessions) {
        self.launchers = sessions;
    }

    /// Quota engines use a separate scan cache for recent reset windows.
    /// Do not rebuild or persist duplicate daily indexes for these scopes.
    pub fn hydrate_quota_once(&mut self, path: &Path) {
        self.recent_only = true;
        self.hydrate_once(path);
    }

    /// 首轮扫描前从磁盘水合增量缓存（只生效一次）。水合后首轮扫描照常跑：
    /// 文件消失置 offset=-1 保留历史、截断检测（size < offset）丢弃重扫、
    /// 未变文件读 0 字节——语义与纯内存增量完全一致。
    pub fn hydrate_once(&mut self, path: &Path) {
        if self.scanned {
            return;
        }
        if !self.recent_only {
            self.history = daily::History::load(path);
        }
        let Ok(text) = std::fs::read_to_string(path) else {
            return;
        };
        let Ok(cache) = serde_json::from_str::<ScanCache>(&text) else {
            return;
        };
        if cache.version != SCAN_CACHE_VERSION {
            return;
        }
        self.files = cache.files;
    }

    /// 落盘（tmp + rename 原子替换；失败静默，下轮扫描再试）。
    pub fn save_cache(&mut self, path: &Path) {
        use std::io::Write;
        self.retry_save = true;
        let Some(dir) = path.parent() else { return };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        // Commit rollups first. If the two files get out of sync, the next
        // scan detects the differing source offsets and replays that log.
        if !self.recent_only {
            if let Err(err) = self.history.save(path) {
                eprintln!("[analytics] daily history write failed: {err}");
                return;
            }
        }
        let cache = ScanCacheRef {
            version: SCAN_CACHE_VERSION,
            files: &self.files,
        };
        let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
        let Ok(mut writer) = std::fs::File::create(&tmp).map(std::io::BufWriter::new) else {
            return;
        };
        if serde_json::to_writer(&mut writer, &cache).is_err() || writer.flush().is_err() {
            drop(writer);
            let _ = std::fs::remove_file(&tmp);
            return;
        }
        drop(writer);
        self.retry_save = std::fs::rename(&tmp, path).is_err();
    }

    /// 滚动窗口 token 汇总（额度估算用）：cutoff_ts（秒）起的
    /// input+output+cache_read+cache_creation 总量，按配额厂商归因
    ///（见 quota_provider_of）。
    pub fn rolling_quota_tokens(&self, provider: &str, cutoff_ts: i64) -> i64 {
        self.rolling_quota_tokens_for_account(provider, cutoff_ts, i64::MAX, "")
    }

    /// account_id 非空时只汇总该账号的请求级增量；空值供全账号分析使用。
    /// end_ts 与配额快照对齐，避免把快照之后的新请求算进旧百分比。
    pub fn rolling_quota_tokens_for_account(
        &self,
        provider: &str,
        cutoff_ts: i64,
        end_ts: i64,
        account_id: &str,
    ) -> i64 {
        let mut total: i64 = 0;
        for state in self.files.values() {
            for record in &state.records {
                if !account_id.is_empty() {
                    let record_account = record.quota_account.as_deref().unwrap_or(state.quota_account.as_str());
                    if record_account != account_id {
                        continue;
                    }
                }
                if record.ts < cutoff_ts || record.ts > end_ts {
                    continue;
                }
                if quota_provider_of(state.source, &record.model) == Some(provider) {
                    total +=
                        record.input + record.output + record.cache_read + record.cache_creation;
                }
            }
        }
        total
    }
}

fn normalize_ts(value: i64) -> Option<i64> {
    // 毫秒时间戳按秒解释；2000~2200 年之外的视为脏数据
    let value = if value > 100_000_000_000 {
        value / 1000
    } else {
        value
    };
    if !(946_684_800..=7_258_118_400).contains(&value) {
        return None;
    }
    Some(value)
}

fn count_field(usage: &serde_json::Value, key: &str) -> i64 {
    match usage.get(key).and_then(|v| v.as_f64()) {
        Some(v) if v > 0.0 => v as i64,
        _ => 0,
    }
}

pub(crate) fn parse_kimi_line(line: &str) -> Option<TurnRecord> {
    parse_kimi_line_with_pending(line, 0)
}

/// pending_llm_start_ms：同文件内最近一个 llm.request 的起始毫秒；
/// 与 usage.record 的 time 相减即该次请求时长（含 TTFT/prefill）。
pub(crate) fn parse_kimi_line_with_pending(
    line: &str,
    pending_llm_start_ms: i64,
) -> Option<TurnRecord> {
    if !line.contains("\"usage.record\"") {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    if rec.get("type")?.as_str()? != "usage.record" {
        return None;
    }
    if rec.get("usageScope")?.as_str()? != "turn" {
        return None;
    }
    let raw_time_ms = rec.get("time")?.as_f64()? as i64;
    let ts = normalize_ts(raw_time_ms)?;
    // 借用而非克隆：usage 缺失/非对象按空对象计
    let empty = serde_json::Value::Object(serde_json::Map::new());
    let usage = rec.get("usage").filter(|u| u.is_object()).unwrap_or(&empty);
    Some(TurnRecord {
        ts,
        model: rec
            .get("model")
            .and_then(|m| m.as_str())
            .filter(|m| !m.is_empty())
            .unwrap_or("(unknown)")
            .to_string(),
        input: count_field(&usage, "inputOther"),
        output: count_field(&usage, "output"),
        cache_read: count_field(&usage, "inputCacheRead"),
        cache_creation: count_field(&usage, "inputCacheCreation"),
        sid: String::new(), // 由调用方填文件级会话标识
        quota_account: None,
        // 请求时长 = usage.record 时刻 − llm.request 起始时刻（毫秒差）
        gen_seconds: if pending_llm_start_ms > 0 && raw_time_ms > pending_llm_start_ms {
            (raw_time_ms - pending_llm_start_ms) as f64 / 1000.0
        } else {
            0.0
        },
    })
}

fn json_string_after(line: &str, needle: &str) -> Option<String> {
    let start = line.find(needle)? + needle.len();
    let rest = line[start..].trim_start().strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

fn codex_timestamp(line: &str) -> Option<i64> {
    let raw = json_string_after(line, "\"timestamp\":")?;
    let dt = DateTime::parse_from_rfc3339(&raw).ok()?;
    Some(dt.timestamp())
}

fn codex_model(line: &str) -> Option<String> {
    json_string_after(line, "\"model\":")
}

/// rollout 时间戳 → 毫秒。生成时段的量级是秒级、span 精度要毫秒，
/// 不能复用秒级的 codex_timestamp
fn codex_timestamp_ms(line: &str) -> Option<i64> {
    let raw = json_string_after(line, "\"timestamp\":")?;
    let dt = DateTime::parse_from_rfc3339(&raw).ok()?;
    Some(dt.timestamp_millis())
}

/// 单次响应生成时长的合理上限（秒）：超过即视为边界追踪失配
/// （如续跑会话里跨天的大段空闲被误计入），丢弃该段
const CODEX_SPAN_MAX_SECS: f64 = 3600.0;

/// token_usage_record 行 → (本响应输出 token, 生成时长秒)。
/// 时长 = 本行时间戳 − boundary_ms（最近一次边界事件）。
/// boundary_ms 为 0（跨进程半截配对）或差值超上限时返回 0.0
pub(crate) fn parse_codex_usage_record(line: &str, boundary_ms: i64) -> Option<(i64, f64)> {
    let (usage, _, span) = codex_usage_sample(line, boundary_ms)?;
    Some((count_field(&usage, "output_tokens"), span))
}

fn codex_usage_sample(line: &str, boundary_ms: i64) -> Option<(serde_json::Value, i64, f64)> {
    if !line.contains("\"token_usage_record\"") {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    if rec.get("type")?.as_str()? != "token_usage_record" {
        return None;
    }
    let ts_ms = codex_timestamp_ms(line)?;
    let usage = rec.get("payload")?.get("usage")?.as_object()?;
    let span = if boundary_ms > 0 && ts_ms > boundary_ms {
        (ts_ms - boundary_ms) as f64 / 1000.0
    } else {
        0.0
    };
    let span = if span > CODEX_SPAN_MAX_SECS { 0.0 } else { span };
    Some((serde_json::Value::Object(usage.clone()), ts_ms, span))
}

/// 边界事件识别：task_started / response_item 中的工具产出
/// （*_call_output 等）/ 用户消息——它们标记下一次模型请求的起点。
/// 返回该行的毫秒时间戳；非边界行返回 None
pub(crate) fn codex_boundary_event(line: &str) -> Option<i64> {
    if !(line.contains("\"task_started\"") || line.contains("\"response_item\"")) {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    let top = rec.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let payload = rec.get("payload")?;
    let kind = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let boundary = top == "event_msg" && kind == "task_started"
        || top == "response_item"
            && (kind.ends_with("_output")
                || kind == "message" && payload.get("role").and_then(|v| v.as_str()) == Some("user"));
    if boundary {
        codex_timestamp_ms(line)
    } else {
        None
    }
}

pub(crate) fn parse_codex_token_line(line: &str, model: &str, sid: &str) -> Option<TurnRecord> {
    if !line.contains("\"token_count\"") {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    let payload = rec.get("payload")?;
    if payload.get("type")?.as_str()? != "token_count" {
        return None;
    }
    let usage = payload.get("info")?.get("last_token_usage")?;
    if !usage.is_object() {
        return None;
    }
    let ts = codex_timestamp(line)?;
    Some(codex_turn(usage, ts, model, sid))
}

fn codex_turn(usage: &serde_json::Value, ts: i64, model: &str, sid: &str) -> TurnRecord {
    let cached = count_field(usage, "cached_input_tokens");
    let input_total = count_field(usage, "input_tokens");
    TurnRecord {
        ts,
        model: if model.is_empty() {
            "(unknown)".into()
        } else {
            model.to_string()
        },
        input: (input_total - cached).max(0),
        output: count_field(usage, "output_tokens"),
        cache_read: cached,
        cache_creation: count_field(usage, "cache_write_input_tokens"),
        sid: sid.to_string(),
        quota_account: None,
        gen_seconds: 0.0,
    }
}

fn usage_fingerprint(record: &TurnRecord) -> [i64; 4] {
    [record.input, record.output, record.cache_read, record.cache_creation]
}

pub(crate) fn parse_codex_meta_cwd(line: &str) -> Option<String> {
    if !line.contains("\"session_meta\"") {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    let payload = rec.get("payload")?;
    // 两种实际存在的格式：CLI 新版 payload.type == "session_meta"；
    // CLI 旧版 / Zed 写的是顶层 type == "session_meta"，cwd 直接在 payload 里
    let is_meta = rec.get("type").and_then(|v| v.as_str()) == Some("session_meta")
        || payload.get("type").and_then(|v| v.as_str()) == Some("session_meta");
    if !is_meta {
        return None;
    }
    let cwd = payload
        .get("cwd")
        .or_else(|| rec.get("cwd"))
        .and_then(|v| v.as_str())?;
    if cwd.is_empty() {
        return None;
    }
    Some(cwd.to_string())
}

// --- OMP Coding Agent（~/.omp/agent/sessions/**.jsonl）-----------------------
// 每会话一个 JSONL：session 行给 id+cwd；assistant message 行自带完整
// usage（input/output/cacheRead/cacheWrite）+ duration（毫秒，TPOT 口径
// 直接可得，比 kimi/codex 的推导配对更精确）。

/// session 行 → 工作目录（文件级会话 ID 作 key，与 codex meta cwd 同法）
pub(crate) fn parse_omp_session_cwd(line: &str) -> Option<String> {
    if !line.contains("\"type\"") || !line.contains("\"cwd\"") {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    if rec.get("type")?.as_str()? != "session" {
        return None;
    }
    let cwd = rec.get("cwd")?.as_str()?;
    if cwd.is_empty() {
        return None;
    }
    Some(cwd.to_string())
}

fn pi_header(line: &str) -> Option<(String, String)> {
    if !line.contains("\"session\"") {
        return None;
    }
    let entry: serde_json::Value = serde_json::from_str(line).ok()?;
    if entry.get("type")?.as_str()? != "session" {
        return None;
    }
    let sid = entry.get("id")?.as_str()?.trim();
    if sid.is_empty() {
        return None;
    }
    let cwd = entry.get("cwd").and_then(|v| v.as_str()).unwrap_or_default();
    Some((sid.to_string(), cwd.to_string()))
}

/// OMP 与 Pi 的 assistant 消息共享 provider/model 与用量字段。
pub(crate) fn parse_omp_line(line: &str, sid: &str) -> Option<TurnRecord> {
    parse_agent_message(line, sid, Source::Omp)
}

fn parse_agent_message(line: &str, sid: &str, source: Source) -> Option<TurnRecord> {
    if !line.contains("\"usage\"") {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    let message = match rec.get("type")?.as_str()? {
        "message" => {
            let message = rec.get("message")?;
            let role = message.get("role")?.as_str()?;
            if role != "assistant" && !(source == Source::Pi && role == "toolResult") {
                return None;
            }
            if message.get("stopReason").and_then(|v| v.as_str()) == Some("pending") {
                return None;
            }
            message
        }
        "usage" if source == Source::Pi => &rec,
        _ => return None,
    };
    let usage = message.get("usage")?;
    if !usage.is_object() {
        return None;
    }
    // 时间戳：优先行级 ISO 8601，回退 message.completedAt 毫秒
    let ts = rec
        .get("timestamp")
        .and_then(|v| v.as_str())
        .and_then(|iso| chrono::DateTime::parse_from_rfc3339(iso).ok())
        .map(|dt| dt.timestamp())
        .or_else(|| {
            message
                .get("completedAt")
                .or_else(|| message.get("timestamp"))
                .and_then(|v| v.as_i64())
                .and_then(normalize_ts)
        })?;
    let model = message.get("model").and_then(|v| v.as_str()).unwrap_or("");
    let provider = message.get("provider").and_then(|v| v.as_str()).unwrap_or("");
    let model = if !model.is_empty() && !provider.is_empty() {
        format!("{provider}/{model}")
    } else if !model.is_empty() {
        model.to_string()
    } else {
        "(unknown)".into()
    };
    // duration（毫秒）→ 秒；超上限视为脏数据置 0（回退吞吐口径）
    let mut gen_seconds = message
        .get("duration")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0)
        / 1000.0;
    if !(0.0..=CODEX_SPAN_MAX_SECS).contains(&gen_seconds) {
        gen_seconds = 0.0;
    }
    let record = TurnRecord {
        ts,
        model,
        input: count_field(usage, "input"),
        output: count_field(usage, "output"),
        cache_read: count_field(usage, "cacheRead"),
        cache_creation: count_field(usage, "cacheWrite"),
        sid: sid.to_string(),
        quota_account: None,
        gen_seconds,
    };
    if source == Source::Pi && record.input + record.output + record.cache_read + record.cache_creation == 0 {
        return None;
    }
    Some(record)
}

// --- DeepSeek Harness（$DSH_HOME 或 ~/.dsh）---------------------------------
// 会话日志为 zstd 压缩的 JSONL（session.v4.jsonl.zstd，也可能是未压缩的
// .jsonl）。每个 assistant/message 带完整 usage：inputTokens 是未缓存输入，
// cacheReadTokens / cacheWriteTokens 单列，totalTokens 为四者之和。生成时长
// 取 stream 首个事件时间到消息完成时间（含 TTFT），与 Kimi/Codex 的请求
// 计时口径一致；没有 stream 时回退到 request/header 或 step/start。

#[derive(Default)]
struct DshFile {
    id: Option<String>,
    cwd: Option<String>,
    records: Vec<TurnRecord>,
}

/// DeepSeek Harness 会话日志文件名：session.v<版本>.jsonl，可选 .zstd。
fn dsh_log_name(name: &str) -> bool {
    let base = name.strip_suffix(".zstd").unwrap_or(name);
    base.starts_with("session.v") && base.ends_with(".jsonl")
}

fn dsh_session_id(path: &Path) -> String {
    path.parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

fn dsh_reader(path: &Path) -> Result<Box<dyn std::io::BufRead>, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("zstd")) {
        let decoder = zstd::stream::read::Decoder::new(std::io::BufReader::new(file))
            .map_err(|e| e.to_string())?;
        Ok(Box::new(std::io::BufReader::new(decoder)))
    } else {
        Ok(Box::new(std::io::BufReader::new(file)))
    }
}

fn json_ms(value: &serde_json::Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_f64().map(|v| v as i64))
}

fn dsh_stream_start(data: &serde_json::Value) -> Option<i64> {
    data.get("stream")?
        .as_array()?
        .iter()
        .filter_map(|item| item.get("time").and_then(json_ms))
        .filter(|time| *time > 0)
        .min()
}

fn parse_dsh_file(path: &Path) -> Result<DshFile, String> {
    let mut reader = dsh_reader(path)?;
    let mut out = DshFile::default();
    let mut fallback_sid = dsh_session_id(path);
    let mut provider = String::new();
    let mut current_model = String::new();
    let mut pending_ms = 0i64;
    let mut seen_ids = HashSet::new();
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if read == 0 {
            break;
        }
        let line = line.trim_end_matches(['\n', '\r']);
        if !line.contains("\"assistant/message\"")
            && !line.contains("\"model/selection\"")
            && !line.contains("\"request/header\"")
            && !line.contains("\"step/start\"")
            && !line.contains("\"type\":\"session\"")
        {
            continue;
        }
        let Ok(rec) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        match rec.get("type").and_then(|v| v.as_str()).unwrap_or("") {
            "session" => {
                if let Some(id) = rec.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    out.id = Some(id.to_string());
                }
                if let Some(cwd) = rec.get("cwd").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    out.cwd = Some(cwd.to_string());
                }
            }
            "model/selection" => {
                let data = rec.get("data");
                if let Some(p) = data.and_then(|d| d.get("provider")).and_then(|v| v.as_str()) {
                    provider = p.to_string();
                }
                if let Some(m) = data.and_then(|d| d.get("model")).and_then(|v| v.as_str()) {
                    current_model = m.to_string();
                }
            }
            "request/header" => {
                let config = rec.pointer("/data/header/config");
                if let Some(p) = config.and_then(|c| c.get("provider")).and_then(|v| v.as_str()) {
                    provider = p.to_string();
                }
                if let Some(m) = config.and_then(|c| c.get("model")).and_then(|v| v.as_str()) {
                    current_model = m.to_string();
                }
                pending_ms = rec.get("time").and_then(json_ms).unwrap_or(pending_ms);
            }
            "step/start" => {
                pending_ms = rec.get("time").and_then(json_ms).unwrap_or(pending_ms);
            }
            "assistant/message" => {
                let Some(data) = rec.get("data") else { continue };
                let Some(usage) = data.get("usage").filter(|u| u.is_object()) else { continue };
                let Some(raw_ts) = rec.get("time").and_then(json_ms) else { continue };
                let Some(ts) = normalize_ts(raw_ts) else { continue };
                if let Some(id) = data.pointer("/message/id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    if !seen_ids.insert(id.to_string()) {
                        continue;
                    }
                }
                let source = data.pointer("/message/source");
                let source_model = source.and_then(|s| s.get("model")).and_then(|v| v.as_str()).unwrap_or("");
                let source_provider = source.and_then(|s| s.get("provider")).and_then(|v| v.as_str()).unwrap_or("");
                let model_name = if !source_model.is_empty() { source_model } else { &current_model };
                let model_provider = if !source_provider.is_empty() { source_provider } else { &provider };
                let model = if !model_name.is_empty() && !model_provider.is_empty() {
                    format!("{model_provider}/{model_name}")
                } else if !model_name.is_empty() {
                    model_name.to_string()
                } else {
                    "(unknown)".to_string()
                };
                let start_ms = dsh_stream_start(data).or((pending_ms > 0).then_some(pending_ms));
                let mut gen_seconds = start_ms
                    .filter(|start| raw_ts > *start)
                    .map(|start| (raw_ts - start) as f64 / 1000.0)
                    .unwrap_or(0.0);
                if !(0.0..=CODEX_SPAN_MAX_SECS).contains(&gen_seconds) {
                    gen_seconds = 0.0;
                }
                out.records.push(TurnRecord {
                    ts,
                    model,
                    input: count_field(usage, "inputTokens"),
                    output: count_field(usage, "outputTokens"),
                    cache_read: count_field(usage, "cacheReadTokens"),
                    cache_creation: count_field(usage, "cacheWriteTokens"),
                    sid: fallback_sid.clone(),
                    quota_account: None,
                    gen_seconds,
                });
                pending_ms = 0;
            }
            _ => {}
        }
    }
    if let Some(id) = out.id.clone() {
        if id != fallback_sid {
            for record in &mut out.records {
                record.sid = id.clone();
            }
            fallback_sid = id;
        }
    }
    for record in &mut out.records {
        if record.sid.is_empty() {
            record.sid = fallback_sid.clone();
        }
    }
    Ok(out)
}

/// omp 会话文件名形如 2026-10-11T12-52-59-489Z_<uuid>.jsonl，
/// 取末段 uuid 作会话 ID（展示友好，同文件唯一）
fn omp_session_id(path: &Path) -> String {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    match stem.rsplit_once('_') {
        Some((_, uuid)) if !uuid.is_empty() => uuid.to_string(),
        _ => stem,
    }
}

fn kimi_session_id(path: &Path) -> String {
    for part in path.components().rev() {
        let name = part.as_os_str().to_string_lossy();
        if name.starts_with("session_") || name.starts_with("conv-") || name.starts_with("ctitle-") {
            return name.to_string();
        }
    }
    "(unknown)".into()
}

/// 会话"当前模型"只认主代理文件（agents/main/wire.jsonl）：子代理可能携带
/// 切换前的旧模型继续产出记录。codex/zcode 源无子代理概念，恒算主代理。
fn is_main_agent_file(path_key: &str, source: Source) -> bool {
    if !matches!(source, Source::Kimi | Source::KimiWork) {
        return true;
    }
    Path::new(path_key)
        .parent()
        .and_then(|p| p.file_name())
        .map(|name| name == "main")
        .unwrap_or(false)
}

fn codex_default_session_id(path: &Path) -> String {
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let tail = stem.rsplit('-').next().unwrap_or(&stem).to_string();
    format!("codex-{tail}")
}

fn wire_files(root: &Path, selector: impl Fn(&str) -> bool) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_unstable_by_key(|e| e.file_name());
        for entry in entries {
            if entry.file_type().is_ok_and(|ty| ty.is_dir()) {
                stack.push(entry.path());
            } else if selector(&entry.file_name().to_string_lossy()) {
                files.push(entry.path());
            }
        }
    }
    files
}

fn recent_modified(path: &Path, cutoff: i64) -> bool {
    path.metadata().and_then(|m| m.modified()).unwrap_or(SystemTime::UNIX_EPOCH)
        .duration_since(UNIX_EPOCH).is_ok_and(|age| age.as_secs() as i64 >= cutoff)
}

/// 只读现有日志末尾，不把一个运行数天的会话重新从头解析。
fn live_initial_offset(path: &Path) -> i64 {
    use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
    let Ok(mut file) = std::fs::File::open(path) else { return 0 };
    let start = file.metadata().map(|m| m.len().saturating_sub(LIVE_INITIAL_TAIL_BYTES)).unwrap_or(0);
    if start == 0 || file.seek(SeekFrom::Start(start)).is_err() {
        return 0;
    }
    let mut skip = Vec::new();
    let count = BufReader::new(file.take(LIVE_INITIAL_TAIL_BYTES)).read_until(b'\n', &mut skip).unwrap_or(0);
    (start + count as u64) as i64
}

fn live_log_context(path: &Path, source: Source) -> Option<(Option<String>, Option<String>, String)> {
    use std::io::{BufRead, BufReader, Read};
    if !matches!(source, Source::Codex | Source::Omp | Source::Pi) {
        return None;
    }
    let header = BufReader::new(std::fs::File::open(path).ok()?.take(128 * 1024));
    let mut cwd = None;
    let mut model = String::new();
    for line in header.lines().map_while(Result::ok) {
        if source == Source::Pi {
            let (id, cwd) = pi_header(&line)?;
            return Some((Some(id), Some(cwd), model));
        }
        if source == Source::Omp {
            cwd = parse_omp_session_cwd(&line);
            break;
        }
        if cwd.is_none() {
            cwd = parse_codex_meta_cwd(&line);
        }
        if let Some(next_model) = codex_model(&line) {
            model = next_model;
        }
    }
    Some((None, cwd, model))
}

/// 读取自 offset 起新增的完整行文本（末尾未换行的半截行留待下次）。
/// 返回 (文本, 新 offset, 是否截断重写)；无新增或读取失败时文本为空。
fn read_new_lines(path: &Path, offset: i64) -> (String, i64, bool) {
    use std::io::{Read, Seek, SeekFrom};
    let size = match std::fs::metadata(path) {
        Ok(m) => m.len() as i64,
        Err(_) => return (String::new(), offset, false),
    };
    let restarted = size < offset;
    let start = if restarted { 0 } else { offset };
    if size == start {
        return (String::new(), start, false);
    }
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return (String::new(), start, false),
    };
    if file.seek(SeekFrom::Start(start as u64)).is_err() {
        return (String::new(), start, false);
    }
    let mut data = Vec::new();
    if file.read_to_end(&mut data).is_err() {
        return (String::new(), start, false);
    }
    match data.iter().rposition(|b| *b == b'\n') {
        Some(last) => (
            String::from_utf8_lossy(&data[..last]).into_owned(),
            start + last as i64 + 1,
            restarted,
        ),
        None => (String::new(), start, false),
    }
}

fn load_session_index(kimi_home: &Path) -> HashMap<String, String> {
    let mut index = HashMap::new();
    if let Ok(text) = std::fs::read_to_string(kimi_home.join("session_index.jsonl")) {
        for line in text.lines() {
            if line.trim().is_empty() {
                continue;
            }
            if let Ok(rec) = serde_json::from_str::<serde_json::Value>(line) {
                if let (Some(sid), Some(wd)) = (
                    rec.get("sessionId").and_then(|v| v.as_str()),
                    rec.get("workDir").and_then(|v| v.as_str()),
                ) {
                    if !wd.trim().is_empty() && wd != "(unknown)" {
                        index.insert(sid.to_string(), wd.to_string());
                    }
                }
            }
        }
    }
    index
}

fn date_string(moment: DateTime<Local>) -> String {
    moment.format("%Y-%m-%d").to_string()
}

/// 扫描 ZCode 用量库：把 db.sqlite（含 -wal/-shm）复制到临时目录后只读打开，
/// 返回 (新 rowid 水位, session_id → 项目目录, 新增记录)。rowid 单调递增，
/// 作为增量水位比 TEXT 主键 id 可靠。任何失败都让水位保持不变，下次重扫。
fn scan_zcode_db(
    db_path: &Path,
    watermark: i64,
) -> Result<(i64, Vec<(String, String)>, Vec<TurnRecord>), String> {
    use rusqlite::OpenFlags;
    use std::sync::atomic::{AtomicU64, Ordering};

    let temp_dir = std::env::temp_dir().join("env-tools-zcode-scan");
    std::fs::create_dir_all(&temp_dir).map_err(|err| err.to_string())?;
    // Live, chart, and quota workers can read the same database concurrently.
    // Separate copies also prevent an old -wal/-shm from leaking into a new scan.
    struct Snapshot(PathBuf);
    impl Drop for Snapshot {
        fn drop(&mut self) {
            for name in ["db.sqlite", "db.sqlite-wal", "db.sqlite-shm", "db.sqlite-journal"] {
                let _ = std::fs::remove_file(self.0.join(name));
            }
            let _ = std::fs::remove_dir(&self.0);
        }
    }
    static NEXT_SNAPSHOT: AtomicU64 = AtomicU64::new(0);
    let seq = NEXT_SNAPSHOT.fetch_add(1, Ordering::Relaxed);
    let clock = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let work = temp_dir.join(format!("db-{}-{clock:x}-{seq:x}", std::process::id()));
    std::fs::create_dir(&work).map_err(|err| err.to_string())?;
    let snapshot = Snapshot(work);
    let copy_path = snapshot.0.join("db.sqlite");
    std::fs::copy(db_path, &copy_path).map_err(|err| err.to_string())?;
    for extra in ["-wal", "-shm"] {
        let from = PathBuf::from(format!("{}{}", db_path.display(), extra));
        if from.is_file() {
            let _ = std::fs::copy(&from, snapshot.0.join(format!("db.sqlite{extra}")));
        }
    }
    let conn = rusqlite::Connection::open_with_flags(&copy_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|err| err.to_string())?;

    let mut cwds: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT id, directory FROM session WHERE directory IS NOT NULL AND directory != ''",
            )
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|err| err.to_string())?;
        for row in rows {
            if let Ok((sid, dir)) = row {
                cwds.push((sid, dir));
            }
        }
    }

    let mut records: Vec<TurnRecord> = Vec::new();
    let mut new_watermark = watermark;
    {
        let mut stmt = conn
            .prepare(
                "SELECT rowid, session_id, model_id, completed_at, \
                 input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, \
                 duration_ms, time_to_first_token_ms \
                 FROM model_usage WHERE rowid > ?1 AND completed_at IS NOT NULL ORDER BY rowid",
            )
            .map_err(|err| err.to_string())?;
        let rows = stmt
            .query_map([watermark], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, Option<i64>>(8)?,
                    row.get::<_, Option<i64>>(9)?,
                ))
            })
            .map_err(|err| err.to_string())?;
        for row in rows {
            let (
                rowid,
                sid,
                model,
                completed_ms,
                input,
                output,
                cache_read,
                cache_creation,
                duration_ms,
                ttft_ms,
            ) = row.map_err(|err| err.to_string())?;
            let gen_ms = duration_ms
                .zip(ttft_ms)
                .map(|(d, t)| (d - t).max(0))
                .unwrap_or(0) as f64;
            records.push(TurnRecord {
                ts: completed_ms,
                model,
                input: input.max(0),
                output: output.max(0),
                cache_read: cache_read.max(0),
                cache_creation: cache_creation.max(0),
                sid,
                quota_account: None,
                gen_seconds: gen_ms / 1000.0,
            });
            if rowid > new_watermark {
                new_watermark = rowid;
            }
        }
    }
    Ok((new_watermark, cwds, records))
}

/// 路径规范化：统一分隔符、小写盘符；Windows 直读的 WSL UNC
/// （\\wsl.localhost\<distro>\home\u\X）映射为 WSL 内形态（/home/u/X），
/// 盘符路径 D:\a\b 映射为 /mnt-d/a/b——同一物理目录无论从哪一侧访问，
/// 都落在同一路径键上，跨源汇总不再产生重复项目条目。
fn normalize_work_dir(work_dir: &str) -> String {
    let text = work_dir.trim().replace('\\', "/");
    if text.is_empty() {
        return text;
    }
    let lower = text.to_lowercase();
    // WSL UNC：//wsl.localhost/<distro>/home/<user>/... → /home/<user>/...
    for prefix in ["//wsl.localhost/", "//wsl$/"] {
        if lower.starts_with(prefix) {
            let rest = &text[prefix.len()..];
            if let Some(idx) = rest.find('/') {
                return format!("/{}", &rest[idx + 1..]);
            }
        }
    }
    // 盘符路径：D:/a/b → /mnt-d/a/b（Windows 与 WSL /mnt/d 两侧统一）
    let bytes = text.as_bytes();
    if text.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        let drive = (bytes[0] as char).to_ascii_lowercase();
        let rest = &text[2..];
        return format!("/mnt/{}{}", drive, rest);
    }
    text
}

fn project_name(work_dir: &str) -> String {
    if work_dir.is_empty() || work_dir == "(unknown)" {
        return "(unknown)".into();
    }
    let trimmed = work_dir.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(work_dir)
        .to_string()
}

fn session_project_name(work_dir: &str, label: Option<&str>) -> String {
    if !is_generic_work_dir(work_dir) {
        return project_name(work_dir);
    }
    if let Some(label) = label.filter(|label| !label.is_empty()) {
        return label.to_string();
    }
    launchers::launcher_for_dir(work_dir).unwrap_or("(unknown)").into()
}

fn session_work_dir<'a>(log_dir: Option<&'a String>, indexed_dir: Option<&'a String>) -> &'a str {
    let log_dir = log_dir.map(String::as_str);
    let indexed_dir = indexed_dir.map(String::as_str);
    log_dir.filter(|dir| !is_generic_work_dir(dir))
        .or(indexed_dir)
        .or(log_dir)
        .filter(|dir| !dir.trim().is_empty())
        .unwrap_or("(unknown)")
}

/// 会话所属的 CLI 身份（区别于按模型名的计费归因）：速率卡与会话列表的
/// "agent/model" 标签以它为准。自定义模型名可能带 deepseek/ 等前缀，
/// 按模型归因子会把 Kimi Code 的会话显示成别家 agent。
pub fn cli_of(source: Source) -> &'static str {
    match source {
        Source::Kimi => "kimi",
        Source::KimiWork => "kimi-work",
        Source::Codex => "codex",
        Source::ZCode => "zcode",
        Source::Omp => "omp",
        Source::Dsh => "dsh",
        Source::Pi => "pi",
    }
}

#[derive(Default, serde::Serialize)]
struct WeeklyTokens {
    total: i64,
    peak5h: i64,
}

#[derive(Default, serde::Serialize)]
struct WeeklyProvider<'a> {
    #[serde(flatten)]
    observed: WeeklyTokens,
    accounts: HashMap<&'a str, WeeklyTokens>,
}

#[derive(Default)]
struct RollingFiveHours {
    points: VecDeque<(i64, i64)>,
    sum: i64,
}

impl RollingFiveHours {
    fn push(&mut self, at: i64, tokens: i64) -> i64 {
        while self.points.front().is_some_and(|(ts, _)| *ts <= at - 18000) {
            self.sum -= self.points.pop_front().unwrap().1;
        }
        self.points.push_back((at, tokens));
        self.sum += tokens;
        self.sum
    }
}

type QuotaEvent<'a> = (i64, &'static str, &'a str, i64);

/// Calendar-week observed totals plus a true 5h sliding peak, attributed to the
/// week where the window ends. A peak may include requests just before Monday.
pub(crate) fn build_weekly_quota<'a>(
    day_list: &[String],
    mut events: Vec<QuotaEvent<'a>>,
    week_start: &str,
) -> Vec<serde_json::Value> {
    let start_dow = if week_start == "sunday" { 0 } else { 1 };
    let mut weeks: Vec<(&str, &str, HashMap<&str, WeeklyProvider<'a>>)> = Vec::new();
    let mut week_by_date = HashMap::new();
    for day in day_list {
        let weekday = chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d")
            .map(|d| d.weekday().num_days_from_sunday())
            .unwrap_or(1);
        if weekday == start_dow || weeks.is_empty() {
            weeks.push((day, day, HashMap::new()));
        } else {
            weeks.last_mut().unwrap().1 = day;
        }
        week_by_date.insert(day.as_str(), weeks.len() - 1);
    }
    events.sort_unstable_by_key(|event| event.0);
    let mut providers: HashMap<&str, RollingFiveHours> = HashMap::new();
    let mut accounts: HashMap<(&str, &str), RollingFiveHours> = HashMap::new();
    let mut week_cache = HashMap::new();
    for (at, provider, account, tokens) in events {
        if tokens <= 0 {
            continue;
        }
        let provider_peak = providers.entry(provider).or_default().push(at, tokens);
        let account_peak = accounts.entry((provider, account)).or_default().push(at, tokens);
        let Some(date) = Local.timestamp_opt(at, 0).single().map(|time| time.date_naive()) else {
            continue;
        };
        let week = *week_cache.entry(date)
            .or_insert_with(|| week_by_date.get(date.format("%Y-%m-%d").to_string().as_str()).copied());
        let Some(index) = week else { continue };
        let summary = weeks[index].2.entry(provider).or_default();
        summary.observed.total += tokens;
        summary.observed.peak5h = summary.observed.peak5h.max(provider_peak);
        let stats = summary.accounts.entry(account).or_default();
        stats.total += tokens;
        stats.peak5h = stats.peak5h.max(account_peak);
    }
    weeks.into_iter().map(|(start, end, providers)| {
        let days = chrono::NaiveDate::parse_from_str(start, "%Y-%m-%d").ok()
            .zip(chrono::NaiveDate::parse_from_str(end, "%Y-%m-%d").ok())
            .map_or(7, |(first, last)| (last - first).num_days() + 1);
        serde_json::json!({"start": start, "end": end, "days": days, "providers": providers})
    }).collect()
}

pub fn agent_of(source: Source, model: &str) -> &'static str {
    // omp/zcode/kimi-work 源整体归各自 agent：底层模型可任意，
    // 按模型归并会把这些客户端的用量混进别家统计，且筛选/图标都以客户端身份为准
    if matches!(source, Source::Omp | Source::ZCode | Source::KimiWork | Source::Dsh | Source::Pi) {
        return cli_of(source);
    }
    let lowered = model.to_lowercase();
    if lowered.contains("glm") || lowered.contains("zhipu") || lowered.starts_with("zai/") {
        "glm"
    } else if lowered.contains("deepseek") {
        "deepseek"
    } else if source == Source::Codex {
        "codex"
    } else {
        "kimi"
    }
}

/// 配额厂商归因（额度估算专用）：把各源用量折算到对应配额账号。
/// 与 agent_of 不同——omp 需按底层模型前缀归并（omp 用 kimi/gpt 模型
/// 烧的是同一份 kimi/codex 订阅额度，估算窗口总额时必须计入）；
/// deepseek 等 API 型无配额窗口，返回 None 不参与估算
pub fn quota_provider_of(source: Source, model: &str) -> Option<&'static str> {
    match source {
        Source::Kimi | Source::KimiWork => Some("kimi"),
        Source::Codex => Some("codex"),
        Source::ZCode => Some("glm"),
        Source::Pi => match model.split_once('/').map(|(provider, _)| provider) {
            Some("openai-codex") => Some("codex"),
            Some("kimi-code") => Some("kimi"),
            _ => None,
        },
        Source::Omp | Source::Dsh => {
            let lowered = model.to_lowercase();
            if lowered.contains("kimi") {
                Some("kimi")
            } else if lowered.contains("gpt")
                || lowered.contains("codex")
                || lowered.starts_with("o1")
                || lowered.starts_with("o3")
                || lowered.starts_with("o4")
            {
                Some("codex")
            } else if lowered.contains("glm")
                || lowered.contains("zhipu")
                || lowered.contains("zai")
            {
                Some("glm")
            } else {
                None
            }
        }
    }
}

fn quota_account_for_home(source: Source, home: &Path) -> String {
    let provider = match source {
        Source::Kimi | Source::KimiWork => crate::accounts::Provider::Kimi,
        Source::Codex => crate::accounts::Provider::Codex,
        Source::ZCode => crate::accounts::Provider::Glm,
        Source::Omp | Source::Dsh | Source::Pi => return "unknown".to_string(),
    };
    crate::accounts::profiles(provider)
        .into_iter()
        .find(|profile| profile.home == home)
        .map(|profile| profile.id)
        .or_else(|| crate::accounts::active_account_id(provider))
        .unwrap_or_else(|| "unknown".to_string())
}

fn quota_active_account(provider: &str) -> String {
    let provider = crate::accounts::Provider::parse(provider);
    provider
        .and_then(crate::accounts::active_account_id)
        .unwrap_or_else(|| "unknown".to_string())
}

#[derive(Default, Clone)]
struct Bucket {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_creation: i64,
    requests: i64,
    total: i64,
}

#[derive(Default)]
struct SessionRow {
    sid: String,
    project: String,
    work_dir: String,
    /// 产生该会话的 CLI（kimi/kimi-work/codex/zcode/omp），用于 agent/model 展示
    cli: &'static str,
    agent_totals: HashMap<&'static str, i64>,
    /// 会话内各模型的 token 总量：keys 即模型列表，最大值即主力模型
    model_totals: HashMap<String, i64>,
    /// 会话内各模型的速率明细：速率卡"最新会话"行展示最新模型的独立速率，
    /// 而不是整段会话的加权平均
    model_stats: HashMap<String, ActiveModelRow>,
    /// 时间戳最新的 usage 记录所用模型（速率卡展示的"当前在用模型"）
    last_model: String,
    /// 仅主代理（agents/main/wire.jsonl）口径的最新模型与其时间戳：
    /// 子代理可能带着切换前的旧模型继续跑，不应盖过主代理的"当前模型"
    last_model_main: String,
    last_main_ts: i64,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_creation: i64,
    requests: i64,
    first: i64,
    last: i64,
    total: i64,
    /// 逐请求纯生成时长之和（秒，ZCode 源），用于 TPOT 口径速率
    gen_seconds: f64,
    timed_output: i64,
}

/// 近 1 天活跃明细（速率卡全屏视图）：会话内按模型分桶
#[derive(Default)]
struct ActiveModelRow {
    output: i64,
    total: i64,
    requests: i64,
    first: i64,
    last: i64,
    gen_seconds: f64,
    timed_output: i64,
    /// 最近 30 秒内带计时的请求样本（output + 生成秒数），用于短窗平滑
    rate_samples: Vec<RateSample>,
    sample_at: i64,
}

#[derive(Clone, Copy)]
struct RateSample {
    ts: i64,
    output: i64,
    seconds: f64,
}

/// 速率展示使用短时滑窗：最近 30 秒内已完成请求的输出 token ÷ 用时之和。
/// 单次请求的波动（短回答、思考/工具暂停）会被相邻请求平均，窗口滑动
/// 又能在模型/负载变化后很快跟上；窗口内没有计时样本时才回退到整段均值。
const RATE_SMOOTH_WINDOW_SECS: i64 = 30;

impl ActiveModelRow {
    fn add(&mut self, record: &TurnRecord, total: i64) {
        self.output += record.output;
        self.total += total;
        self.requests += 1;
        self.first = self.first.min(record.ts);
        self.last = self.last.max(record.ts);
        if record.gen_seconds > 0.0 && record.output > 0 {
            let latest = self.sample_at.max(record.ts);
            self.sample_at = latest;
            self.rate_samples.push(RateSample {
                ts: record.ts,
                output: record.output,
                seconds: record.gen_seconds,
            });
            self.rate_samples
                .retain(|sample| sample.ts >= latest - RATE_SMOOTH_WINDOW_SECS);
        }
        if record.gen_seconds > 0.0 {
            self.gen_seconds += record.gen_seconds;
            self.timed_output += record.output;
        }
    }

    fn smoothed_gen_rate(&self) -> Option<f64> {
        if self.sample_at <= 0 || self.rate_samples.is_empty() {
            return None;
        }
        let (output, seconds) = self
            .rate_samples
            .iter()
            .filter(|sample| sample.ts >= self.sample_at - RATE_SMOOTH_WINDOW_SECS)
            .fold((0i64, 0.0), |(output, seconds), sample| {
                (output + sample.output, seconds + sample.seconds)
            });
        token_rate(output, seconds)
    }
}

fn token_rate(output: i64, seconds: f64) -> Option<f64> {
    (seconds > 0.0 && output > 0).then(|| (output as f64 / seconds * 100.0).round() / 100.0)
}

/// 近 1 天活跃明细：会话级累加（窗口内口径，与 Sessions 表速率同定义）
#[derive(Default)]
struct ActiveSessionRow {
    sid: String,
    project: String,
    work_dir: String,
    cli: &'static str,
    agent_totals: HashMap<&'static str, i64>,
    models: HashMap<String, ActiveModelRow>,
    output: i64,
    total: i64,
    requests: i64,
    first: i64,
    last: i64,
    gen_seconds: f64,
    timed_output: i64,
}

impl AnalyticsState {
    /// 扫描多个来源（任一可为空切片），返回是否有变化。语义与 Python 版一致：
    /// 文件截断重写时丢弃该文件旧记录从头统计；文件消失时保留历史记录
    /// （offset 置 -1），同路径再次出现时替换，避免重复统计。
    /// kimi/codex 各自接受多个家目录（本机 + WSL UNC），会话按绝对路径天然合并。
    pub fn scan(
        &mut self,
        kimi_homes: &[PathBuf],
        codex_homes: &[PathBuf],
        zcode_homes: &[PathBuf],
        now: i64,
    ) -> bool {
        self.scan_all(kimi_homes, codex_homes, zcode_homes, &[], &[], now)
    }

    /// scan 的全源版本：omp、Kimi Work 家目录一并接收；Work 仅来自本机，
    /// 复用 Kimi 的 wire.jsonl 解析，但独立归 kimi-work agent。
    pub fn scan_all(
        &mut self,
        kimi_homes: &[PathBuf],
        codex_homes: &[PathBuf],
        zcode_homes: &[PathBuf],
        omp_homes: &[PathBuf],
        kimi_work_homes: &[PathBuf],
        now: i64,
    ) -> bool {
        self.scan_all_full(
            kimi_homes,
            codex_homes,
            zcode_homes,
            omp_homes,
            kimi_work_homes,
            &[],
            &[],
            now,
        )
    }

    /// dsh_homes 为 $DSH_HOME / ~/.dsh，pi_sessions 为 Pi 的会话目录。
    #[allow(clippy::too_many_arguments)]
    pub fn scan_all_full(
        &mut self,
        kimi_homes: &[PathBuf],
        codex_homes: &[PathBuf],
        zcode_homes: &[PathBuf],
        omp_homes: &[PathBuf],
        kimi_work_homes: &[PathBuf],
        dsh_homes: &[PathBuf],
        pi_sessions: &[PathBuf],
        now: i64,
    ) -> bool {
        self.scan_impl(
            kimi_homes,
            codex_homes,
            zcode_homes,
            omp_homes,
            kimi_work_homes,
            dsh_homes,
            pi_sessions,
            now,
            false,
        )
    }

    /// 独立速率流仅跟踪最近活跃的日志。它不写历史缓存，也不重复扫整段旧会话。
    pub fn scan_live(
        &mut self,
        kimi_homes: &[PathBuf],
        codex_homes: &[PathBuf],
        zcode_homes: &[PathBuf],
        omp_homes: &[PathBuf],
        kimi_work_homes: &[PathBuf],
        now: i64,
    ) {
        self.scan_live_full(
            kimi_homes,
            codex_homes,
            zcode_homes,
            omp_homes,
            kimi_work_homes,
            &[],
            &[],
            now,
        );
    }

    #[allow(clippy::too_many_arguments)]
    pub fn scan_live_full(
        &mut self,
        kimi_homes: &[PathBuf],
        codex_homes: &[PathBuf],
        zcode_homes: &[PathBuf],
        omp_homes: &[PathBuf],
        kimi_work_homes: &[PathBuf],
        dsh_homes: &[PathBuf],
        pi_sessions: &[PathBuf],
        now: i64,
    ) {
        self.scan_impl(
            kimi_homes,
            codex_homes,
            zcode_homes,
            omp_homes,
            kimi_work_homes,
            dsh_homes,
            pi_sessions,
            now,
            true,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn scan_impl(
        &mut self,
        kimi_homes: &[PathBuf],
        codex_homes: &[PathBuf],
        zcode_homes: &[PathBuf],
        omp_homes: &[PathBuf],
        kimi_work_homes: &[PathBuf],
        dsh_homes: &[PathBuf],
        pi_sessions: &[PathBuf],
        now: i64,
        live: bool,
    ) -> bool {
        let cutoff = now - if live { LIVE_LOOKBACK_SECS } else { RECORD_RETENTION_DAYS * 86400 };
        let discover = !live || !self.live_discovered_at.is_some_and(|at| at.elapsed() < LIVE_DISCOVERY_PERIOD);
        let index_history = !live && !self.recent_only;
        let mut dirty = !self.scanned || self.retry_save;
        self.scanned = true;
        if discover {
            self.session_index.clear();
            for home in kimi_homes.iter().chain(kimi_work_homes.iter()) {
                self.session_index.extend(load_session_index(home));
            }
            for (sid, dir) in &self.launchers.dirs {
                self.session_index.entry(sid.clone()).and_modify(|current| {
                    if is_generic_work_dir(current) {
                        current.clone_from(dir);
                    }
                }).or_insert_with(|| dir.clone());
            }
            self.session_labels.clone_from(&self.launchers.labels);
        }

        let mut sources: Vec<(Source, PathBuf, String, fn(&Path) -> String, fn(&str) -> bool)> = Vec::new();
        for home in kimi_homes {
            sources.push((
                Source::Kimi,
                home.join("sessions"),
                quota_account_for_home(Source::Kimi, home),
                kimi_session_id as fn(&Path) -> String,
                (|name: &str| name == "wire.jsonl") as fn(&str) -> bool,
            ));
        }
        for home in kimi_work_homes {
            sources.push((
                Source::KimiWork,
                home.join("sessions"),
                quota_account_for_home(Source::KimiWork, home),
                kimi_session_id as fn(&Path) -> String,
                (|name: &str| name == "wire.jsonl") as fn(&str) -> bool,
            ));
        }
        for home in codex_homes {
            sources.push((
                Source::Codex,
                home.join("sessions"),
                quota_account_for_home(Source::Codex, home),
                codex_default_session_id as fn(&Path) -> String,
                (|name: &str| name.starts_with("rollout-") && name.ends_with(".jsonl"))
                    as fn(&str) -> bool,
            ));
        }
        for home in omp_homes {
            sources.push((
                Source::Omp,
                home.join("agent").join("sessions"),
                quota_account_for_home(Source::Omp, home),
                omp_session_id as fn(&Path) -> String,
                (|name: &str| name.ends_with(".jsonl")) as fn(&str) -> bool,
            ));
        }
        for root in pi_sessions {
            sources.push((
                Source::Pi,
                root.clone(),
                "unknown".into(),
                omp_session_id,
                |name| name.ends_with(".jsonl"),
            ));
        }

        let mut seen = HashSet::new();
        for (source, root, quota_account, session_id_of, selector) in sources {
            let files = if discover {
                wire_files(&root, selector).into_iter()
                    .filter(|p| !live || recent_modified(p, cutoff))
                    .collect::<Vec<_>>()
            } else {
                self.files.iter()
                    .filter(|(key, state)| state.source == source && Path::new(key).starts_with(&root))
                    .map(|(key, _)| PathBuf::from(key))
                    .collect()
            };
            for wire in files {
                let key = wire.to_string_lossy().to_string();
                if !seen.insert(key.clone()) {
                    continue;
                }
                let mut session_id = session_id_of(&wire);
                if !self.files.contains_key(&key) {
                    let offset = if live { live_initial_offset(&wire) } else { 0 };
                    let mut cwds = HashMap::new();
                    let (header_id, cwd, model) = (offset > 0).then(|| live_log_context(&wire, source))
                        .flatten().unwrap_or_default();
                    if let Some(cwd) = cwd {
                        cwds.insert(header_id.unwrap_or_else(|| session_id.clone()), cwd);
                    }
                    self.files.insert(
                        key.clone(),
                        FileState {
                            offset,
                            records: Vec::new(),
                            source,
                            quota_account: quota_account.clone(),
                            cwds,
                            pending_llm_ms: 0,
                            codex_boundary_ms: 0,
                            pending_span_secs: 0.0,
                            live_usage: None,
                            current_model: model,
                        },
                    );
                    dirty = true;
                }
                let state = self.files.get_mut(&key).unwrap();
                if state.quota_account != quota_account {
                    state.quota_account = quota_account.clone();
                    dirty = true;
                }
                let replay = state.offset < 0 || (index_history && state.offset > 0
                    && !self.history.prepare_log(&key, state, &self.session_index, &self.session_labels, cutoff));
                let old_offset = if replay { 0 } else { state.offset };
                let (text, new_offset, restarted) = read_new_lines(&wire, old_offset);
                if (replay || old_offset > 0) && new_offset == 0 && !restarted {
                    // Keep existing totals during a failed read or a partial
                    // rewrite. Replay once a complete first line is available.
                    dirty |= state.offset != -1;
                    state.offset = -1;
                    continue;
                }
                let replace = replay || restarted || old_offset == 0;
                dirty |= state.offset != new_offset || replay;
                state.offset = new_offset;
                if restarted || replay {
                    state.records.clear();
                    state.cwds.clear();
                    state.current_model.clear();
                    state.pending_llm_ms = 0;
                    state.codex_boundary_ms = 0;
                    state.pending_span_secs = 0.0;
                    state.live_usage = None;
                    dirty = true;
                }
                if source == Source::Pi {
                    if let Some(id) = state.cwds.keys().next() {
                        session_id.clone_from(id);
                    }
                }
                let from = state.records.len();
                for line in text.split('\n') {
                    if matches!(source, Source::Kimi | Source::KimiWork) {
                        // llm.request：记录起始时刻，供下一个 usage.record 配对
                        if line.contains("\"llm.request\"") {
                            if let Ok(req) = serde_json::from_str::<serde_json::Value>(line) {
                                if let Some(start) = req.get("time").and_then(|v| v.as_f64()) {
                                    state.pending_llm_ms = start as i64;
                                }
                            }
                            continue;
                        }
                        // 新版 kimi code（k3.1+ 事件体系）：llm.request 事件消失，
                        // 每个模型步骤以 context.append_loop_event 内嵌
                        // event.type=="step.begin" 开始、usage.record 结束。
                        // 不配对则 gen_seconds 恒 0 → gen_rate=null → 前端
                        // 回退整段墙钟口径（实测 11h 长会话显示 5 tok/s，
                        // 而逐请求净时长口径为 35 tok/s）。配对语义与旧版
                        // 一致（含 TTFT/prefill）
                        if line.contains("\"context.append_loop_event\"")
                            && line.contains("\"step.begin\"")
                        {
                            if let Ok(evt) = serde_json::from_str::<serde_json::Value>(line) {
                                if let Some(start) = evt.get("time").and_then(|v| v.as_f64()) {
                                    state.pending_llm_ms = start as i64;
                                }
                            }
                            continue;
                        }
                        if let Some(mut record) =
                            parse_kimi_line_with_pending(line, state.pending_llm_ms)
                        {
                            record.sid = session_id.clone();
                            record.quota_account = Some(quota_account.clone());
                            if record.gen_seconds > 0.0 {
                                state.pending_llm_ms = 0; // 已配对，防止复用过期起点
                            }
                            state.records.push(record);
                            dirty = true;
                        }
                        continue;
                    }
                    if matches!(source, Source::Omp | Source::Pi) {
                        if source == Source::Pi {
                            if let Some((id, cwd)) = pi_header(line) {
                                state.cwds.insert(id.clone(), cwd);
                                session_id = id;
                                dirty = true;
                            }
                        } else if let Some(cwd) = parse_omp_session_cwd(line) {
                            state.cwds.insert(session_id.clone(), cwd);
                            dirty = true;
                        }
                        let record = if source == Source::Omp {
                            parse_omp_line(line, &session_id)
                        } else {
                            parse_agent_message(line, &session_id, source)
                        };
                        if let Some(mut record) = record {
                            if let Some(provider) = quota_provider_of(source, &record.model) {
                                record.quota_account = Some(quota_active_account(provider));
                            }
                            state.records.push(record);
                            dirty = true;
                        }
                        continue;
                    }
                    if let Some(model) = codex_model(line) {
                        state.current_model = model;
                    }
                    if let Some(cwd) = parse_codex_meta_cwd(line) {
                        // rollout 文件与会话一一对应，统一用文件级会话 ID
                        state.cwds.insert(session_id.clone(), cwd);
                        dirty = true;
                    }
                    // TPOT 口径：边界事件推进生成时段起点；
                    // token_usage_record 结算本响应时长，转赠给紧随其后的
                    // token_count 记录（它承载该响应的 usage 数据）
                    if let Some(ts_ms) = codex_boundary_event(line) {
                        state.codex_boundary_ms = ts_ms;
                    }
                    if let Some((usage, at_ms, span)) =
                        codex_usage_sample(line, state.codex_boundary_ms)
                    {
                        state.pending_span_secs = span;
                        state.codex_boundary_ms = at_ms;
                        if live {
                            let mut record = codex_turn(&usage, at_ms / 1000, &state.current_model, &session_id);
                            record.gen_seconds = span;
                            state.live_usage = Some((record.ts, usage_fingerprint(&record)));
                            state.records.push(record);
                            dirty = true;
                        }
                    }
                    if let Some(mut record) =
                        parse_codex_token_line(line, &state.current_model, &session_id)
                    {
                        if live {
                            let duplicate = state.live_usage.is_some_and(|(at, fingerprint)| {
                                (0..=30).contains(&(record.ts - at)) && fingerprint == usage_fingerprint(&record)
                            });
                            state.pending_span_secs = 0.0;
                            if duplicate {
                                continue;
                            }
                        }
                        record.gen_seconds = state.pending_span_secs;
                        record.quota_account = Some(quota_account.clone());
                        state.pending_span_secs = 0.0;
                        state.records.push(record);
                        dirty = true;
                    }
                }
                if index_history && (replace || old_offset != new_offset) {
                    self.history.update(&key, state, &self.session_index, &self.session_labels, from, replace);
                }
                let before = state.records.len();
                state
                    .records
                    .retain_mut(|record| match normalize_ts(record.ts) {
                        Some(ts) if ts >= cutoff => {
                            record.ts = ts;
                            true
                        }
                        _ => false,
                    });
                if state.records.len() != before {
                    dirty = true;
                }
            }
        }
        // --- DeepSeek Harness（$DSH_HOME / ~/.dsh）---
        // 会话文件写完后可能整体重压缩，压缩字节无法按偏移续读；按文件大小
        // 判断是否变化，有变化就整份解压重放并替换该文件记录（与截断重写
        // 的语义相同）。会话文件通常很小，重放比误读压缩流可靠。
        for home in dsh_homes {
            let root = home.join("sessions");
            let quota_account = quota_account_for_home(Source::Dsh, home);
            let files = if discover {
                wire_files(&root, dsh_log_name)
                    .into_iter()
                    .filter(|p| !live || recent_modified(p, cutoff))
                    .collect::<Vec<_>>()
            } else {
                self.files
                    .iter()
                    .filter(|(key, state)| {
                        state.source == Source::Dsh && Path::new(key).starts_with(&root)
                    })
                    .map(|(key, _)| PathBuf::from(key))
                    .collect()
            };
            for session_file in files {
                let key = session_file.to_string_lossy().to_string();
                if !seen.insert(key.clone()) {
                    continue;
                }
                if !self.files.contains_key(&key) {
                    self.files.insert(
                        key.clone(),
                        FileState {
                            offset: 0,
                            records: Vec::new(),
                            source: Source::Dsh,
                            quota_account: quota_account.clone(),
                            cwds: HashMap::new(),
                            pending_llm_ms: 0,
                            codex_boundary_ms: 0,
                            pending_span_secs: 0.0,
                            live_usage: None,
                            current_model: String::new(),
                        },
                    );
                    dirty = true;
                }
                let size = std::fs::metadata(&session_file)
                    .map(|m| m.len() as i64)
                    .unwrap_or(-1);
                if size < 0 {
                    continue;
                }
                let state = self.files.get_mut(&key).unwrap();
                if state.quota_account != quota_account {
                    state.quota_account = quota_account.clone();
                    dirty = true;
                }
                if state.offset == size && size > 0 {
                    continue;
                }
                let parsed = match parse_dsh_file(&session_file) {
                    Ok(parsed) => parsed,
                    Err(err) => {
                        eprintln!(
                            "[analytics] dsh session scan failed ({}): {err}",
                            session_file.display()
                        );
                        continue;
                    }
                };
                state.records.clear();
                state.cwds.clear();
                state.current_model.clear();
                state.pending_llm_ms = 0;
                state.codex_boundary_ms = 0;
                state.pending_span_secs = 0.0;
                state.live_usage = None;
                let sid = parsed.id.unwrap_or_else(|| dsh_session_id(&session_file));
                if let Some(cwd) = parsed.cwd {
                    state.cwds.insert(sid, cwd);
                }
                for mut record in parsed.records {
                    if let Some(provider) = quota_provider_of(Source::Dsh, &record.model) {
                        record.quota_account = Some(quota_active_account(provider));
                    }
                    state.records.push(record);
                }
                state.offset = size;
                if index_history {
                    self.history.update(&key, state, &self.session_index, &self.session_labels, 0, true);
                }
                state.records.retain(|record| normalize_ts(record.ts).is_some_and(|ts| ts >= cutoff));
                dirty = true;
            }
        }
        // 只有遍历完所有 profile / WSL 根目录，才知道文件真的消失。
        // 逐根标记会让同一来源的其它根在每次轮询都被从 0 重新解析。
        if discover {
            if live {
                self.files.retain(|key, state| state.source == Source::ZCode || seen.contains(key));
                self.live_discovered_at = Some(Instant::now());
            } else {
                for (key, state) in &mut self.files {
                    if state.source != Source::ZCode && !seen.contains(key) && state.offset != -1 {
                        state.offset = -1;
                        dirty = true;
                    }
                }
            }
        }

        // --- ZCode 数据源：~/.zcode/cli/db/db.sqlite（SQLite，复制后只读） ---
        // 增量水位 = model_usage 的 rowid；session 表提供 sid → 项目目录。
        for home in zcode_homes {
            if live && !discover {
                break;
            }
            let db_path = home.join(".zcode").join("cli").join("db").join("db.sqlite");
            if !db_path.is_file() {
                continue;
            }
            let key = db_path.to_string_lossy().to_string();
            if !self.files.contains_key(&key) {
                self.files.insert(
                    key.clone(),
                    FileState {
                        offset: 0,
                        records: Vec::new(),
                        source: Source::ZCode,
                        quota_account: quota_account_for_home(Source::ZCode, &home),
                        cwds: HashMap::new(),
                        pending_llm_ms: 0,
                        codex_boundary_ms: 0,
                        pending_span_secs: 0.0,
                        live_usage: None,
                        current_model: String::new(),
                    },
                );
                dirty = true;
            }
            let previous = self.files[&key].offset;
            let replay = index_history && !self.history.matches(&key, previous);
            let watermark = if replay { 0 } else { previous };
            match scan_zcode_db(&db_path, watermark) {
                Ok((new_watermark, cwds, mut records)) => {
                    let state = self.files.get_mut(&key).unwrap();
                    if replay {
                        state.records.clear();
                        state.cwds.clear();
                        state.offset = 0;
                        dirty = true;
                    }
                    let from = state.records.len();
                    let quota_account = quota_account_for_home(Source::ZCode, &home);
                    if state.quota_account != quota_account {
                        state.quota_account = quota_account.clone();
                        dirty = true;
                    }
                    if state.offset == 0 && !records.is_empty() {
                        dirty = true;
                    }
                    for (sid, dir) in cwds {
                        state.cwds.insert(sid, dir);
                    }
                    if !records.is_empty() {
                        for record in &mut records {
                            if record.quota_account.is_none() {
                                record.quota_account = Some(quota_account.clone());
                            }
                        }
                        state.records.extend(records);
                        dirty = true;
                    }
                    if new_watermark > state.offset {
                        state.offset = new_watermark;
                    }
                    if index_history && (replay || previous != state.offset) {
                        self.history.update(&key, state, &self.session_index, &self.session_labels, from, replay);
                    }
                    let before = state.records.len();
                    state
                        .records
                        .retain_mut(|record| match normalize_ts(record.ts) {
                            Some(ts) if ts >= cutoff => {
                                record.ts = ts;
                                true
                            }
                            _ => false,
                        });
                    if state.records.len() != before {
                        dirty = true;
                    }
                }
                Err(err) => {
                    eprintln!(
                        "[analytics] zcode db scan failed ({}): {err}",
                        db_path.display()
                    );
                }
            }
        }
        if index_history {
            // Migrate records for missing logs from older cache versions too.
            dirty |= self.history.seed_missing(&self.files, &self.session_index, &self.session_labels);
            dirty |= self.history.resolve_metadata(&self.session_index, &self.session_labels);
        }
        dirty
    }

    pub fn history_report(
        &self, period: Period, page: Option<&Page>, agent: &str, now: DateTime<Local>, week_start: &str,
    ) -> serde_json::Value {
        let mut result = if let Some(query) = page {
            self.history.sessions(period, agent, query)
        } else {
            let mut report = self.history.report(period, agent);
            // Fixed KPIs never inherit a historical end date. Keep the
            // previous recent-session fallback when live rates are unavailable.
            let mut current = self.aggregate_with_week_start(30, agent, now, week_start);
            report["today_cache_rate"] = current["daily"].as_array()
                .and_then(|days| days.last()).map(|day| day["cache_hit_rate"].clone()).unwrap_or_default();
            for key in ["kpi", "generated_at", "today_hourly", "agent"] {
                report[key] = current[key].take();
            }
            report
        };
        result["history_version"] = 1.into();
        result["content_hash"] = content_hash(&result).into();
        result
    }

    pub fn aggregate(&self, days: u32, agent: &str, now: DateTime<Local>) -> serde_json::Value {
        self.aggregate_with_week_start(days, agent, now, "monday")
    }

    /// week_start: "monday" | "sunday"——周至今对比的自然周起点
    pub fn aggregate_with_week_start(
        &self,
        days: u32,
        agent: &str,
        now: DateTime<Local>,
        week_start: &str,
    ) -> serde_json::Value {
        let days = days.clamp(1, 365) as i64;
        let agent = if AGENTS.contains(&agent) {
            agent
        } else {
            "all"
        };
        let today = date_string(now);
        let day_list: Vec<String> = (0..days)
            .rev()
            .map(|offset| date_string(now - chrono::Duration::days(offset)))
            .collect();
        let day_set: HashSet<&String> = day_list.iter().collect();

        let mut daily: HashMap<String, Bucket> = HashMap::new();
        let mut hourly: Vec<Bucket> = vec![Bucket::default(); 24];
        let mut daily_model: HashMap<String, HashMap<String, i64>> = HashMap::new();
        let mut daily_agent: HashMap<String, HashMap<&'static str, i64>> = HashMap::new();
        let mut daily_project: HashMap<String, HashMap<String, i64>> = HashMap::new();
        let mut model_total: HashMap<String, i64> = HashMap::new();
        let mut model_agent: HashMap<String, &'static str> = HashMap::new();
        let mut project_total: HashMap<(String, String), i64> = HashMap::new();
        let mut calendar: HashMap<String, (i64, i64)> = HashMap::new();
        let mut agents_seen: HashSet<&'static str> = HashSet::new();
        let mut agent_totals: HashMap<&'static str, i64> = HashMap::new();
        let mut agent_requests: HashMap<&'static str, i64> = HashMap::new();
        let mut sessions: HashMap<String, SessionRow> = HashMap::new();
        // 近窗速率（token 速率统计）：最近 15 / 60 分钟的 token 总量，
        // 并按项目分桶（分项目速率，与 Top projects 同名口径一致）
        let now_sec = now.timestamp();
        let mut recent15_tokens = 0i64;
        let mut recent15_requests = 0i64;
        let mut recent60_tokens = 0i64;
        let mut recent15_by_project: HashMap<String, i64> = HashMap::new();
        let mut recent60_by_project: HashMap<String, i64> = HashMap::new();
        // 近 1 天活跃明细（速率卡全屏视图）：sid → 会话行（内含模型分桶）
        let mut active: HashMap<String, ActiveSessionRow> = HashMap::new();
        let mut active_day_tokens = 0i64;
        // 日期格式化按天缓存：同一日期只在首次出现时 format
        let mut date_cache: HashMap<i32, String> = HashMap::new();
        // 归因在 agent 筛选前，包括通过其它 CLI 使用相同套餐的 token。
        let mut quota_events = Vec::new();
        let mut daily_quota: HashMap<String, HashMap<&'static str, i64>> = HashMap::new();
        let weekly_cutoff = now_sec - (days + 1) * 86400;

        for (file_key, state) in &self.files {
            let main_file = is_main_agent_file(file_key, state.source);
            for record in &state.records {
                if (weekly_cutoff..=now_sec).contains(&record.ts) {
                    if let Some(provider) = quota_provider_of(state.source, &record.model) {
                        let account = record.quota_account.as_deref().unwrap_or(&state.quota_account);
                        let tokens = record.input + record.output + record.cache_read + record.cache_creation;
                        quota_events.push((record.ts, provider, account, tokens));
                        if let Some(local) = Local.timestamp_opt(record.ts, 0).single() {
                            let date = date_cache.entry(local.date_naive().num_days_from_ce())
                                .or_insert_with(|| date_string(local)).clone();
                            *daily_quota.entry(date).or_default().entry(provider).or_default() += tokens;
                        }
                    }
                }
                let record_agent = agent_of(state.source, &record.model);
                if agent != "all" && record_agent != agent {
                    continue;
                }
                let work_dir = session_work_dir(
                    state.cwds.get(&record.sid), self.session_index.get(&record.sid),
                ).to_string();
                let project = session_project_name(
                    &work_dir,
                    self.session_labels.get(&record.sid).map(String::as_str),
                );
                let local = Local
                    .timestamp_opt(record.ts, 0)
                    .single()
                    .unwrap_or_else(|| now.clone());
                let date = date_cache
                    .entry(local.date_naive().num_days_from_ce())
                    .or_insert_with(|| date_string(local))
                    .clone();
                let total =
                    record.input + record.output + record.cache_read + record.cache_creation;
                if record.ts >= now_sec - ACTIVE_WINDOW_SECS {
                    active_day_tokens += total;
                    let pname = project.clone();
                    if record.ts >= now_sec - 3600 {
                        recent60_tokens += total;
                        *recent60_by_project.entry(pname.clone()).or_default() += total;
                    }
                    // 近 1 天活跃明细：会话级 + 会话内模型级双口径累加
                    let act = active
                        .entry(record.sid.clone())
                        .or_insert_with(|| ActiveSessionRow {
                            sid: record.sid.clone(),
                            project: pname.clone(),
                            work_dir: work_dir.clone(),
                            cli: cli_of(state.source),
                            first: record.ts,
                            last: record.ts,
                            ..Default::default()
                        });
                    *act.agent_totals.entry(record_agent).or_default() += total;
                    act.output += record.output;
                    act.total += total;
                    act.requests += 1;
                    act.first = act.first.min(record.ts);
                    act.last = act.last.max(record.ts);
                    if record.gen_seconds > 0.0 {
                        act.gen_seconds += record.gen_seconds;
                        act.timed_output += record.output;
                    }
                    let am = act
                        .models
                        .entry(record.model.clone())
                        .or_insert_with(|| ActiveModelRow {
                            first: record.ts,
                            last: record.ts,
                            ..Default::default()
                        });
                    am.add(record, total);
                    if record.ts >= now_sec - 900 {
                        recent15_tokens += total;
                        recent15_requests += 1;
                        *recent15_by_project.entry(pname).or_default() += total;
                    }
                }
                agents_seen.insert(record_agent);
                let cell = calendar.entry(date.clone()).or_insert((0, 0));
                cell.0 += total;
                cell.1 += 1;
                if !day_set.contains(&date) {
                    continue;
                }
                let bucket = daily.entry(date.clone()).or_default();
                bucket.input += record.input;
                bucket.output += record.output;
                bucket.cache_read += record.cache_read;
                bucket.cache_creation += record.cache_creation;
                bucket.requests += 1;
                bucket.total += total;
                *agent_requests.entry(record_agent).or_default() += 1;
                *daily_agent
                    .entry(date.clone())
                    .or_default()
                    .entry(record_agent)
                    .or_default() += total;
                if date == today {
                    let hour = &mut hourly[local.hour() as usize];
                    hour.input += record.input;
                    hour.output += record.output;
                    hour.cache_read += record.cache_read;
                    hour.cache_creation += record.cache_creation;
                    hour.requests += 1;
                }
                *daily_model
                    .entry(date.clone())
                    .or_default()
                    .entry(record.model.clone())
                    .or_default() += total;
                *model_total.entry(record.model.clone()).or_default() += total;
                model_agent
                    .entry(record.model.clone())
                    .or_insert(record_agent);
                let normalized = normalize_work_dir(&work_dir);
                *project_total
                    .entry((project.clone(), normalized.clone()))
                    .or_default() += total;
                *daily_project
                    .entry(date.clone())
                    .or_default()
                    .entry(project.clone())
                    .or_default() += total;

                let session = sessions
                    .entry(record.sid.clone())
                    .or_insert_with(|| SessionRow {
                        sid: record.sid.clone(),
                        project: project.clone(),
                        work_dir: work_dir.clone(),
                        cli: cli_of(state.source),
                        agent_totals: HashMap::new(),
                        model_totals: HashMap::new(),
                        model_stats: HashMap::new(),
                        last_model: String::new(),
                        last_model_main: String::new(),
                        last_main_ts: 0,
                        input: 0,
                        output: 0,
                        cache_read: 0,
                        cache_creation: 0,
                        requests: 0,
                        first: record.ts,
                        last: record.ts,
                        total: 0,
                        gen_seconds: 0.0,
                        timed_output: 0,
                    });
                *session
                    .model_totals
                    .entry(record.model.clone())
                    .or_default() += total;
                let model_stat = session
                    .model_stats
                    .entry(record.model.clone())
                    .or_insert_with(|| ActiveModelRow {
                        first: record.ts,
                        last: record.ts,
                        ..Default::default()
                    });
                model_stat.add(record, total);
                *session.agent_totals.entry(record_agent).or_default() += total;
                session.input += record.input;
                session.output += record.output;
                session.cache_read += record.cache_read;
                session.cache_creation += record.cache_creation;
                session.requests += 1;
                // 多 agent 文件合扫时记录不按时间交错有序，仅在时间戳推进时更新；
                // "(unknown)" 是探测失败占位而非真实换模，不覆盖已知模型
                if record.ts >= session.last && record.model != "(unknown)" {
                    session.last_model = record.model.clone();
                }
                // 主代理口径单独推进：速率卡优先展示它，避免子代理旧模型盖顶
                if main_file && record.model != "(unknown)" && record.ts >= session.last_main_ts {
                    session.last_main_ts = record.ts;
                    session.last_model_main = record.model.clone();
                }
                session.first = session.first.min(record.ts);
                session.last = session.last.max(record.ts);
                session.total += total;
                if record.gen_seconds > 0.0 {
                    session.gen_seconds += record.gen_seconds;
                    session.timed_output += record.output;
                }
            }
        }

        for agents_of_day in daily_agent.values() {
            for (&name, total) in agents_of_day {
                *agent_totals.entry(name).or_default() += total;
            }
        }

        // 分项目速率排行（降序，前 8）：serde_json::json! 宏内无法写泛型参数，
        // 在宏外预计算为 Value 数组
        let rate15_rows: Vec<serde_json::Value> = {
            let mut rows: Vec<(String, i64)> = recent15_by_project.into_iter().collect();
            rows.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            rows.into_iter()
                .take(8)
                .map(|(name, tokens)| serde_json::json!({ "name": name, "tokens": tokens }))
                .collect()
        };
        let rate60_rows: Vec<serde_json::Value> = {
            let mut rows: Vec<(String, i64)> = recent60_by_project.into_iter().collect();
            rows.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
            rows.into_iter()
                .take(8)
                .map(|(name, tokens)| serde_json::json!({ "name": name, "tokens": tokens }))
                .collect()
        };

        // 速率口径：吞吐 = output ÷ 活跃时段（单记录会话为空）；
        // TPOT = output ÷ 纯生成时长（逐请求计时不可得时为空）
        let span_rate = |output: i64, first: i64, last: i64| -> serde_json::Value {
            if last > first {
                serde_json::json!((output as f64 / (last - first) as f64 * 100.0).round() / 100.0)
            } else {
                serde_json::Value::Null
            }
        };
        let tpot_rate = |output: i64, gen_seconds: f64| -> serde_json::Value {
            if gen_seconds > 0.0 {
                serde_json::json!((output as f64 / gen_seconds * 100.0).round() / 100.0)
            } else {
                serde_json::Value::Null
            }
        };

        // 顶部速率卡数据：最近活跃的三个会话（不按项目去重），各行含
        // 项目 / 会话 id / 最近请求的模型 / 该模型的独立速率。
        // 模型取主代理最近一次请求所用模型（子代理可能带旧模型继续跑，不算数；
        // 会话无子代理时即全会话最新记录），速率取该模型自己的活跃时段/生成时长，
        // 不再用整段会话的加权平均——否则会出现"模型是最新的、速率却是全会话平均"。
        let mut latest_rows: Vec<&SessionRow> = sessions.values().collect();
        latest_rows.sort_by(|a, b| b.last.cmp(&a.last).then(b.total.cmp(&a.total)));
        latest_rows.truncate(3);
        let latest_sessions: Vec<serde_json::Value> = latest_rows
            .iter()
            .map(|s| {
                let dominant = s
                    .agent_totals
                    .iter()
                    .max_by_key(|(_, total)| **total)
                    .map(|(name, _)| *name)
                    .unwrap_or("kimi");
                let model = if !s.last_model_main.is_empty() {
                    s.last_model_main.clone()
                } else if !s.last_model.is_empty() {
                    s.last_model.clone()
                } else {
                    s.model_totals
                        .iter()
                        .max_by_key(|(_, total)| **total)
                        .map(|(name, _)| name.clone())
                        .unwrap_or_default()
                };
                let model_stat = s.model_stats.get(&model);
                let rate = model_stat
                    .map(|m| span_rate(m.output, m.first, m.last))
                    .unwrap_or(serde_json::Value::Null);
                let gen_rate = model_stat
                    .map(|m| tpot_rate(m.timed_output, m.gen_seconds))
                    .unwrap_or(serde_json::Value::Null);
                serde_json::json!({
                    "project": s.project,
                    "session_id": s.sid,
                    "model": model,
                    "agent": dominant,
                    "cli": s.cli,
                    // 输出速率为基础（业界吞吐标准：以输出 token 计量）
                    "rate": rate,
                    "gen_rate": gen_rate,
                    "latest_gen_rate": model_stat.and_then(|m| m.smoothed_gen_rate()),
                    "sample_at": model_stat.map(|m| m.sample_at).filter(|at| *at > 0),
                    "total": s.total,
                    "output": s.output,
                    "last": s.last,
                    "ended_ago_seconds": (now_sec - s.last).max(0),
                })
            })
            .collect();

        // 近 1 天活跃视图（速率卡全屏）：项目 → 会话 → 模型三级。
        // 同名项目跨路径合并（路径取贡献最大会话的目录），项目与组内会话均按
        // 最近活跃降序（最新用过的会话出现在列表顶部，与折叠态口径一致）、
        // 模型按最近使用降序（最新用过的模型置顶，同刻按 token 总量）
        let mut act_projects: HashMap<String, Vec<&ActiveSessionRow>> = HashMap::new();
        for act in active.values() {
            act_projects.entry(act.project.clone()).or_default().push(act);
        }
        let mut active_projects: Vec<serde_json::Value> = act_projects
            .into_iter()
            .map(|(name, mut sessions)| {
                sessions.sort_by(|a, b| b.last.cmp(&a.last).then(b.total.cmp(&a.total)));
                let path = sessions
                    .iter()
                    .max_by_key(|s| s.total)
                    .map(|s| normalize_work_dir(&s.work_dir))
                    .unwrap_or_default();
                let tokens: i64 = sessions.iter().map(|s| s.total).sum();
                let output: i64 = sessions.iter().map(|s| s.output).sum();
                let requests: i64 = sessions.iter().map(|s| s.requests).sum();
                let session_rows: Vec<serde_json::Value> = sessions
                    .iter()
                    .map(|s| {
                        let dominant = s
                            .agent_totals
                            .iter()
                            .max_by_key(|(_, total)| **total)
                            .map(|(name, _)| *name)
                            .unwrap_or("kimi");
                        let mut model_rows: Vec<(&String, &ActiveModelRow)> =
                            s.models.iter().collect();
                        // 最新用过的模型置顶：用户把"顶部模型"理解为当前在用模型；
                        // 同刻按 token 总量降序，最后按名称保证稳定
                        model_rows.sort_by(|a, b| {
                            b.1.last
                                .cmp(&a.1.last)
                                .then(b.1.total.cmp(&a.1.total))
                                .then(a.0.cmp(b.0))
                        });
                        let models: Vec<serde_json::Value> = model_rows
                            .iter()
                            .map(|(model, m)| {
                                serde_json::json!({
                                    "model": model,
                                    "tokens": m.total,
                                    "output": m.output,
                                    "requests": m.requests,
                                    "rate": span_rate(m.output, m.first, m.last),
                                    "gen_rate": tpot_rate(m.timed_output, m.gen_seconds),
                                    "latest_gen_rate": m.smoothed_gen_rate(),
                                    "sample_at": (m.sample_at > 0).then_some(m.sample_at),
                                    "last": m.last,
                                })
                            })
                            .collect();
                        serde_json::json!({
                            "session_id": s.sid,
                            "agent": dominant,
                            "cli": s.cli,
                            "tokens": s.total,
                            "output": s.output,
                            "requests": s.requests,
                            "first": s.first,
                            "last": s.last,
                            "ended_ago_seconds": (now_sec - s.last).max(0),
                            "rate": span_rate(s.output, s.first, s.last),
                            "gen_rate": tpot_rate(s.timed_output, s.gen_seconds),
                            "models": models,
                        })
                    })
                    .collect();
                serde_json::json!({
                    "name": name,
                    "path": path,
                    "tokens": tokens,
                    "output": output,
                    "requests": requests,
                    "sessions": session_rows,
                })
            })
            .collect();
        // v0.7.26：组间改按最近活跃降序（原为 token 降序）——组内会话已按
        // 最近活跃降序，sessions[0].last 即该组最新活跃时刻；并列时 token 多者
        // 在前、再按名稳定排序
        let group_last = |v: &serde_json::Value| {
            v["sessions"]
                .as_array()
                .and_then(|rows| rows.first())
                .and_then(|row| row["last"].as_i64())
                .unwrap_or(0)
        };
        active_projects.sort_by(|a, b| {
            group_last(b).cmp(&group_last(a)).then_with(|| {
                b["tokens"].as_i64().cmp(&a["tokens"].as_i64()).then_with(|| {
                    a["name"].as_str().cmp(&b["name"].as_str())
                })
            })
        });

        let daily_out: Vec<serde_json::Value> = day_list
            .iter()
            .map(|day| {
                let b = daily.get(day).cloned().unwrap_or_default();
                let input_total = b.input + b.cache_read + b.cache_creation;
                serde_json::json!({
                    "date": day,
                    "input": b.input,
                    "output": b.output,
                    "cache_read": b.cache_read,
                    "cache_creation": b.cache_creation,
                    "total": b.total,
                    "requests": b.requests,
                    "cache_hit_rate": if input_total > 0 {
                        (b.cache_read as f64 / input_total as f64 * 10000.0).round() / 10000.0
                    } else { 0.0 },
                })
            })
            .collect();

        let mut models: Vec<(String, i64)> =
            model_total.iter().map(|(k, v)| (k.clone(), *v)).collect();
        models.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let model_names: Vec<String> = models.iter().map(|(m, _)| m.clone()).collect();

        let mut rank: Vec<(&'static str, i64)> =
            agent_totals.iter().map(|(k, v)| (*k, *v)).collect();
        rank.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        let agent_rank: Vec<serde_json::Value> = rank
            .iter()
            .map(|(name, total)| {
                serde_json::json!({
                    "agent": name,
                    "total": total,
                    "requests": agent_requests.get(name).copied().unwrap_or(0),
                })
            })
            .collect();

        // 排名按项目名合并：同一项目跨检出/跨路径的 token 汇总为一条
        //（路径取贡献最大的那个），避免 Top projects 出现同名多行
        let mut merged: HashMap<String, (String, i64)> = HashMap::new();
        for ((name, path), total) in &project_total {
            let entry = merged
                .entry(name.clone())
                .or_insert_with(|| (path.clone(), 0));
            entry.1 += total;
            if *total > entry.1 - total {
                entry.0 = path.clone();
            }
        }
        let mut project_rank: Vec<((String, String), i64)> = merged
            .into_iter()
            .map(|(name, (path, total))| ((name, path), total))
            .collect();
        project_rank.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));

        // 每日 top 项目（悬浮提示用）：date → [{name, total}] 前 5
        let mut daily_projects: serde_json::Map<String, serde_json::Value> = serde_json::Map::new();
        for day in &day_list {
            if let Some(projects) = daily_project.get(day) {
                let mut ranked: Vec<(String, i64)> = projects
                    .iter()
                    .map(|(name, total)| (name.clone(), *total))
                    .collect();
                ranked.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
                let top: Vec<serde_json::Value> = ranked
                    .into_iter()
                    .take(5)
                    .map(|(name, total)| serde_json::json!({ "name": name, "total": total }))
                    .collect();
                daily_projects.insert(day.clone(), serde_json::Value::Array(top));
            }
        }

        let mut session_rows: Vec<&SessionRow> = sessions.values().collect();
        session_rows.sort_by(|a, b| b.total.cmp(&a.total).then(a.first.cmp(&b.first)));
        let session_payload: Vec<serde_json::Value> = session_rows
            .iter()
            .take(SESSION_CAP)
            .map(|session| {
                let dominant = session
                    .agent_totals
                    .iter()
                    .max_by_key(|(_, total)| **total)
                    .map(|(name, _)| *name)
                    .unwrap_or("kimi");
                serde_json::json!({
                    "session_id": session.sid,
                    "project": session.project,
                    "work_dir": session.work_dir,
                    "agent": dominant,
                    "cli": session.cli,
                    "models": session.model_totals.keys().cloned().collect::<Vec<_>>(),
                    "input": session.input,
                    "output": session.output,
                    "cache_read": session.cache_read,
                    "cache_creation": session.cache_creation,
                    "requests": session.requests,
                    "first": session.first,
                    "last": session.last,
                    "total": session.total,
                    // 输出速率（业界吞吐标准：以输出 token 计量）：
                    // output / 会话时长；单条记录会话返回 null 由前端显示 "—"
                    "rate": if session.last > session.first {
                        serde_json::json!(
                            (session.output as f64 / (session.last - session.first) as f64 * 100.0).round() / 100.0
                        )
                    } else {
                        serde_json::Value::Null
                    },
                    // 真生成速度（TPOT 口径，仅 ZCode 源有逐请求生成时长）
                    "gen_rate": if session.gen_seconds > 0.0 {
                        serde_json::json!(
                            (session.timed_output as f64 / session.gen_seconds * 100.0).round() / 100.0
                        )
                    } else {
                        serde_json::Value::Null
                    },
                })
            })
            .collect();

        let calendar_days: Vec<serde_json::Value> = calendar
            .iter()
            .map(|(date, (total, requests))| serde_json::json!([date, total, requests]))
            .collect();

        // 周至今 vs 上周同时刻（自然周，受 week_start 设置控制）：
        // 本周起点 00:00 → 现在的总量，对比 上周起点 00:00 → 上周同一时刻。
        // 逐记录累计而非按天桶：周中当前时刻的对齐只能靠原始时间戳。
        let start_dow = if week_start == "sunday" { 0 } else { 1 }; // Chrono: 周日=0 周一=1
        let now_weekday = now.weekday().num_days_from_sunday() as i64;
        let days_into_week = (now_weekday - start_dow + 7) % 7;
        let elapsed_secs_today = now.num_seconds_from_midnight() as i64;
        let week_so_far_secs = days_into_week * 86400 + elapsed_secs_today;
        let this_week_start_ts = now.timestamp() - week_so_far_secs;
        let last_week_start_ts = this_week_start_ts - 7 * 86400;

        let mut week_total: i64 = 0;
        let mut prev_week_total: i64 = 0;
        let this_week_end = now.timestamp();
        let last_week_end = last_week_start_ts + week_so_far_secs;
        for state in self.files.values() {
            for record in &state.records {
                let record_agent = agent_of(state.source, &record.model);
                if agent != "all" && record_agent != agent {
                    continue;
                }
                let total =
                    record.input + record.output + record.cache_read + record.cache_creation;
                if record.ts >= this_week_start_ts && record.ts <= this_week_end {
                    week_total += total;
                } else if record.ts >= last_week_start_ts && record.ts <= last_week_end {
                    prev_week_total += total;
                }
            }
        }
        let denominator: i64 = daily_out
            .iter()
            .map(|d| {
                d["input"].as_i64().unwrap_or(0)
                    + d["cache_read"].as_i64().unwrap_or(0)
                    + d["cache_creation"].as_i64().unwrap_or(0)
            })
            .sum();
        let total_cache_read: i64 = daily_out
            .iter()
            .map(|d| d["cache_read"].as_i64().unwrap_or(0))
            .sum();

        let payload = serde_json::json!({
            "generated_at": now.format("%Y-%m-%d %H:%M:%S").to_string(),
            "days": days,
            "agent": agent,
            "agents": agents_seen.into_iter().collect::<Vec<_>>(),
            "date_range": [day_list.first(), day_list.last()],
            "day_list": day_list,
            "daily": daily_out,
            "daily_agent": day_list.iter().map(|day| {
                (day.clone(), daily_agent.get(day).cloned().unwrap_or_default())
            }).collect::<HashMap<String, _>>(),
            "daily_quota": daily_quota,
            "weekly_quota": build_weekly_quota(&day_list, quota_events, week_start),
            "weekly_quota_account_scoped": true,
            "today_hourly": hourly.iter().enumerate().map(|(hour, b)| serde_json::json!({
                "hour": hour,
                "input": b.input,
                "output": b.output,
                "cache_read": b.cache_read,
                "cache_creation": b.cache_creation,
                "requests": b.requests,
            })).collect::<Vec<_>>(),
            "models": model_names,
            "daily_model": day_list.iter().map(|day| {
                let per_model = daily_model.get(day).cloned().unwrap_or_default();
                (day.clone(), model_names.iter().map(|m| per_model.get(m).copied().unwrap_or(0)).collect::<Vec<_>>())
            }).collect::<HashMap<String, _>>(),
            "model_rank": models.iter().map(|(model, total)| serde_json::json!({
                "model": model,
                "total": total,
                "agent": model_agent.get(model).copied().unwrap_or(""),
            })).collect::<Vec<_>>(),
            "agent_rank": agent_rank,
            "project_rank": project_rank.iter().map(|((name, path), total)| serde_json::json!({
                "name": name,
                "path": path,
                "total": total,
            })).collect::<Vec<_>>(),
            "daily_projects": daily_projects,
            "calendar": {
                "range": [
                    date_string(now - chrono::Duration::days(364)),
                    today,
                ],
                "days": calendar_days,
            },
            "sessions": session_payload,
            "kpi": {
                "week_total": week_total,
                "prev_week_total": prev_week_total,
                "week_over_week": if prev_week_total > 0 {
                    serde_json::json!(
                        ((week_total - prev_week_total) as f64 / prev_week_total as f64 * 10000.0).round() / 10000.0
                    )
                } else { serde_json::Value::Null },
                "today_total": daily_out.last().map(|d| d["total"].as_i64().unwrap_or(0)).unwrap_or(0),
                "cache_hit_rate": if denominator > 0 {
                    (total_cache_read as f64 / denominator as f64 * 10000.0).round() / 10000.0
                } else { 0.0 },
                "active_sessions": sessions.len(),
                "rate": {
                    "tokens_15m": recent15_tokens,
                    "requests_15m": recent15_requests,
                    "tokens_60m": recent60_tokens,
                    "by_project_15m": rate15_rows,
                    "by_project_60m": rate60_rows,
                    "latest_sessions": latest_sessions,
                    // 速率卡全屏视图：近 1 天活跃的项目 → 会话 → 模型明细
                    "active_1d": {
                        "window_seconds": ACTIVE_WINDOW_SECS,
                        "tokens": active_day_tokens,
                        "projects": active_projects,
                    },
                },
            },
        });
        let hash = content_hash(&payload);
        let mut payload = payload;
        payload["content_hash"] = serde_json::Value::String(hash);
        payload
    }
}

/// 载荷内容指纹（不含 generated_at）：前端据此判断"数据没变"，
/// 不必在渲染进程对整份分析 JSON 做序列化比较。
fn content_hash(payload: &serde_json::Value) -> String {
    let mut hashed = payload.clone();
    if let Some(obj) = hashed.as_object_mut() {
        obj.remove("generated_at");
        obj.remove("content_hash");
    }
    let text = hashed.to_string();
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(ts: i64, output: i64, seconds: f64) -> TurnRecord {
        TurnRecord {
            ts,
            model: "m".into(),
            input: 0,
            output,
            cache_read: 0,
            cache_creation: 0,
            sid: "s".into(),
            quota_account: None,
            gen_seconds: seconds,
        }
    }

    #[test]
    fn latest_rate_is_a_short_rolling_window() {
        let mut row = ActiveModelRow::default();
        // 50 tok/s, then 10 tok/s, then 50 tok/s within the window.
        row.add(&record(1_000, 100, 2.0), 100);
        row.add(&record(1_002, 10, 1.0), 10);
        row.add(&record(1_006, 100, 2.0), 100);
        let rate = row.smoothed_gen_rate().unwrap();
        assert!((rate - 42.0).abs() < 0.05, "windowed rate = {rate}");

        // A request older than 30 seconds no longer affects the display.
        row.add(&record(1_040, 60, 2.0), 60);
        let rate = row.smoothed_gen_rate().unwrap();
        assert!((rate - 30.0).abs() < 0.05, "window slid past the older requests: {rate}");

        // Old out-of-order records are still ignored after the window moves.
        row.add(&record(1_001, 10_000, 1.0), 10_000);
        let rate = row.smoothed_gen_rate().unwrap();
        assert!((rate - 30.0).abs() < 0.05, "stale record was not counted: {rate}");
    }
}

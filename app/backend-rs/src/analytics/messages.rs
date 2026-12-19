use super::{count_field, normalize_ts, Source, TurnRecord, CODEX_SPAN_MAX_SECS};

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

pub(super) fn pi_header(line: &str) -> Option<(String, String)> {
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
    let cwd = entry
        .get("cwd")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    Some((sid.to_string(), cwd.to_string()))
}

/// OMP 与 Pi 的 assistant 消息共享 provider/model 与用量字段。
pub(crate) fn parse_omp_line(line: &str, sid: &str) -> Option<TurnRecord> {
    parse_agent_message(line, sid, Source::Omp)
}

/// Never attribute a historical request to the current login. Accept a stable
/// account identifier only when the fields on this event agree. Do not read or
/// persist credentials, arbitrary labels or other provider metadata.
pub(super) fn account_evidence(values: &[&serde_json::Value]) -> Option<String> {
    let mut found = None;
    for value in values {
        for field in [
            "accountId",
            "account_id",
            "quotaAccountId",
            "quota_account_id",
        ] {
            let Some(raw) = value.get(field) else {
                continue;
            };
            if raw.is_null() {
                continue;
            }
            let id = raw.as_str()?.trim();
            if !crate::accounts::valid_account_id(id)
                || matches!(id, "unknown" | "_default-original")
                || found.is_some_and(|previous| previous != id)
            {
                return None;
            }
            found = Some(id);
        }
    }
    found.map(str::to_owned)
}

pub(super) fn parse_agent_message(line: &str, sid: &str, source: Source) -> Option<TurnRecord> {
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
        .or_else(|| rec.get("timestamp")?.as_i64().and_then(normalize_ts))
        .or_else(|| {
            message
                .get("completedAt")
                .or_else(|| message.get("timestamp"))
                .and_then(|v| v.as_i64())
                .and_then(normalize_ts)
        })?;
    let model = message.get("model").and_then(|v| v.as_str()).unwrap_or("");
    let provider = message
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("");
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
        quota_account: account_evidence(&[message, &rec, usage]),
        gen_seconds,
    };
    if source == Source::Pi
        && record.input + record.output + record.cache_read + record.cache_creation == 0
    {
        return None;
    }
    Some(record)
}

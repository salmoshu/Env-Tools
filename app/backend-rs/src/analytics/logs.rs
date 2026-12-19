//! Stream only complete lines. A fresh scan includes the whole active window,
//! irrespective of total log size. Hold at most one raw line at a time.
use super::{FileState, Source};
use serde::{Deserialize, Serialize};
use std::fs::{File, Metadata};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Stamp {
    pub len: u64,
    modified: u64,
    created: u64,
    id: Option<(u64, u64)>,
}

fn nanos(time: io::Result<SystemTime>) -> u64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as u64)
}

impl Stamp {
    fn cheap(m: &Metadata) -> Self {
        #[cfg(unix)]
        let id = {
            use std::os::unix::fs::MetadataExt;
            Some((m.dev(), m.ino()))
        };
        #[cfg(not(unix))]
        let id = None;
        Self {
            len: m.len(),
            modified: nanos(m.modified()),
            created: nanos(m.created()),
            id,
        }
    }

    pub fn probe(path: &Path, previous: Option<Self>) -> io::Result<Self> {
        let m = path.metadata()?;
        if !m.is_file() {
            return Err(io::Error::other("not a regular log"));
        }
        let stamp = Self::cheap(&m);
        #[cfg(windows)]
        let stamp = {
            let mut stamp = stamp;
            // Most WSL logs are unchanged. Avoid an extra handle on every poll.
            stamp.id = match previous {
                Some(old)
                    if old.created == stamp.created
                        && old.modified == stamp.modified
                        && old.len == stamp.len =>
                {
                    old.id
                }
                _ => crate::usage::file_info(path, &m).id,
            };
            stamp
        };
        #[cfg(not(windows))]
        let _ = previous;
        Ok(stamp)
    }

    pub fn same_file(&self, old: Self) -> bool {
        self.id == old.id && self.created == old.created
    }

    fn appended_to(&self, old: Self) -> bool {
        self.same_file(old) && self.len > old.len
    }
}

/// Detect truncate-and-regrow between polls without retaining prompt bytes.
fn boundary(file: &mut File, end: u64) -> io::Result<[u8; 16]> {
    let mut buffer = [0u8; 512];
    let count = end.min(buffer.len() as u64);
    file.seek(SeekFrom::Start(end - count))?;
    file.read_exact(&mut buffer[..count as usize])?;
    Ok(blake3::hash(&buffer[..count as usize]).as_bytes()[..16]
        .try_into()
        .unwrap())
}

pub(super) struct Change {
    pub from: usize,
    pub replace: bool,
}

/// Parsing is transactional. A failed read leaves the old records and cursors
/// intact and the caller marks coverage incomplete until the next scan.
pub(super) fn update(
    path: &Path,
    state: &mut FileState,
    fallback_id: String,
    force: bool,
    live: bool,
) -> io::Result<Option<Change>> {
    let stamp = Stamp::probe(path, state.stamp)?;
    if !force && state.offset >= 0 && state.stamp == Some(stamp) {
        return Ok(None);
    }
    let mut file = File::open(path)?;
    let offset = state.offset.max(0) as u64;
    let append = !force
        && offset > 0
        && state.stamp.is_some_and(|old| stamp.appended_to(old))
        && state.boundary == Some(boundary(&mut file, offset)?);
    let start = if append { offset } else { 0 };
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::with_capacity(128 * 1024, (&mut file).take(stamp.len - start));
    let mut batch = FileState::new(
        state.source,
        state.quota_account.clone(),
        state.origin.clone(),
    );
    if append {
        batch.native_id.clone_from(&state.native_id);
        batch.cwds.clone_from(&state.cwds);
        batch.pending_llm_ms = state.pending_llm_ms;
        batch.codex_boundary_ms = state.codex_boundary_ms;
        batch.pending_span_secs = state.pending_span_secs;
        batch.live_usage = state.live_usage;
        batch.current_model.clone_from(&state.current_model);
    }
    let mut sid = if batch.native_id.is_empty() {
        fallback_id
    } else {
        batch.native_id.clone()
    };
    let mut raw = Vec::new();
    let mut end = start;
    loop {
        raw.clear();
        let len = reader.read_until(b'\n', &mut raw)?;
        if len == 0 || raw.last() != Some(&b'\n') {
            break;
        }
        end += len as u64;
        raw.pop();
        let line = String::from_utf8_lossy(&raw);
        parse_line(&mut batch, &mut sid, &line, live);
    }
    drop(reader);
    if end == start {
        if !append && !state.records.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "partial log replacement",
            ));
        }
        return Ok(None);
    }
    batch.stamp = Some(stamp);
    batch.offset = end as i64;
    batch.boundary = Some(boundary(&mut file, end)?);
    let from = if append { state.records.len() } else { 0 };
    if append {
        state.records.append(&mut batch.records);
        batch.records = std::mem::take(&mut state.records);
    }
    *state = batch;
    Ok(Some(Change {
        from,
        replace: !append,
    }))
}

fn parse_line(state: &mut FileState, session_id: &mut String, line: &str, live: bool) {
    use super::{
        codex_boundary_event, codex_model, codex_turn, codex_usage_sample, origins,
        parse_agent_message, parse_codex_token_line, parse_kimi_line_with_pending, parse_omp_line,
        parse_omp_session_cwd, pi_header, usage_fingerprint,
    };
    let source = state.source;
    if matches!(source, Source::Kimi | Source::KimiWork) {
        // llm.request：记录起始时刻，供下一个 usage.record 配对
        if line.contains("\"llm.request\"") {
            if let Ok(req) = serde_json::from_str::<serde_json::Value>(line) {
                if let Some(start) = req.get("time").and_then(|v| v.as_f64()) {
                    state.pending_llm_ms = start as i64;
                }
            }
            return;
        }
        // 新版 kimi code（k3.1+ 事件体系）：llm.request 事件消失，
        // 每个模型步骤以 context.append_loop_event 内嵌
        // event.type=="step.begin" 开始、usage.record 结束。
        // 不配对则 gen_seconds 恒 0 → gen_rate=null → 前端
        // 回退整段墙钟口径（实测 11h 长会话显示 5 tok/s，
        // 而逐请求净时长口径为 35 tok/s）。配对语义与旧版
        // 一致（含 TTFT/prefill）
        if line.contains("\"context.append_loop_event\"") && line.contains("\"step.begin\"") {
            if let Ok(evt) = serde_json::from_str::<serde_json::Value>(line) {
                if let Some(start) = evt.get("time").and_then(|v| v.as_f64()) {
                    state.pending_llm_ms = start as i64;
                }
            }
            return;
        }
        if let Some(mut record) = parse_kimi_line_with_pending(line, state.pending_llm_ms) {
            record.sid = session_id.clone();
            record.quota_account = Some(state.quota_account.clone());
            if record.gen_seconds > 0.0 {
                state.pending_llm_ms = 0; // 已配对，防止复用过期起点
            }
            state.records.push(record);
        }
        return;
    }
    if matches!(source, Source::Omp | Source::Pi) {
        if source == Source::Pi {
            if let Some((id, cwd)) = pi_header(line) {
                state.cwds.insert(id.clone(), cwd);
                state.native_id.clone_from(&id);
                *session_id = id;
            }
        } else if let Some(cwd) = parse_omp_session_cwd(line) {
            state.cwds.insert(session_id.clone(), cwd);
        }
        let record = if source == Source::Omp {
            parse_omp_line(line, session_id)
        } else {
            parse_agent_message(line, session_id, source)
        };
        if let Some(record) = record {
            state.records.push(record);
        }
        return;
    }
    if let Some(model) = codex_model(line) {
        state.current_model = model;
    }
    if let Some((native_id, cwd)) = origins::codex_meta(line) {
        if let Some(id) = native_id {
            state.native_id.clone_from(&id);
            *session_id = id;
        }
        if let Some(cwd) = cwd {
            state.cwds.insert(session_id.clone(), cwd);
        }
    }
    // TPOT 口径：边界事件推进生成时段起点；
    // token_usage_record 结算本响应时长，转赠给紧随其后的
    // token_count 记录（它承载该响应的 usage 数据）
    if let Some(ts_ms) = codex_boundary_event(line) {
        state.codex_boundary_ms = ts_ms;
    }
    if let Some((usage, at_ms, span)) = codex_usage_sample(line, state.codex_boundary_ms) {
        state.pending_span_secs = span;
        state.codex_boundary_ms = at_ms;
        if live {
            let mut record = codex_turn(&usage, at_ms / 1000, &state.current_model, session_id);
            record.gen_seconds = span;
            state.live_usage = Some((record.ts, usage_fingerprint(&record)));
            state.records.push(record);
        }
    }
    if let Some(mut record) = parse_codex_token_line(line, &state.current_model, session_id) {
        if live {
            let duplicate = state.live_usage.is_some_and(|(at, fingerprint)| {
                (0..=30).contains(&(record.ts - at)) && fingerprint == usage_fingerprint(&record)
            });
            state.pending_span_secs = 0.0;
            if duplicate {
                return;
            }
        }
        record.gen_seconds = state.pending_span_secs;
        record.quota_account = Some(state.quota_account.clone());
        state.pending_span_secs = 0.0;
        state.records.push(record);
    }
}

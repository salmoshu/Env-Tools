//! Estimate token-equivalent capacity from differences within the same reset window.
//! An unknown offset (usage we didn't see) cancels in a clean interval. Never mix
//! profiles, plans, window lengths, or measurement bases.

use crate::analytics::Period;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use chrono::{DateTime, Days, Local, NaiveDate, Datelike};
use std::io::{BufWriter, Write};
mod index;
use std::path::Path;
use std::sync::Mutex;

const KEEP_LINES: usize = 12_000;
const GENERATION_TOLERANCE: i64 = 120;
const PERCENT_JITTER: f64 = 1.25;
const MIN_DELTA_PCT: f64 = 3.0;
const MAX_SAMPLE_AGE: i64 = 90 * 86_400;
const MAX_POINTS_PER_SEGMENT: usize = 40;
const MAX_WINDOWS: usize = 8;
const FIVE_HOUR: i64 = 18_000;
const SEVEN_DAY: i64 = 7 * 86_400;
static WRITE_LOCK: Mutex<()> = Mutex::new(());

pub struct Observation<'a> {
    pub provider: &'a str,
    pub account: &'a str,
    pub window: i64,
    pub scope: &'a str,
    pub cohort: &'a str,
    pub plan: &'a str,
    pub at: i64,
    pub elapsed: i64,
    pub pct: f64,
    pub tokens: f64,
    pub complete: bool,
    pub share: Option<f64>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Row {
    #[serde(default)]
    v: u8,
    ts: i64,
    p: String,
    #[serde(default = "default_account")]
    a: String,
    win: i64,
    pct: f64,
    el: i64,
    tok: f64,
    #[serde(default = "local_scope")]
    scope: String,
    #[serde(default)]
    plan: String,
    #[serde(default)]
    cohort: String,
    #[serde(default)]
    basis: String,
    #[serde(default = "yes")]
    complete: bool,
    #[serde(default)]
    external: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    change: String,
}

fn default_account() -> String { "default".into() }
fn local_scope() -> String { "local".into() }
fn yes() -> bool { true }

fn is_month(win: i64) -> bool { (27 * 86400..=32 * 86400).contains(&win) }

impl Row {
    fn start(&self) -> i64 { self.ts.saturating_sub(self.el) }

    fn valid(&self) -> bool {
        self.ts > 0 && self.win > 0 && self.win <= 32 * 86400
            && (0..=self.win).contains(&self.el)
            && self.tok.is_finite() && self.tok >= 0.0
            && (0.0..=100.0).contains(&self.pct)
    }

    fn same_window(&self, other: &Self) -> bool {
        self.win == other.win || is_month(self.win) && is_month(other.win)
    }

    fn same_generation(&self, other: &Self) -> bool {
        self.start().abs_diff(other.start()) <= GENERATION_TOLERANCE as u64
            && self.same_window(other)
    }

    fn same_measurement(&self, other: &Self) -> bool {
        self.p == other.p && self.a == other.a && self.plan == other.plan && self.scope == other.scope
            && self.same_window(other) && self.basis == other.basis
            && (self.v < 3 || self.cohort == other.cohort)
    }
}

impl Observation<'_> {
    fn row(&self) -> Row {
        let share = self.share.filter(|x| (0.0..=100.0).contains(x))
            .filter(|_| self.provider == "kimi" && is_month(self.window));
        Row {
            v: 3, ts: self.at, p: self.provider.into(), a: self.account.into(),
            win: self.window, pct: self.pct * share.unwrap_or(100.0) / 100.0,
            el: self.elapsed, tok: self.tokens, scope: self.scope.into(), plan: self.plan.into(),
            cohort: self.cohort.into(), basis: if share.is_some() { "kimi-share".into() } else { String::new() },
            complete: self.complete, external: false, change: String::new(),
        }
    }
}

#[cfg(test)]
fn read(path: &Path) -> Vec<Row> {
    let Ok(text) = std::fs::read_to_string(path) else { return vec![] };
    text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

fn append(path: &Path, row: &Row) -> std::io::Result<()> {
    if let Some(dir) = path.parent() { std::fs::create_dir_all(dir)?; }
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() > 4 * 1024 * 1024) {
        rotate(path);
    }
    let mut file = std::fs::OpenOptions::new().create(true).read(true).append(true).open(path)?;
    // An interrupted previous append must not swallow the next valid sample.
    let mut bytes = Vec::new();
    if file.metadata()?.len() > 0 {
        use std::io::{Read, Seek, SeekFrom};
        file.seek(SeekFrom::End(-1))?;
        let mut end = [0u8; 1];
        file.read_exact(&mut end)?;
        if end[0] != b'\n' { bytes.push(b'\n'); }
    }
    serde_json::to_writer(&mut bytes, row)?;
    bytes.push(b'\n');
    file.write_all(&bytes)?;
    file.sync_data()
}

fn failure(reason: &str, error: std::io::Error) -> Value {
    eprintln!("[quota] {reason}: {error}");
    json!({ "ok": false, "recorded": false, "usable": false, "history": [],
        "error": reason, "reason": reason })
}

pub fn history_accounts(path: &Path, scope: &str) -> Value {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut accounts = std::collections::BTreeSet::new();
    for file in [path.to_owned(), path.with_extension("archive.jsonl")] {
        match index::accounts(&file, scope) {
            Ok(rows) => accounts.extend(rows),
            Err(err) => return failure("history_read_failed", err),
        }
    }
    for id in crate::quota::spend_accounts() { accounts.insert(("deepseek".into(), id)); }
    let rows = accounts.into_iter().filter(|(_, id)| crate::accounts::valid_account_id(id))
        .map(|(provider, id)| json!({"key":provider, "account_id":id})).collect::<Vec<_>>();
    json!({ "ok": true, "accounts": rows })
}

fn rotate(path: &Path) {
    let Ok(text) = std::fs::read_to_string(path) else { return };
    let lines: Vec<_> = text.lines().collect();
    if lines.len() <= KEEP_LINES {
        return;
    }
    // Archive before replacing the hot log. On interrupted rotation, repeated
    // samples are harmless: calibration and references deduplicate timestamps.
    let (older, recent) = lines.split_at(lines.len() - KEEP_LINES);
    let tmp = path.with_extension("rotating");
    let write = || -> std::io::Result<()> {
        let mut hot = BufWriter::new(std::fs::File::create(&tmp)?);
        for line in recent {
            writeln!(hot, "{line}")?;
        }
        hot.flush()?;
        hot.get_ref().sync_all()?;
        drop(hot);
        let archive = std::fs::OpenOptions::new().create(true).append(true)
            .open(path.with_extension("archive.jsonl"))?;
        let mut cold = BufWriter::new(archive);
        writeln!(cold)?;
        for line in older {
            writeln!(cold, "{line}")?;
        }
        cold.flush()?;
        cold.get_ref().sync_all()?;
        std::fs::rename(&tmp, path)
    };
    if let Err(err) = write() {
        let _ = std::fs::remove_file(tmp);
        eprintln!("[quota] history rotation failed: {err}");
    }
}

#[derive(Clone, Copy)]
struct Candidate {
    total: f64,
    low: f64,
    high: f64,
    points: usize,
    signal: f64,
    strength: f64,
    baseline: bool,
    legacy: bool,
    as_of: i64,
}

#[derive(Serialize)]
struct Estimate {
    total: f64,
    low: f64,
    high: f64,
    samples: usize,
    windows: usize,
    as_of: i64,
    method: &'static str,
    confidence: &'static str,
}

#[derive(Serialize)]
struct WeeklyEstimate {
    start: String,
    end: String,
    current: bool,
    plan: String,
    five_hour: Option<Estimate>,
    seven_day: Option<Estimate>,
}

#[derive(Serialize)]
struct HistoricalReference {
    total: f64,
    windows: usize,
    rejected: usize,
}

#[derive(Serialize)]
struct HistoricalReferences {
    plan: String,
    five_hour: Option<HistoricalReference>,
    seven_day: Option<HistoricalReference>,
}

fn quantile(mut values: Vec<f64>, q: f64) -> f64 {
    values.sort_unstable_by(f64::total_cmp);
    let i = (values.len() - 1) as f64 * q;
    let lower = i.floor() as usize;
    values[lower] + (values[i.ceil() as usize] - values[lower]) * i.fract()
}

fn weighted_quantile(values: impl Iterator<Item = (f64, f64)>, q: f64) -> f64 {
    let mut values: Vec<_> = values.collect();
    values.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    let threshold = values.iter().map(|v| v.1).sum::<f64>() * q;
    let mut cumulative = 0.0;
    for &(value, weight) in &values {
        cumulative += weight;
        if cumulative >= threshold {
            return value;
        }
    }
    values.last().unwrap().0
}

fn from_segment(segment: &[&Row]) -> Option<Candidate> {
    // Uniformly sample long sequences so minute-by-minute snapshots don't
    // swamp windows with fewer observations. Including both endpoints also
    // preserves useful large changes through 1%-rounded Codex plateaus.
    let n = segment.len().min(MAX_POINTS_PER_SEGMENT);
    if n < 2 {
        return None;
    }
    let observations: Vec<_> = (0..n)
        .map(|i| segment[i * (segment.len() - 1) / (n - 1)])
        .collect();
    let mut pairs = Vec::new();
    let mut low = Vec::new();
    let mut high = Vec::new();
    let mut used = vec![false; n];
    let mut as_of = 0;
    let mut max_delta: f64 = 0.0;
    for (i, a) in observations.iter().enumerate() {
        for (j, b) in observations.iter().enumerate().skip(i + 1) {
            let dp = b.pct - a.pct;
            let dt = b.tok - a.tok;
            // 100% is a censored observation: usage may already exceed the cap.
            if !a.complete || !b.complete || b.ts <= a.ts || b.pct >= 99.5 || dp < MIN_DELTA_PCT || dt <= 0.0 {
                continue;
            }
            used[i] = true;
            used[j] = true;
            as_of = as_of.max(b.ts);
            max_delta = max_delta.max(dp);
            pairs.push(100.0 * dt / dp);
            low.push(100.0 * dt / (dp + 1.0));
            high.push(100.0 * dt / (dp - 1.0));
        }
    }
    if pairs.is_empty() {
        return None;
    }
    let total = quantile(pairs, 0.5);
    Some(Candidate {
        total, low: quantile(low, 0.2), high: quantile(high, 0.8),
        points: used.iter().filter(|used| **used).count(), signal: max_delta,
        strength: (max_delta / 12.0).clamp(0.35, 1.0),
        baseline: false, legacy: observations.iter().all(|r| r.v < 3),
        as_of,
    })
}

fn baseline(segment: &[&Row]) -> Option<Candidate> {
    // A single initial-origin reading is only a provisional estimate. No
    // origin fits after a reset/discontinuity, even if the percentage is high.
    let row = segment.iter().rev().find(|row| row.complete && (5.0..95.0).contains(&row.pct) && row.tok > 0.0)?;
    let total = 100.0 * row.tok / row.pct;
    Some(Candidate {
        total, low: total * 0.6, high: total * 1.7, points: 1, signal: 0.0,
        strength: 0.25, baseline: true, legacy: row.v < 3, as_of: row.ts,
    })
}

fn discontinuity(previous: &Row, next: &Row) -> &'static str {
    if !previous.same_generation(next) {
        let expected = previous.start().saturating_add(previous.win);
        return if next.ts.saturating_add(GENERATION_TOLERANCE) < expected { "early_reset" } else { "new_window" };
    }
    let dp = next.pct - previous.pct;
    let dt = next.tok - previous.tok;
    if dp < -PERCENT_JITTER {
        return "meter_decreased";
    }
    if dt < -0.5 {
        return "observed_usage_decreased";
    }
    if dp > PERCENT_JITTER && dt <= 0.5 {
        return "external_activity";
    }
    ""
}

fn reset_windows<'a>(rows: &[&'a Row]) -> Vec<Vec<Vec<&'a Row>>> {
    let mut groups: Vec<Vec<Vec<&'a Row>>> = vec![];
    for &row in rows {
        let current = groups.last_mut();
        let previous = current.as_ref().and_then(|g| g.last()).and_then(|s| s.last()).copied();
        let new_window = current.as_ref().and_then(|g| g.first()).and_then(|s| s.first())
            .is_none_or(|anchor| !anchor.same_generation(row));
        if new_window {
            groups.push(vec![vec![row]]);
        } else if let (Some(group), Some(previous)) = (current, previous) {
            if !row.change.is_empty() || !discontinuity(previous, row).is_empty() {
                group.push(vec![row]);
            } else {
                group.last_mut().unwrap().push(row);
            }
        }
    }
    groups
}

fn window_increment(segments: &[Vec<&Row>]) -> Option<Candidate> {
    // Use the most informative robust segment, not the last sample alone.
    segments.iter().filter_map(|s| from_segment(s))
        .max_by(|a, b| a.signal.total_cmp(&b.signal).then(a.as_of.cmp(&b.as_of)))
}

/// Assess one window at a time, with separate intercepts around observed jumps.
/// Pairwise medians within segments and a recency-weighted median over at most
/// eight reset windows keep a busy week or one isolated outlier from dominating.
fn calibrate(rows: &[&Row]) -> (Option<Estimate>, Vec<f64>) {
    let groups = reset_windows(rows);
    let mut windows: Vec<Candidate> = groups.iter().rev().take(MAX_WINDOWS).filter_map(|segments| {
        window_increment(segments).or_else(|| {
            let first = segments.first()?;
            if segments.len() == 1 && first.first()?.change.is_empty() {
                baseline(first)
            } else {
                None
            }
        })
    }).collect();
    if windows.is_empty() {
        return (None, vec![]);
    }
    if windows.iter().any(|c| !c.baseline) {
        windows.retain(|c| !c.baseline);
    }
    // Two independently reset windows agreeing on a sustained scale change can
    // supersede earlier windows even if the provider kept the same plan name.
    if windows.len() >= 3 && !windows[0].baseline && windows[0].signal >= 6.0 && windows[1].signal >= 6.0 {
        let recent = (windows[0].total + windows[1].total) / 2.0;
        let past = quantile(windows[2..].iter().map(|c| c.total).collect(), 0.5);
        let agreement = (windows[0].total / windows[1].total).ln().abs();
        if agreement < 1.25_f64.ln() && (recent / past).ln().abs() > 1.4_f64.ln() {
            windows.truncate(2);
        }
    }
    let weight = |i: usize, candidate: &Candidate| {
        0.80_f64.powi(i as i32) * candidate.strength * if candidate.legacy { 0.65 } else { 1.0 }
    };
    let total = weighted_quantile(windows.iter().enumerate().map(|(i, c)| (c.total, weight(i, c))), 0.5);
    let low = weighted_quantile(windows.iter().enumerate().map(|(i, c)| (c.low, weight(i, c))), 0.2).min(total);
    let high = weighted_quantile(windows.iter().enumerate().map(|(i, c)| (c.high, weight(i, c))), 0.8).max(total);
    let all_legacy = windows.iter().all(|w| w.legacy);
    let confidence = if windows[0].baseline || high / low > 2.0 || all_legacy {
        "low"
    } else if windows.len() >= 3 && high / low < 1.35 && windows.iter().filter(|c| c.signal >= 6.0).count() >= 2 {
        "high"
    } else if windows.len() >= 2 || windows[0].signal >= 8.0 && windows[0].points >= 4 {
        "medium"
    } else {
        "low"
    };
    (Some(Estimate {
        total, low, high, windows: windows.len(),
        samples: windows.iter().map(|c| c.points).sum(),
        as_of: windows.iter().map(|c| c.as_of).max().unwrap_or(0),
        method: if windows[0].baseline { "baseline" } else { "increments" },
        confidence,
    }), windows.iter().rev().map(|candidate| candidate.total).collect())
}

fn calibration_points<'a>(current: &Row, history: &'a [Row]) -> (Option<&'a Row>, Vec<&'a Row>) {
    let mut sorted: Vec<_> = history.iter()
        .filter(|row| row.valid() && (row.ts < current.ts || !current.complete && row.ts == current.ts)
            && row.ts >= current.ts - MAX_SAMPLE_AGE && row.same_measurement(current))
        .collect();
    sorted.sort_by_key(|row| row.ts);
    sorted.dedup_by_key(|row| row.ts);
    let previous = sorted.iter().rev().find(|row| row.complete).copied();
    (previous, clean_calibration_points(&sorted))
}

fn clean_calibration_points<'a>(sorted: &[&'a Row]) -> Vec<&'a Row> {
    // Legacy readers stored a single "external" marker for the whole window.
    // A 1pp plateau boundary is not evidence of external usage. Larger
    // confirmed legacy jumps are kept as segment boundaries, not quota points.
    let mut points = Vec::with_capacity(sorted.len() + 1);
    let mut prior = None;
    for row in sorted {
        if row.complete && !row.external {
            points.push(*row);
            prior = Some(*row);
        } else if row.external && prior.is_some_and(|p: &Row| discontinuity(p, row) == "external_activity") {
            points.push(*row);
            prior = Some(*row);
        }
    }
    points
}

fn evaluate_rows(current: &Row, history: &[Row]) -> (Value, String) {
    let (previous, mut points) = calibration_points(current, history);
    let mut change = previous.map_or("", |row| discontinuity(row, current)).to_string();
    if !current.complete || !current.valid() {
        change.clear();
    }
    let (prior_estimate, prior_history) = calibrate(&points);
    if change.is_empty() && current.complete && current.valid() {
        if let (Some(previous), Some(estimate)) = (previous, prior_estimate.as_ref()) {
            if estimate.confidence != "low" && previous.same_generation(current) && previous.change.is_empty() && current.pct < 99.5 {
                let dp = current.pct - previous.pct;
                let expected_max = 100.0 * (current.tok - previous.tok).max(0.0) / estimate.low;
                if dp >= 4.0 && dp - expected_max >= 3.0 && expected_max < dp * 0.4 {
                    change = "unexplained_jump".into();
                }
            }
        }
    }
    let mut normalized = current.clone();
    // Expected resets create a new window, not a contaminated initial origin.
    if change != "new_window" && change != "early_reset" {
        normalized.change = change.clone();
    }
    if normalized.valid() && normalized.complete {
        points.push(&normalized);
    }
    let (estimate, _) = if current.complete && current.valid() {
        calibrate(&points)
    } else {
        (prior_estimate, vec![])
    };
    let issue = match change.as_str() {
        "new_window" | "" if !current.complete => "incomplete_coverage",
        "new_window" | "" if current.pct >= 99.5 => "saturated",
        "new_window" | "" if current.tok <= 0.0 => "no_local_usage",
        "new_window" | "" => "ok",
        other => other,
    };
    let external = matches!(issue, "external_activity" | "unexplained_jump");
    let quality = estimate.as_ref().map_or("low", |e| e.confidence);
    (
        json!({
            "ok": true, "estimate": estimate, "history": prior_history,
            "externalActivity": external, "usable": current.valid() && current.complete && issue == "ok",
            "quality": quality, "reason": issue,
        }),
        normalized.change,
    )
}

pub fn evaluate(path: &Path, observation: &Observation<'_>) -> Value {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let row = observation.row();
    match index::rows(path, &row.p, &row.a, &row.scope) {
        Ok(history) => evaluate_rows(&row, &history).0,
        Err(err) => failure("history_read_failed", err),
    }
}

pub(crate) fn calendar_week_start(date: NaiveDate, sunday: bool) -> NaiveDate {
    let weekday = date.weekday();
    let offset = if sunday { weekday.num_days_from_sunday() } else { weekday.num_days_from_monday() };
    date - Days::new(u64::from(offset))
}

fn weekly_estimates(
    history: &[Row],
    provider: &str,
    account: &str,
    scope: &str,
    sunday: bool,
    now: DateTime<Local>,
    period: Period,
) -> Vec<WeeklyEstimate> {
    let today = now.date_naive();
    let current_week = calendar_week_start(today, sunday);
    let last_week = calendar_week_start(period.end, sunday);
    let mut by_week: std::collections::BTreeMap<NaiveDate, Vec<&Row>> = Default::default();
    for row in history.iter().filter(|row| {
        row.p == provider && row.a == account && row.scope == scope
            && row.ts <= now.timestamp() && row.complete && row.valid()
    }) {
        let Some(at) = DateTime::from_timestamp(row.ts, 0) else { continue };
        let day = at.with_timezone(&Local).date_naive();
        if day <= period.end && period.start.is_none_or(|first| day >= first) {
            by_week.entry(calendar_week_start(day, sunday)).or_default().push(row);
        }
    }
    let Some(&first_sample_week) = by_week.keys().next() else { return Vec::new() };
    let mut start = first_sample_week;
    let mut weeks = Vec::new();
    while start <= last_week {
        let samples = by_week.get(&start).map_or(&[][..], Vec::as_slice);
        let plan = samples.iter().max_by_key(|row| row.ts).map_or("", |row| row.plan.as_str());
        let estimate_for = |window: i64| {
            // Use the latest sample in this week for the plan/window/source
            // combination. Older observations can inform that estimate, never
            // later ones. If a plan has no such window, leave the bar blank.
            let latest = samples.iter().copied()
                .filter(|row| row.plan == plan && row.win.abs_diff(window) <= 600)
                .max_by_key(|row| row.ts)?;
            let mut cutoff = latest.clone();
            // Include the actual sample at the cutoff without adding another
            // point or overriding its recorded discontinuity marker.
            cutoff.complete = false;
            // The display range limits bars, not the evidence available on that date.
            let begin = history.partition_point(|r| r.ts < cutoff.ts - MAX_SAMPLE_AGE);
            let end = history.partition_point(|r| r.ts <= cutoff.ts);
            let (_, points) = calibration_points(&cutoff, &history[begin..end]);
            calibrate(&points).0
        };
        weeks.push(WeeklyEstimate {
            start: start.max(period.start.unwrap_or(start)).to_string(),
            end: (start + Days::new(6)).min(period.end).to_string(),
            current: start == current_week,
            plan: plan.to_owned(),
            five_hour: estimate_for(FIVE_HOUR),
            seven_day: estimate_for(SEVEN_DAY),
        });
        start = start + Days::new(7);
    }
    weeks
}

/// The dashed reference is the long-run typical capacity for comparable
/// history. Fit one slope per reset window instead of averaging overlapping
/// weekly bars or counting frequently sampled windows more than once.
fn historical_reference(points: &[&Row]) -> Option<HistoricalReference> {
    let mut windows: Vec<_> = reset_windows(points).iter()
        .filter_map(|segments| window_increment(segments))
        .filter(|candidate| candidate.total.is_finite() && candidate.total > 0.0)
        .collect();
    let count = windows.len();
    if count == 0 {
        return None;
    }
    if count >= 3 {
        // Capacity errors are multiplicative. The normalized median absolute
        // deviation on log capacity rejects both low and high gross errors.
        // Keep ~20% tolerance even when rounded samples give zero MAD.
        let center = quantile(windows.iter().map(|c| c.total.ln()).collect(), 0.5);
        let deviation = |c: &Candidate| (c.total.ln() - center).abs();
        let mad = quantile(windows.iter().map(deviation).collect(), 0.5);
        let cutoff = (3.5 * 1.4826 * mad).max(1.20_f64.ln());
        windows.retain(|c| deviation(c) <= cutoff);
    }
    // Weight by the percentage span observed, never by polling frequency or
    // recency. Single-point origin estimates are excluded entirely.
    let weight = |c: &Candidate| c.strength * if c.legacy { 0.65 } else { 1.0 };
    let weight_sum = windows.iter().map(weight).sum::<f64>();
    let total = windows.iter().map(|c| c.total * (weight(c) / weight_sum)).sum();
    Some(HistoricalReference { total, windows: windows.len(), rejected: count - windows.len() })
}

fn historical_references(history: &[Row], provider: &str, account: &str, scope: &str, now: i64) -> HistoricalReferences {
    let mut samples: Vec<_> = history.iter().filter(|row| {
        row.p == provider && row.a == account && row.scope == scope
            && row.ts <= now && row.complete && row.valid()
    }).collect();
    samples.sort_by_key(|row| row.ts);
    let plan = samples.last().map_or("", |row| row.plan.as_str());
    let estimate_for = |window: i64| {
        let latest = samples.iter().rev().copied()
            .find(|row| row.plan == plan && row.win.abs_diff(window) <= 600)?;
        let mut comparable: Vec<_> = samples.iter().copied()
            .filter(|row| row.same_measurement(latest) && row.cohort == latest.cohort)
            .collect();
        comparable.dedup_by_key(|row| row.ts);
        historical_reference(&clean_calibration_points(&comparable))
    };
    HistoricalReferences { plan: plan.into(), five_hour: estimate_for(FIVE_HOUR), seven_day: estimate_for(SEVEN_DAY) }
}

pub fn weekly(
    path: &Path, provider: &str, account: &str, scope: &str, week_start: &str, now: DateTime<Local>, period: Period,
) -> Value {
    // Keep file access under the rotation lock and calculate outside it.
    let (recent, archive) = {
        let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let recent = index::rows(path, provider, account, scope);
        let archive = index::rows(&path.with_extension("archive.jsonl"), provider, account, scope);
        match (recent, archive) {
            (Ok(recent), Ok(archive)) => (recent, archive),
            (Err(err), _) | (_, Err(err)) => return failure("history_read_failed", err),
        }
    };
    let query = format!("{provider}|{account}|{scope}|{week_start}|{period:?}|{}", now.date_naive());
    let memo = index::WeeklyMemo::new(query, &recent, &archive, now.timestamp());
    if let Some(result) = memo.lookup() { return result; }
    let mut history = archive.iter().chain(recent.iter()).filter(|row| {
        row.ts <= now.timestamp() && DateTime::from_timestamp(row.ts, 0)
            .is_some_and(|ts| ts.with_timezone(&Local).date_naive() <= period.end)
    }).cloned().collect::<Vec<_>>();
    history.sort_by_key(|row| row.ts);
    memo.store(json!({
        "ok": true,
        "weeks": weekly_estimates(&history, provider, account, scope, week_start == "sunday", now, period),
        "references": historical_references(&history, provider, account, scope, now.timestamp()),
    }))
}

pub fn record(path: &Path, observation: &Observation<'_>) -> Value {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|err| err.into_inner());
    let mut row = observation.row();
    let history = match index::rows(path, &row.p, &row.a, &row.scope) {
        Ok(history) => history,
        Err(err) => return failure("history_read_failed", err),
    };
    let (mut result, change) = evaluate_rows(&row, &history);
    row.change = change;
    // Retain zero and 100% observations as anchors/censoring information.
    // Store a stable plateau at most every five minutes, but never drop jumps.
    let previous = history.iter().filter(|old| old.same_measurement(&row)).max_by_key(|old| old.ts);
    let meaningful = previous.is_none_or(|old| {
        old.ts < row.ts && (!old.same_generation(&row) || (old.pct - row.pct).abs() >= 0.25
            || !row.change.is_empty() || (row.ts - old.ts >= 300 && (old.tok - row.tok).abs() >= 1.0))
    });
    let recorded = row.valid() && row.complete && meaningful;
    if recorded {
        if let Err(err) = append(path, &row) {
            return failure("history_write_failed", err);
        }
    }
    result["recorded"] = Value::Bool(recorded);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const WEEK: i64 = 604_800;
    const EPOCH: i64 = 1_700_000_000;

    fn observation(start: i64, elapsed: i64, pct: f64, tokens: f64) -> Observation<'static> {
        Observation {
            provider: "codex", account: "work", window: WEEK,
            scope: "aggregate", cohort: "windows+wsl", plan: "prolite",
            at: start + elapsed, elapsed, pct, tokens, complete: true, share: None,
        }
    }

    fn row(elapsed: i64, pct: f64, tokens: f64) -> Row {
        observation(EPOCH, elapsed, pct, tokens).row()
    }

    fn reset_window_rows(start: i64, window: i64, total: f64, percentages: impl IntoIterator<Item = f64>) -> Vec<Row> {
        percentages.into_iter().map(|pct| {
            let mut sample = observation(start, (pct * 60.0) as i64, pct, total * pct / 100.0);
            sample.window = window;
            sample.row()
        }).collect()
    }

    fn assert_total(result: &Value, expected: f64) {
        let total = result["estimate"]["total"].as_f64().unwrap();
        assert!((total - expected).abs() <= expected / 100.0, "{result}");
    }

    #[test]
    fn archived_observations_remain_visible_in_long_and_custom_ranges() {
        use chrono::TimeZone;
        let path = std::env::temp_dir().join(format!("envtools-quota-rotation-{}.jsonl", std::process::id()));
        let archive = path.with_extension("archive.jsonl");
        let _ = std::fs::remove_file(&archive);
        let old = Local.with_ymd_and_hms(2024, 11, 11, 12, 0, 0).unwrap();
        let now = Local.with_ymd_and_hms(2026, 12, 1, 12, 0, 0).unwrap();
        let mut file = BufWriter::new(std::fs::File::create(&path).unwrap());
        for pct in [0, 10, 20] {
            let sample = observation(old.timestamp(), pct * 60, pct as f64, (pct * 100) as f64).row();
            writeln!(file, "{}", serde_json::to_string(&sample).unwrap()).unwrap();
        }
        for _ in 0..KEEP_LINES {
            writeln!(file, "{{}}").unwrap();
        }
        drop(file);
        rotate(&path);
        assert_eq!(read(&archive).len(), 3);
        assert!(read(&path).is_empty());
        let query = |period| weekly(&path, "codex", "work", "aggregate", "monday", now, period);
        let result = query(Period { start: None, end: now.date_naive() });
        assert!(result["weeks"].as_array().unwrap().len() > 100);
        assert_eq!(result["weeks"][0]["seven_day"]["total"], 10_000.0);
        assert_eq!(result["references"]["seven_day"]["windows"], 1);
        let day = old.date_naive();
        let result = query(Period { start: Some(day), end: day });
        assert_eq!(result["weeks"].as_array().unwrap().len(), 1);
        assert_eq!(result["weeks"][0]["end"], "2024-11-11");
        let recent = query(Period { start: Some(now.date_naive() - Days::new(6)), end: now.date_naive() });
        assert!(recent["weeks"].as_array().unwrap().is_empty());
        assert_eq!(recent["references"]["seven_day"]["windows"], 1);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_file(archive).unwrap();
    }

    #[test]
    fn weekly_estimates_use_the_plan_and_samples_available_at_the_time() {
        use chrono::TimeZone;

        let monday = Local.with_ymd_and_hms(2026, 11, 16, 12, 0, 0).unwrap();
        let third_week = monday.checked_add_days(Days::new(14)).unwrap();
        let older = monday.timestamp();
        let newer = third_week.timestamp();
        let mut history = Vec::new();
        let capacity_rows = |start, window, plan, total| {
            [0.0, 10.0, 20.0].map(|pct| {
                let mut sample = observation(start, (pct * 60.0) as i64, pct, total * pct / 100.0);
                sample.window = window;
                sample.plan = plan;
                sample.row()
            })
        };
        history.extend(capacity_rows(older, WEEK, "plus", 10_000.0));
        history.extend(capacity_rows(older, 18_000, "plus", 2_000.0));
        // A second source combination within the same week is not calibration evidence.
        history.extend(capacity_rows(older - 60, WEEK, "plus", 99_000.0).map(|mut row| {
            row.cohort = "different-ssh-set".into();
            row
        }));
        // A new plan appears after a gap and has only the 7d window.
        history.extend(capacity_rows(newer, WEEK, "prolite", 30_000.0));
        history.extend(capacity_rows(newer - 60, 18_000, "plus", 3_000.0));
        // Even within the current calendar week a future sample is excluded.
        history.extend(capacity_rows(newer + 8_000, WEEK, "max", 80_000.0));
        history.extend(capacity_rows(newer + 4_000, WEEK, "work-local", 90_000.0).map(|mut row| {
            row.scope = "local".into();
            row
        }));
        history.extend(capacity_rows(newer + 4_000, WEEK, "other-account", 70_000.0).map(|mut row| {
            row.a = "other".into();
            row
        }));

        let now = third_week + chrono::Duration::hours(2);
        history.sort_by_key(|row| row.ts);
        let result = weekly_estimates(&history, "codex", "work", "aggregate", false, now, Period { start: None, end: now.date_naive() });
        assert_eq!(result.len(), 3);
        assert_eq!(result[0].start, "2026-11-16");
        assert_eq!(result[0].end, "2026-11-22");
        assert_eq!(result[0].plan, "plus");
        assert_eq!(result[0].five_hour.as_ref().unwrap().total, 2_000.0);
        assert_eq!(result[0].seven_day.as_ref().unwrap().total, 10_000.0);
        assert!(result[0].seven_day.as_ref().unwrap().as_of < newer);
        assert!(result[1].five_hour.is_none() && result[1].seven_day.is_none());
        assert!(result[2].current);
        assert_eq!(result[2].plan, "prolite");
        assert!(result[2].five_hour.is_none());
        assert_eq!(result[2].seven_day.as_ref().unwrap().total, 30_000.0);
        let references = historical_references(&history, "codex", "work", "aggregate", now.timestamp());
        assert_eq!(references.plan, "prolite");
        assert!(references.five_hour.is_none(), "do not use a previous plan's 5h limit");
        assert_eq!(references.seven_day.unwrap().total, 30_000.0);
    }

    #[test]
    fn weekly_estimates_respect_the_week_start_and_keep_insufficient_samples_blank() {
        use chrono::TimeZone;

        let sunday = Local.with_ymd_and_hms(2026, 11, 22, 12, 0, 0).unwrap();
        let history = [observation(sunday.timestamp(), 60, 1.0, 100.0).row()];
        let now = sunday.checked_add_days(Days::new(1)).unwrap();
        let sunday_weeks = weekly_estimates(&history, "codex", "work", "aggregate", true, now, Period { start: None, end: now.date_naive() });
        assert_eq!(sunday_weeks.len(), 1);
        assert_eq!(sunday_weeks[0].start, "2026-11-22");
        assert!(sunday_weeks[0].current && sunday_weeks[0].seven_day.is_none());
        let monday_weeks = weekly_estimates(&history, "codex", "work", "aggregate", false, now, Period { start: None, end: now.date_naive() });
        assert_eq!(monday_weeks.len(), 2);
        assert_eq!(monday_weeks[0].start, "2026-11-16");
        assert!(!monday_weeks[0].current && monday_weeks[1].current);
    }

    #[test]
    fn historical_reference_uses_all_reset_windows_and_rejects_high_and_low_outliers() {
        let mut history = Vec::new();
        let totals = [11_000.0; 14].into_iter().chain([10_000.0; 4]).chain([80_000.0, 1_000.0]);
        for (i, total) in totals.enumerate() {
            let start = EPOCH + i as i64 * WEEK;
            if i == 14 {
                // Dense polling of one reset window must not outweigh sparse ones.
                history.extend(reset_window_rows(start, WEEK, total, (0..=80).map(|p| f64::from(p) / 4.0)));
            } else {
                history.extend(reset_window_rows(start, WEEK, total, [0.0, 10.0, 20.0]));
            }
        }
        history.reverse(); // append order is not necessarily timestamp order
        let now = EPOCH + 20 * WEEK;
        assert!(now - EPOCH > MAX_SAMPLE_AGE);
        let references = historical_references(&history, "codex", "work", "aggregate", now);
        let reference = references.seven_day.unwrap();
        assert_eq!(reference.windows, 18);
        assert_eq!(reference.rejected, 2);
        assert!((reference.total - (14.0 * 11_000.0 + 4.0 * 10_000.0) / 18.0).abs() < 0.01);
        assert!(references.five_hour.is_none());
    }

    #[test]
    fn historical_references_keep_window_and_measurement_scopes_separate() {
        let mut history = reset_window_rows(EPOCH + WEEK, WEEK, 20_000.0, [0.0, 20.0]);
        history.extend(reset_window_rows(EPOCH + WEEK, FIVE_HOUR, 3_000.0, [0.0, 20.0]));
        for i in 0..6 {
            history.extend(reset_window_rows(EPOCH, WEEK, 100_000.0, [0.0, 20.0]).into_iter().map(|mut row| {
                match i {
                    0 => row.cohort = "other-ssh-set".into(),
                    1 => row.a = "personal".into(),
                    2 => row.scope = "local".into(),
                    3 => row.p = "kimi".into(),
                    4 => row.basis = "other-basis".into(),
                    _ => row.complete = false,
                }
                row
            }));
        }
        history.extend(reset_window_rows(EPOCH + WEEK, 2_592_000, 80_000.0, [0.0, 20.0]));
        let references = historical_references(&history, "codex", "work", "aggregate", EPOCH + 2 * WEEK);
        let five_hour = references.five_hour.unwrap();
        let seven_day = references.seven_day.unwrap();
        assert_eq!((five_hour.total, five_hour.windows), (3_000.0, 1));
        assert_eq!((seven_day.total, seven_day.windows), (20_000.0, 1));
    }

    #[test]
    fn historical_reference_requires_a_usable_slope_within_one_stable_segment() {
        let mut history = vec![
            row(100, 10.0, 1_000.0),
            row(200, 30.0, 1_000.0),
            row(300, 100.0, 80_000.0),
        ];
        let reference = |rows: &[Row]| historical_references(rows, "codex", "work", "aggregate", EPOCH + WEEK).seven_day;
        assert!(reference(&history).is_none(), "single readings and saturated endpoints cannot establish a reference");
        history.push(row(250, 40.0, 2_000.0));
        assert_eq!(reference(&history).unwrap().total, 10_000.0);
    }

    #[test]
    fn weekly_only_plan_reuses_the_capacity_at_zero_and_rejects_other_windows() {
        let mut wrong_plan = row(300, 20.0, 10.0);
        wrong_plan.plan = "plus".into();
        let mut wrong_account = row(301, 80.0, 20.0);
        wrong_account.a = "default".into();
        let mut wrong_window = row(302, 40.0, 30.0);
        wrong_window.win = 18_000;
        let mut wrong_sources = row(303, 35.0, 9_000.0);
        wrong_sources.cohort = "windows-only".into();
        let history = vec![
            row(0, 0.0, 0.0), wrong_plan, wrong_account, wrong_window, wrong_sources,
            row(1000, 8.0, 800.0), row(2000, 12.0, 1200.0), row(3000, 16.0, 1600.0),
        ];
        let current = observation(EPOCH + WEEK, 0, 0.0, 0.0).row();
        let (result, _) = evaluate_rows(&current, &history);
        assert_total(&result, 10_000.0);
        assert_eq!(result["estimate"]["method"], "increments");
        assert_eq!(result["externalActivity"], false);
    }

    #[test]
    fn allows_rounding_and_recovers_after_unobserved_activity_and_gifts() {
        let mut history = vec![
            row(100, 10.0, 1000.0),
            row(200, 11.0, 1000.0),
            row(900, 20.0, 2000.0),
            row(1300, 24.0, 2400.0),
            row(1700, 28.0, 2800.0),
        ];
        let one_percent = evaluate_rows(&row(1800, 29.0, 2800.0), &history).0;
        assert_eq!(one_percent["externalActivity"], false);
        let mut spike = row(1900, 47.0, 2900.0);
        let (unobserved, change) = evaluate_rows(&spike, &history);
        assert_eq!(unobserved["reason"], "unexplained_jump");
        assert_total(&unobserved, 10_000.0);
        spike.change = change;
        history.push(spike);
        history.push(row(2500, 53.0, 3500.0));
        let mut gift = row(2700, 30.0, 3500.0);
        let (changed, change) = evaluate_rows(&gift, &history);
        assert_eq!(changed["reason"], "meter_decreased");
        gift.change = change;
        history.push(gift);
        history.push(row(3400, 37.0, 4200.0));
        history.push(row(3900, 42.0, 4700.0));
        let recovered = evaluate_rows(&row(4500, 48.0, 5300.0), &history).0;
        assert_eq!(recovered["usable"], true);
        assert_total(&recovered, 10_000.0);
    }

    #[test]
    fn early_reset_and_saturation_are_not_mixed_into_increments() {
        let history = vec![row(1000, 10.0, 1000.0), row(2000, 20.0, 2000.0)];
        let saturated = evaluate_rows(&row(3000, 100.0, 90_000.0), &history).0;
        assert_eq!(saturated["reason"], "saturated");
        assert_total(&saturated, 10_000.0);
        let reset = observation(EPOCH + 3600, 60, 0.0, 0.0).row();
        let early = evaluate_rows(&reset, &history).0;
        assert_eq!(early["reason"], "early_reset");
        assert_total(&early, 10_000.0);
    }

    #[test]
    fn persistent_scale_changes_supersede_older_matching_plan_windows() {
        let mut history = Vec::new();
        for i in 0..5 {
            let total = if i < 3 { 10_000.0 } else { 18_000.0 };
            for pct in [5.0, 10.0, 15.0, 20.0] {
                history.push(observation(EPOCH + i * WEEK, (pct * 100.0) as i64, pct, total * pct / 100.0).row());
            }
        }
        let result = evaluate_rows(&observation(EPOCH + 5 * WEEK, 0, 0.0, 0.0).row(), &history).0;
        assert_total(&result, 18_000.0);
        assert_eq!(result["estimate"]["windows"], 2);
    }

    #[test]
    fn unreadable_history_and_failed_writes_never_report_success() {
        let path = std::env::temp_dir().join(format!("quota-failure-{}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        let observation = observation(EPOCH, 100, 0.0, 0.0);
        assert!(append(&path, &observation.row()).is_err());
        let failed = record(&path, &observation);
        assert_eq!(failed["ok"], false);
        assert_eq!(failed["recorded"], false);
        let file = path.join("record.jsonl");
        std::fs::write(&file, "{truncated").unwrap();
        assert_eq!(record(&file, &observation)["recorded"], true);
        assert_eq!(read(&file).len(), 1);
        assert!(history_accounts(&file, "aggregate")["accounts"].as_array().unwrap()
            .iter().any(|a| a["key"] == "codex" && a["account_id"] == "work"));
        assert!(!history_accounts(&file, "local")["accounts"].as_array().unwrap()
            .iter().any(|a| a["key"] == "codex" && a["account_id"] == "work"));
    }

    #[test]
    fn incomplete_points_are_not_written_and_legacy_plan_remains_isolated() {
        let file = std::env::temp_dir().join(format!("envtools-quota-v3-{}.jsonl", std::process::id()));
        let _ = std::fs::remove_file(&file);
        let mut sample = observation(EPOCH, 100, 0.0, 0.0);
        sample.complete = false;
        assert_eq!(record(&file, &sample)["recorded"], false);
        sample.complete = true;
        assert_eq!(record(&file, &sample)["recorded"], true);
        assert_eq!(record(&file, &sample)["recorded"], false);
        let mut legacy = row(500, 15.0, 1500.0);
        legacy.v = 2;
        legacy.cohort.clear();
        append(&file, &legacy).unwrap();
        let accepted = evaluate(&file, &observation(EPOCH, 1000, 20.0, 2000.0));
        assert_total(&accepted, 10_000.0);
        let mut switched = observation(EPOCH, 1000, 1.0, 0.0);
        switched.plan = "plus";
        assert!(evaluate(&file, &switched)["estimate"].is_null());
        let _ = std::fs::remove_file(file);
    }
}

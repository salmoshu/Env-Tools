//! A per-scope, per-log daily index. The bounded request cache is still used
//! for live rates, reset windows and today's KPIs. Only the index is needed to
//! answer historical queries. No prompts, responses or credentials are stored.
use super::origins::{legacy_origin, session_key, Metadata};
use super::{
    cli_of, is_generic_work_dir, normalize_ts, normalize_work_dir, session_project_name,
    session_work_dir, FileState, Source,
};
use chrono::{Days, Local, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct History {
    files: HashMap<String, FileDays>,
}

#[derive(Serialize, Deserialize)]
struct FileDays {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_rows: Vec<i64>,
    #[serde(default)]
    origin: String,
    offset: i64,
    source: Source,
    rows: Vec<Row>,
}

#[derive(Default, Serialize, Deserialize)]
struct Row {
    day: String,
    sid: String,
    cwd: String,
    #[serde(default)]
    label: String,
    model: String,
    #[serde(flatten)]
    usage: Usage,
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct Usage {
    input: i64,
    output: i64,
    cache_read: i64,
    cache_creation: i64,
    requests: i64,
    first: i64,
    last: i64,
    seconds: f64,
    timed: i64,
}

impl Usage {
    fn add(&mut self, other: &Self) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_creation += other.cache_creation;
        self.requests += other.requests;
        if self.first == 0 || other.first < self.first {
            self.first = other.first;
        }
        self.last = self.last.max(other.last);
        self.seconds += other.seconds;
        self.timed += other.timed;
    }
    fn total(&self) -> i64 {
        self.input + self.output + self.cache_read + self.cache_creation
    }
    fn hit_rate(&self) -> f64 {
        let denominator = self.input + self.cache_read + self.cache_creation;
        if denominator > 0 {
            (self.cache_read as f64 / denominator as f64 * 10000.).round() / 10000.
        } else {
            0.
        }
    }
}

impl History {
    pub(super) fn load(cache: &Path) -> Self {
        let mut history: Self = std::fs::read(cache.with_extension("daily.json"))
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default();
        for (key, file) in &mut history.files {
            if file.origin.is_empty() {
                file.origin = legacy_origin(file.source, key);
            }
        }
        history
    }

    pub(super) fn save(&self, cache: &Path) -> std::io::Result<()> {
        let path = cache.with_extension("daily.json");
        let tmp = cache.with_extension(format!("daily.tmp-{}", std::process::id()));
        let data = serde_json::to_vec(self)?;
        std::fs::write(&tmp, data)?;
        std::fs::rename(tmp, path)
    }

    /// During v5 migration, reuse the complete request cache if the log
    /// starts inside its retention window. A missing or ambiguous timestamp
    /// falls back to a one-time replay to recover pruned records.
    pub(super) fn prepare_log(
        &mut self,
        key: &str,
        state: &FileState,
        metadata: &Metadata,
        cutoff: i64,
    ) -> bool {
        use std::io::{BufRead, BufReader, Read};
        if self.files.contains_key(key) {
            return self.matches(key, state.offset);
        }
        let start = std::fs::File::open(key).ok().and_then(|file| {
            let line = BufReader::new(file.take(16 * 1024)).lines().next()?.ok()?;
            match state.source {
                Source::Codex | Source::Omp | Source::Pi => super::codex_timestamp(&line),
                Source::Kimi | Source::KimiWork => {
                    let row: Value = serde_json::from_str(&line).ok()?;
                    normalize_ts(row.get("time")?.as_f64()? as i64)
                }
                Source::ZCode | Source::Dsh => None,
            }
        });
        if start.is_some_and(|ts| ts >= cutoff) {
            self.update(key, state, metadata, 0, true);
            return true;
        }
        false
    }

    /// Offset mismatches require replay. Never count the same prefix twice.
    pub(super) fn matches_zcode(&self, key: &str, state: &FileState) -> bool {
        self.files.get(key).is_some_and(|file| {
            file.offset == state.offset && file.pending_rows == state.pending_rows
        })
    }

    pub(super) fn matches(&self, key: &str, offset: i64) -> bool {
        self.files
            .get(key)
            .is_some_and(|entry| entry.offset == offset)
    }

    pub(super) fn seed_missing(
        &mut self,
        files: &HashMap<String, FileState>,
        metadata: &Metadata,
    ) -> bool {
        let mut changed = false;
        for (key, state) in files {
            if !state.records.is_empty() && !self.files.contains_key(key) {
                self.update(key, state, metadata, 0, true);
                changed = true;
            }
        }
        changed
    }

    pub(super) fn update(
        &mut self,
        key: &str,
        state: &FileState,
        metadata: &Metadata,
        from: usize,
        replace: bool,
    ) {
        let file = self
            .files
            .entry(key.to_owned())
            .or_insert_with(|| FileDays {
                source: state.source,
                origin: state.origin.clone(),
                pending_rows: Vec::new(),
                offset: 0,
                rows: Vec::new(),
            });
        file.pending_rows.clone_from(&state.pending_rows);
        file.offset = state.offset;
        file.source = state.source;
        file.origin.clone_from(&state.origin);
        if replace {
            file.rows.clear();
        }
        let mut positions: HashMap<_, _> = file
            .rows
            .iter()
            .enumerate()
            .map(|(i, r)| ((r.day.clone(), r.sid.clone(), r.model.clone()), i))
            .collect();
        for record in &state.records[from..] {
            let Some(ts) = normalize_ts(record.ts) else {
                continue;
            };
            let Some(at) = Local.timestamp_opt(ts, 0).single() else {
                continue;
            };
            let day = at.date_naive().to_string();
            let key = (day.clone(), record.sid.clone(), record.model.clone());
            let index = *positions.entry(key).or_insert_with(|| {
                file.rows.push(Row {
                    day,
                    sid: record.sid.clone(),
                    model: record.model.clone(),
                    ..Row::default()
                });
                file.rows.len() - 1
            });
            let row = &mut file.rows[index];
            let cwd = session_work_dir(
                state.cwds.get(&record.sid),
                metadata.dir(&state.origin, &record.sid),
            );
            if cwd != "(unknown)" {
                row.cwd = cwd.to_string();
            }
            if let Some(label) = metadata.label(&state.origin, &record.sid) {
                row.label.clone_from(label);
            }
            row.usage.add(&Usage {
                input: record.input,
                output: record.output,
                cache_read: record.cache_read,
                cache_creation: record.cache_creation,
                requests: 1,
                first: ts,
                last: ts,
                seconds: record.gen_seconds.max(0.),
                timed: if record.gen_seconds > 0. {
                    record.output
                } else {
                    0
                },
            });
        }
    }

    pub(super) fn resolve_metadata(&mut self, metadata: &Metadata) -> bool {
        let mut changed = false;
        for file in self.files.values_mut() {
            for row in &mut file.rows {
                if let Some(cwd) = metadata.dir(&file.origin, &row.sid) {
                    if is_generic_work_dir(&row.cwd) && !is_generic_work_dir(cwd) {
                        row.cwd.clone_from(cwd);
                        changed = true;
                    }
                }
                if let Some(label) = metadata.label(&file.origin, &row.sid) {
                    if row.label != *label {
                        row.label.clone_from(label);
                        changed = true;
                    }
                }
            }
        }
        changed
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Period {
    pub start: Option<NaiveDate>,
    pub end: NaiveDate,
}

impl Period {
    pub fn parse(params: &HashMap<String, String>, today: NaiveDate) -> Result<Self, &'static str> {
        let date = |key| {
            params
                .get(key)
                .and_then(|v| NaiveDate::parse_from_str(v, "%Y-%m-%d").ok())
        };
        let kind = params.get("range").map(String::as_str).unwrap_or("all");
        let (start, end) = match kind {
            "all" => (None, today),
            "7" | "30" | "90" | "365" => (
                today.checked_sub_days(Days::new(kind.parse::<u64>().unwrap() - 1)),
                today,
            ),
            "custom" => (
                Some(date("from").ok_or("Invalid start date")?),
                date("to").ok_or("Invalid end date")?,
            ),
            _ => return Err("Unknown history range"),
        };
        if end > today
            || start
                .is_some_and(|day| day > end || day < NaiveDate::from_ymd_opt(2000, 1, 1).unwrap())
        {
            return Err("Invalid history range");
        }
        Ok(Self { start, end })
    }
}

#[derive(Debug, Clone)]
pub struct Page {
    index: usize,
    sort: String,
    ascending: bool,
    group: String,
    generation_rate: bool,
}

impl Page {
    pub fn parse(params: &HashMap<String, String>) -> Option<Self> {
        let index = params.get("page")?.parse::<usize>().unwrap_or(1).max(1);
        let option = |name: &str, keys: &[&str]| {
            params
                .get(name)
                .filter(|s| keys.contains(&s.as_str()))
                .cloned()
                .unwrap_or_else(|| keys[0].to_string())
        };
        Some(Self {
            index,
            sort: option("sort", &["total", "last", "requests", "rate"]),
            group: option("group", &["none", "project", "agent"]),
            ascending: option("order", &["desc", "asc"]) == "asc",
            generation_rate: option("speed", &["gen", "throughput"]) == "gen",
        })
    }
}

#[derive(Default)]
struct Session<'a> {
    sid: &'a str,
    key: String,
    cwd: &'a str,
    project: String,
    cli: &'static str,
    models: BTreeSet<&'a str>,
    usage: Usage,
}

impl Session<'_> {
    fn group(&self, group: &str) -> &str {
        match group {
            "project" => &self.project,
            "agent" => self.cli,
            _ => "",
        }
    }
    fn rate(&self, generation: bool) -> Option<f64> {
        let u = &self.usage;
        let (tokens, seconds) = if generation {
            (u.timed, u.seconds)
        } else {
            (u.output, (u.last - u.first) as f64)
        };
        (seconds > 0.).then(|| (tokens as f64 / seconds * 100.).round() / 100.)
    }
    fn value(&self, query: &Page) -> f64 {
        match query.sort.as_str() {
            "rate" => query
                .generation_rate
                .then(|| self.rate(true))
                .flatten()
                .or_else(|| self.rate(false))
                .unwrap_or(0.),
            "last" => self.usage.last as f64,
            "requests" => self.usage.requests as f64,
            _ => self.usage.total() as f64,
        }
    }
}

const PAGE_SIZE: usize = 100;

impl History {
    fn rows<'a>(
        &'a self,
        agent: &'a str,
        period: Period,
    ) -> impl Iterator<Item = (Source, &'a str, &'a Row)> {
        let start = period.start.map(|day| day.to_string()).unwrap_or_default();
        let end = period.end.to_string();
        self.files
            .values()
            .flat_map(|file| {
                file.rows
                    .iter()
                    .map(move |r| (file.source, file.origin.as_str(), r))
            })
            .filter(move |(source, _, row)| {
                row.day >= start && row.day <= end && (agent == "all" || cli_of(*source) == agent)
            })
    }

    pub(super) fn sessions(&self, period: Period, agent: &str, query: &Page) -> Value {
        let mut sessions: HashMap<(&str, &str), Session> = HashMap::new();
        let mut total = 0;
        for (source, origin, row) in self.rows(agent, period) {
            let s = sessions.entry((origin, &row.sid)).or_default();
            if s.usage.requests == 0 || (row.usage.last, &*row.cwd) > (s.usage.last, s.cwd) {
                s.sid = &row.sid;
                s.key = session_key(origin, &row.sid);
                s.cwd = if row.cwd.is_empty() {
                    "(unknown)"
                } else {
                    &row.cwd
                };
                s.project = session_project_name(s.cwd, Some(row.label.as_str()));
                s.cli = cli_of(source);
            }
            s.usage.add(&row.usage);
            s.models.insert(&row.model);
            total += row.usage.total();
        }
        // Sort and compute denominators before paging, including groups that
        // continue across page boundaries.
        let mut rows: Vec<_> = sessions.into_values().collect();
        let mut groups = HashMap::<String, (i64, i64, usize)>::new();
        for s in &rows {
            let g = groups.entry(s.group(&query.group).to_owned()).or_default();
            g.0 = g.0.max(s.usage.last);
            g.1 += s.usage.total();
            g.2 += 1;
        }
        rows.sort_by(|a, b| {
            let (ak, bk) = (a.group(&query.group), b.group(&query.group));
            let (ag, bg) = (groups[ak], groups[bk]);
            bg.0.cmp(&ag.0)
                .then_with(|| bg.1.cmp(&ag.1))
                .then_with(|| ak.cmp(bk))
                .then_with(|| {
                    let ord = a.value(query).total_cmp(&b.value(query));
                    if query.ascending {
                        ord
                    } else {
                        ord.reverse()
                    }
                })
                .then_with(|| a.key.cmp(&b.key))
        });
        let count = rows.len();
        let page = query.index.min(count.div_ceil(PAGE_SIZE).max(1));
        let items: Vec<_> = rows
            .iter()
            .skip((page - 1) * PAGE_SIZE)
            .take(PAGE_SIZE)
            .map(|s| {
                let u = &s.usage;
                let group = groups[s.group(&query.group)];
                json!({
                    "session_id":s.sid, "session_key":s.key, "agent":s.cli, "cli":s.cli, "project":s.project,
                    "work_dir":s.cwd, "models":s.models, "first":u.first, "last":u.last,
                    "requests":u.requests, "total":u.total(), "input":u.input, "output":u.output,
                    "cache_read":u.cache_read, "cache_creation":u.cache_creation,
                    "gen_rate":s.rate(true), "rate":s.rate(false), "group_count":group.2, "group_total":group.1,
                })
            })
            .collect();
        json!({"sessions":items,"session_count":count,"session_total":total,"page":page,"page_size":PAGE_SIZE})
    }

    pub(super) fn report(&self, period: Period, agent: &str) -> Value {
        let mut daily = BTreeMap::<&str, Usage>::new();
        let mut by_model = HashMap::<&str, HashMap<&str, i64>>::new();
        let mut models = BTreeMap::<&str, i64>::new();
        let mut projects = BTreeMap::<String, BTreeMap<String, i64>>::new();
        for (_, _, row) in self.rows(agent, period) {
            daily.entry(&row.day).or_default().add(&row.usage);
            let tokens = row.usage.total();
            *by_model
                .entry(&row.day)
                .or_default()
                .entry(&row.model)
                .or_default() += tokens;
            *models.entry(&row.model).or_default() += tokens;
            let cwd = if row.cwd.is_empty() {
                "(unknown)"
            } else {
                &row.cwd
            };
            let project = session_project_name(cwd, Some(row.label.as_str()));
            *projects
                .entry(project)
                .or_default()
                .entry(normalize_work_dir(cwd))
                .or_default() += tokens;
        }
        let first = period
            .start
            .or_else(|| daily.keys().next()?.parse().ok())
            .unwrap_or(period.end);
        let days: Vec<_> = first
            .iter_days()
            .take_while(|d| *d <= period.end)
            .map(|d| d.to_string())
            .collect();
        let mut ranks: Vec<_> = models.into_iter().collect();
        ranks.sort_by_key(|(_, tokens)| std::cmp::Reverse(*tokens));
        let names: Vec<_> = ranks.iter().map(|(m, _)| *m).collect();
        let model_rank: Vec<_> = ranks
            .iter()
            .map(|(m, n)| json!({"model":m,"total":n}))
            .collect();
        let mut ranked: Vec<_> = projects
            .into_iter()
            .map(|(name, paths)| {
                let total = paths.values().sum::<i64>();
                let path = paths.into_iter().max_by_key(|(_, n)| *n).map(|(p, _)| p);
                (name, total, path)
            })
            .collect();
        ranked.sort_by_key(|(_, total, _)| std::cmp::Reverse(*total));
        let project_rank: Vec<_> = ranked
            .iter()
            .map(|(name, total, path)| json!({"name":name,"total":total,"path":path}))
            .collect();
        let mut calendar = vec![];
        let mut daily_out = vec![];
        let mut daily_model = BTreeMap::new();
        for day in &days {
            let b = daily.get(day.as_str()).cloned().unwrap_or_default();
            if b.requests > 0 {
                calendar.push(json!([day, b.total(), b.requests]));
            }
            daily_out.push(json!({"date":day,"input":b.input,"output":b.output,"cache_read":b.cache_read,
                "cache_creation":b.cache_creation,"total":b.total(),"requests":b.requests,"cache_hit_rate":b.hit_rate()}));
            if let Some(values) = by_model.get(day.as_str()) {
                daily_model.insert(
                    day,
                    names
                        .iter()
                        .map(|m| values.get(m).copied().unwrap_or(0))
                        .collect::<Vec<_>>(),
                );
            }
        }
        let range = [first.to_string(), period.end.to_string()];
        json!({"days":days.len(),"date_range":range,"day_list":days,"daily":daily_out,
            "calendar":{"range":range,"days":calendar},"models":names,"model_rank":model_rank,
            "daily_model":daily_model,"project_rank":project_rank})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queries_validate_both_ends_and_include_today() {
        let today = NaiveDate::from_ymd_opt(2024, 3, 1).unwrap();
        assert_eq!(Period::parse(&HashMap::new(), today).unwrap().start, None);
        let mut p = HashMap::from([("range".into(), "7".into())]);
        assert_eq!(
            Period::parse(&p, today).unwrap().start,
            Some(today - Days::new(6))
        );
        p.insert("range".into(), "custom".into());
        assert!(Period::parse(&p, today).is_err());
        p.insert("from".into(), "2024-02-29".into());
        p.insert("to".into(), "2024-03-02".into());
        assert!(Period::parse(&p, today).is_err());
        p.insert("to".into(), "2024-02-27".into());
        assert!(Period::parse(&p, today).is_err());
        p.insert("to".into(), "2024-02-29".into());
        assert!(Period::parse(&p, today).is_ok());
        p.insert("from".into(), "2023-02-29".into());
        assert!(Period::parse(&p, today).is_err());
    }

    #[test]
    fn session_pages_sort_the_whole_range_and_report_complete_group_totals() {
        let mut history = History::default();
        let rows = (1..=531)
            .map(|i| Row {
                sid: format!("s{i}"),
                day: "2026-02-15".into(),
                cwd: "/test/project".into(),
                label: String::new(),
                model: "gpt".into(),
                usage: Usage {
                    output: i,
                    requests: 1,
                    first: 100,
                    last: 101,
                    timed: i,
                    seconds: (i * i) as f64,
                    ..Usage::default()
                },
            })
            .collect();
        history.files.insert(
            "log".into(),
            FileDays {
                pending_rows: Vec::new(),
                offset: 1,
                origin: "test".into(),
                source: Source::Codex,
                rows,
            },
        );
        let period = Period {
            start: None,
            end: NaiveDate::from_ymd_opt(2026, 3, 1).unwrap(),
        };
        let mut query = Page {
            index: 60,
            sort: "total".into(),
            ascending: false,
            group: "project".into(),
            generation_rate: true,
        };
        let result = history.sessions(period, "all", &query);
        assert_eq!(result["page"], 6);
        assert_eq!(result["session_count"], 531);
        assert_eq!(result["session_total"], 531 * 532 / 2);
        assert_eq!(result["sessions"].as_array().unwrap().len(), 31);
        assert_eq!(result["sessions"][0]["total"], 31);
        assert_eq!(result["sessions"][30]["group_count"], 531);
        assert_eq!(result["sessions"][30]["group_total"], 531 * 532 / 2);
        query.ascending = true;
        let result = history.sessions(period, "all", &query);
        assert_eq!(result["sessions"][30]["total"], 531);
        query.sort = "rate".into();
        query.ascending = false;
        query.index = 1;
        assert_eq!(
            history.sessions(period, "all", &query)["sessions"][0]["total"],
            1
        );
        query.generation_rate = false;
        assert_eq!(
            history.sessions(period, "all", &query)["sessions"][0]["total"],
            531
        );
    }
}

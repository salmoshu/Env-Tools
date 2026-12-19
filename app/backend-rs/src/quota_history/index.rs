//! Index the hot and archived JSONL files independently. An append decodes
//! only new complete observations. Rotation, a changed prefix or a replacement
//! rebuilds that file. No prompt or credential material is indexed.
use super::Row;
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

type Key = (String, String, String);
type Rows = Arc<Vec<Row>>;
type Buckets = BTreeMap<Key, Rows>;

#[derive(Clone, Copy, PartialEq, Eq)]
struct Version {
    len: u64,
    modified: Option<SystemTime>,
    created: Option<SystemTime>,
}

#[derive(Default)]
struct Index {
    version: Option<Version>,
    tail: Vec<u8>,
    rows: Buckets,
    #[cfg(test)]
    parsed: usize,
}

fn suffix(file: &mut File, end: u64) -> io::Result<Vec<u8>> {
    let n = end.min(256);
    file.seek(SeekFrom::Start(end - n))?;
    let mut suffix = vec![0; n as usize];
    file.read_exact(&mut suffix)?;
    Ok(suffix)
}

impl Index {
    fn refresh(&mut self, path: &Path) -> io::Result<()> {
        let meta = match path.metadata() {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                *self = Self::default();
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        if !meta.is_file() {
            return Err(io::Error::other("quota history is not a regular file"));
        }
        let next = Version {
            len: meta.len(),
            modified: meta.modified().ok(),
            created: meta.created().ok(),
        };
        if self.version == Some(next) && next.modified.is_some() {
            return Ok(());
        }
        let mut file = File::open(path)?;
        let mut offset = 0;
        if let Some(old) = self.version {
            if old.len < next.len
                && old.created == next.created
                && self.tail.last() == Some(&b'\n')
                && suffix(&mut file, old.len)? == self.tail
            {
                offset = old.len;
            }
        }
        let tail = suffix(&mut file, next.len)?;
        file.seek(SeekFrom::Start(offset))?;
        let mut delta = BTreeMap::<Key, Vec<Row>>::new();
        for line in BufReader::new(file.take(next.len - offset)).lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let Ok(row) = serde_json::from_str::<Row>(&line) else {
                continue;
            };
            if !row.valid() {
                continue;
            }
            let key = (row.p.clone(), row.a.clone(), row.scope.clone());
            delta.entry(key).or_default().push(row);
            #[cfg(test)]
            {
                self.parsed += 1;
            }
        }
        if offset == 0 {
            self.rows.clear();
        }
        for (key, mut extra) in delta {
            let rows = Arc::make_mut(self.rows.entry(key).or_default());
            extra.sort_by_key(|r| r.ts);
            let reorder = rows.last().is_some_and(|r| r.ts > extra[0].ts);
            rows.append(&mut extra);
            if reorder {
                rows.sort_by_key(|r| r.ts);
            }
        }
        self.tail = tail;
        self.version = Some(next);
        Ok(())
    }
}

fn with_index<T>(path: &Path, read: impl FnOnce(&Buckets) -> T) -> io::Result<T> {
    static FILES: OnceLock<Mutex<HashMap<PathBuf, Index>>> = OnceLock::new();
    let mut files = FILES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if files.len() >= 8 && !files.contains_key(path) {
        files.clear();
    }
    let index = files.entry(path.to_owned()).or_default();
    index.refresh(path)?;
    Ok(read(&index.rows))
}

pub(super) fn rows(path: &Path, provider: &str, account: &str, scope: &str) -> io::Result<Rows> {
    let key = (provider.into(), account.into(), scope.into());
    with_index(path, |rows| rows.get(&key).cloned().unwrap_or_default())
}

pub(super) fn accounts(path: &Path, scope: &str) -> io::Result<Vec<(String, String)>> {
    with_index(path, |rows| {
        rows.keys()
            .filter(|(_, _, s)| s == scope)
            .map(|(provider, id, _)| (provider.clone(), id.clone()))
            .collect()
    })
}

/// A weak pointer is invalidated by Arc::make_mut on the next append to
/// *this account*. Changes to another account do not invalidate the chart.
pub(super) struct WeeklyMemo {
    query: String,
    versions: [Option<std::sync::Weak<Vec<Row>>>; 2],
    counts: [usize; 2],
}

static CHARTS: Mutex<std::collections::VecDeque<(WeeklyMemo, serde_json::Value)>> =
    Mutex::new(std::collections::VecDeque::new());

impl WeeklyMemo {
    pub fn new(query: String, recent: &Rows, archive: &Rows, at: i64) -> Self {
        let rows = [recent, archive];
        Self {
            query,
            versions: rows.map(|r| (!r.is_empty()).then(|| Arc::downgrade(r))),
            counts: rows.map(|r| r.partition_point(|row| row.ts <= at)),
        }
    }

    pub fn lookup(&self) -> Option<serde_json::Value> {
        let charts = CHARTS.lock().unwrap_or_else(|e| e.into_inner());
        charts
            .iter()
            .find(|(key, _)| {
                self.query == key.query
                    && self.counts == key.counts
                    && self
                        .versions
                        .iter()
                        .zip(&key.versions)
                        .all(|(current, previous)| match (current, previous) {
                            (None, None) => true,
                            (Some(a), Some(b)) => a.ptr_eq(b),
                            _ => false,
                        })
            })
            .map(|(_, chart)| chart.clone())
    }

    pub fn store(self, chart: serde_json::Value) -> serde_json::Value {
        let mut charts = CHARTS.lock().unwrap_or_else(|e| e.into_inner());
        charts.retain(|(key, _)| self.query != key.query);
        if charts.len() >= 12 {
            charts.pop_front();
        }
        charts.push_back((self, chart.clone()));
        chart
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn unchanged_reads_do_not_reparse_and_append_updates_only_its_bucket() {
        let dir = std::env::temp_dir().join(format!("quota-index-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("samples.jsonl");
        let line = |n| {
            format!("{{\"ts\":{n},\"p\":\"kimi\",\"a\":\"work\",\"win\":18000,\"pct\":10,\"el\":10,\"tok\":20}}\n")
        };
        std::fs::write(&path, line(300)).unwrap();
        let mut index = Index::default();
        index.refresh(&path).unwrap();
        index.refresh(&path).unwrap();
        assert_eq!(index.parsed, 1);
        let query = || "fixture".to_owned();
        let old = index.rows.values().next().unwrap();
        let memo = WeeklyMemo::new(query(), old, &Rows::default(), 500);
        memo.store(serde_json::json!({"ok":true}));
        assert!(WeeklyMemo::new(query(), old, &Rows::default(), 500)
            .lookup()
            .is_some());
        File::options()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(line(200).as_bytes())
            .unwrap();
        index.refresh(&path).unwrap();
        assert_eq!(index.parsed, 2);
        assert!(WeeklyMemo::new(
            query(),
            index.rows.values().next().unwrap(),
            &Rows::default(),
            500
        )
        .lookup()
        .is_none());
        assert_eq!(index.rows.values().next().unwrap()[0].ts, 200);
        std::fs::write(&path, line(500)).unwrap();
        index.refresh(&path).unwrap();
        assert_eq!(index.parsed, 3);
        assert_eq!(index.rows.values().next().unwrap().len(), 1);
        assert_eq!(
            accounts(&path, "local").unwrap(),
            [("kimi".into(), "work".into())]
        );
        assert!(accounts(&path, "aggregate").unwrap().is_empty());
    }
}

//! The SQLite row ID tracks insertion order, not completion order.
//! Keep unfinished IDs across scans and restarts. Completed rows are emitted
//! once. Read both tables from a single SQLite snapshot, without copying WAL
//! files independently while another process is writing.
use super::TurnRecord;
use rusqlite::{Connection, OpenFlags};
use std::path::Path;
use std::time::Duration;

#[derive(Default)]
pub(super) struct Batch {
    pub high: i64,
    pub pending: Vec<i64>,
    pub cwds: Vec<(String, String)>,
    pub records: Vec<TurnRecord>,
    pub reset: bool,
}

pub(super) fn scan(path: &Path, high: i64, pending: &[i64]) -> rusqlite::Result<Batch> {
    let mut conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    conn.busy_timeout(Duration::from_millis(500))?;
    let tx = conn.transaction()?;
    let result = query(&tx, high, pending)?;
    tx.commit()?;
    Ok(result)
}

fn query(conn: &Connection, high: i64, pending: &[i64]) -> rusqlite::Result<Batch> {
    let max: i64 = conn.query_row("SELECT COALESCE(MAX(rowid),0) FROM model_usage", [], |r| {
        r.get(0)
    })?;
    let reset = high > max;
    let high = if reset { 0 } else { high };
    let mut batch = Batch {
        high,
        reset,
        ..Batch::default()
    };
    let mut sessions = conn.prepare(
        "SELECT id, directory FROM session WHERE directory IS NOT NULL AND directory != ''",
    )?;
    for row in sessions.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))? {
        batch.cwds.push(row?);
    }
    // One JSON parameter also works for thousands of unfinished rows.
    let pending = serde_json::to_string(pending).expect("integers are JSON values");
    let mut stmt = conn.prepare(
        "SELECT rowid, session_id, model_id, completed_at, input_tokens, output_tokens,
               cache_read_input_tokens, cache_creation_input_tokens, duration_ms, time_to_first_token_ms
         FROM model_usage
         WHERE rowid > ?1 OR rowid IN (SELECT value FROM json_each(?2))
         ORDER BY rowid"
    )?;
    let mut rows = stmt.query(rusqlite::params![high, pending])?;
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        batch.high = batch.high.max(id);
        let Some(ts) = row.get::<_, Option<i64>>(3)? else {
            batch.pending.push(id);
            continue;
        };
        let tokens = |index| -> rusqlite::Result<i64> {
            Ok(row
                .get::<usize, Option<i64>>(index)?
                .unwrap_or_default()
                .max(0))
        };
        let duration = row.get::<_, Option<i64>>(8)?;
        let ttft = row.get::<_, Option<i64>>(9)?;
        let gen_ms = duration
            .zip(ttft)
            .map(|(d, t)| d.saturating_sub(t).max(0))
            .unwrap_or_default();
        batch.records.push(TurnRecord {
            ts,
            sid: row.get(1)?,
            model: row.get(2)?,
            input: tokens(4)?,
            output: tokens(5)?,
            cache_read: tokens(6)?,
            cache_creation: tokens(7)?,
            quota_account: None,
            gen_seconds: gen_ms as f64 / 1000.0,
        });
    }
    Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;
    const SCHEMA: &str = "
        CREATE TABLE session(id TEXT, directory TEXT);
        INSERT INTO session VALUES ('demo', '/work/demo');
        CREATE TABLE model_usage(
          session_id TEXT, model_id TEXT, completed_at INTEGER,
          input_tokens INTEGER, output_tokens INTEGER,
          cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER,
          duration_ms INTEGER, time_to_first_token_ms INTEGER);
        INSERT INTO model_usage VALUES ('demo','first',NULL,5,10,0,0,1600,600);
        INSERT INTO model_usage VALUES ('demo','second',1770000000000,12,17,0,0,1000,200);";

    #[test]
    fn a_late_completion_is_retried_once_and_a_deleted_request_leaves_no_cursor() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        let a = query(&conn, 0, &[]).unwrap();
        assert_eq!(a.high, 2);
        assert_eq!(a.pending, [1]);
        assert_eq!(a.records.len(), 1);
        assert_eq!(a.records[0].model, "second");
        conn.execute_batch(
            "UPDATE model_usage SET completed_at=1770000001000 WHERE rowid=1;
                           INSERT INTO model_usage DEFAULT VALUES;",
        )
        .unwrap();
        let b = query(&conn, a.high, &a.pending).unwrap();
        assert_eq!(b.pending, [3]);
        assert_eq!(b.records.len(), 1);
        assert_eq!(b.records[0].model, "first");
        assert_eq!(b.records[0].gen_seconds, 1.0);
        conn.execute_batch(
            "INSERT INTO model_usage DEFAULT VALUES; DELETE FROM model_usage WHERE rowid=3;",
        )
        .unwrap();
        let c = query(&conn, b.high, &b.pending).unwrap();
        assert!(c.records.is_empty());
        assert_eq!(c.pending, [4]);
        conn.execute_batch("DELETE FROM model_usage WHERE rowid>1;")
            .unwrap();
        let d = query(&conn, c.high, &c.pending).unwrap();
        assert!(d.reset);
        assert_eq!(d.records.len(), 1);
    }

    #[test]
    fn wal_and_scan_cache_resume_pending_rows_and_keep_the_daily_index_in_sync() {
        use crate::analytics::{AnalyticsState, Page, Period};
        use chrono::TimeZone;
        let home = std::env::temp_dir().join(format!(
            "zcode-fixture-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = home.join(".zcode/cli/db/db.sqlite");
        let cache = home.join("cache.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let now = chrono::Local.timestamp_opt(1770000020, 0).unwrap();
        let scan = |engine: &mut AnalyticsState| {
            engine.scan(&[], &[], std::slice::from_ref(&home), now.timestamp())
        };
        let mut engine = AnalyticsState::default();
        assert!(scan(&mut engine));
        assert_eq!(engine.rolling_quota_tokens("glm", 0), 29);
        engine.save_cache(&cache);
        db.execute_batch("UPDATE model_usage SET completed_at=1770000001000 WHERE rowid=1;")
            .unwrap();
        let mut resumed = AnalyticsState::default();
        resumed.hydrate_once(&cache);
        assert!(scan(&mut resumed));
        assert!(!scan(&mut resumed));
        assert_eq!(resumed.rolling_quota_tokens("glm", 0), 44);
        let page = Page::parse(&std::collections::HashMap::from([(
            "page".into(),
            "1".into(),
        )]))
        .unwrap();
        let period = Period {
            start: None,
            end: now.date_naive(),
        };
        let history = resumed.history_report(period, Some(&page), "zcode", now, "monday");
        assert_eq!(history["session_total"], 44);
        assert_eq!(history["sessions"][0]["requests"], 2);
    }
}

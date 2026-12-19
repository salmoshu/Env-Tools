use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Default)]
pub(crate) struct LauncherSessions {
    pub(crate) dirs: HashMap<String, String>,
    pub(crate) labels: HashMap<String, String>,
}

impl LauncherSessions {
    fn insert(&mut self, native_id: &str, work_dir: Option<String>, label: &str) {
        let native_id = native_id.trim();
        if native_id.is_empty() {
            return;
        }
        let mut ids = vec![native_id.to_string()];
        let bare = native_id.strip_prefix("codex-").unwrap_or(native_id);
        if bare != native_id {
            ids.push(bare.to_string());
        } else {
            ids.push(format!("codex-{bare}"));
        }
        for id in ids {
            if let Some(dir) = &work_dir {
                self.dirs.entry(id.clone()).or_insert_with(|| dir.clone());
            }
            self.labels
                .entry(id)
                .and_modify(|current| {
                    if matches!(current.as_str(), "Mira" | "T3 Code" | "Orca")
                        && !matches!(label, "Mira" | "T3 Code" | "Orca")
                    {
                        *current = label.to_string();
                    }
                })
                .or_insert_with(|| label.to_string());
        }
    }
}

fn display_label(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty()
        || text.eq_ignore_ascii_case("unknown")
        || text.eq_ignore_ascii_case("(unknown)")
    {
        return None;
    }
    let mut chars = text.chars();
    let shortened: String = chars.by_ref().take(48).collect();
    if chars.next().is_some() {
        Some(format!("{}…", shortened.trim_end()))
    } else {
        Some(shortened)
    }
}

pub(crate) fn launcher_for_dir(raw: &str) -> Option<&'static str> {
    let path = raw.trim().replace('\\', "/").to_lowercase();
    if path.split('/').any(|part| part == ".mirasim") {
        Some("Mira")
    } else if path
        .split('/')
        .any(|part| matches!(part, ".t3" | ".t3code"))
    {
        Some("T3 Code")
    } else if path.split('/').any(|part| part == ".orca") {
        Some("Orca")
    } else {
        None
    }
}

pub(crate) fn is_generic_work_dir(raw: &str) -> bool {
    let name = raw.trim().trim_end_matches(['/', '\\']);
    let lower = name.to_lowercase();
    matches!(
        lower.as_str(),
        "" | "." | "unknown" | "(unknown)" | "default-workspace"
    ) || lower.ends_with("/default-workspace")
        || lower.ends_with("\\default-workspace")
        || (name.len() == 2 && name.ends_with(':'))
        || launcher_for_dir(name).is_some()
}

fn work_dir(raw: &str) -> Option<String> {
    let text = raw.trim();
    if is_generic_work_dir(text) {
        return None;
    }
    Some(text.to_string())
}

fn open_readonly(path: &Path) -> Option<Connection> {
    if !path.is_file() {
        return None;
    }
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    connection.busy_timeout(Duration::from_millis(100)).ok()?;
    Some(connection)
}

fn read_metadata(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

#[derive(Clone)]
struct MiraRecord {
    native_id: String,
    session_id: Option<String>,
    dir: Option<String>,
}

type Stamp = Option<(u64, std::time::SystemTime)>;
type Records = HashMap<PathBuf, (Stamp, MiraRecord)>;

fn stamp(path: &Path) -> Stamp {
    let info = path.metadata().ok()?;
    Some((info.len(), info.modified().ok()?))
}

fn read_record(file: PathBuf, cache: &mut Records) -> Option<MiraRecord> {
    let current = stamp(&file);
    if let Some((_, record)) = cache
        .get(&file)
        .filter(|(old, _)| current.is_some() && *old == current)
    {
        return Some(record.clone());
    }
    let value = read_metadata(&file)?;
    let session_id = value.get("sessionId").and_then(Value::as_str);
    let native_id = value
        .get("nativeSessionId")
        .and_then(Value::as_str)
        .or(session_id)?;
    let dir = ["workspacePath", "workdir"]
        .into_iter()
        .find_map(|key| value.get(key).and_then(Value::as_str).and_then(work_dir));
    let record = MiraRecord {
        native_id: native_id.to_string(),
        session_id: session_id.map(str::to_owned),
        dir,
    };
    cache.insert(file, (current, record.clone()));
    Some(record)
}

fn load_mira(root: &Path, output: &mut LauncherSessions, records_cache: &mut Records) {
    let assistants = read_metadata(&root.join("chat/assistants.json")).unwrap_or_default();
    let bots: HashMap<&str, &str> = assistants
        .get("assistants")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|bot| Some((bot.get("id")?.as_str()?, bot.get("name")?.as_str()?)))
        .collect();
    let dispatch = read_metadata(&root.join("chat/assistants/sessions.json")).unwrap_or_default();
    let dispatch = dispatch.get("sessions").and_then(Value::as_object);
    let bot_name = |agent: &str, session: &str| {
        let key = format!("{agent}:{session}");
        let entry =
            dispatch.and_then(|sessions| sessions.get(&key).or_else(|| sessions.get(session)))?;
        bots.get(entry.get("assistantId")?.as_str()?)
            .copied()
            .and_then(display_label)
    };
    let sessions = root.join("sessions");
    if let Ok(agents) = std::fs::read_dir(sessions) {
        for agent in agents.flatten() {
            let Ok(records) = std::fs::read_dir(agent.path()) else {
                continue;
            };
            let agent = agent.file_name();
            let agent = agent.to_string_lossy();
            for record in records.flatten() {
                let Some(entry) = read_record(record.path().join("record.json"), records_cache)
                else {
                    continue;
                };
                let label = entry
                    .session_id
                    .as_deref()
                    .and_then(|id| bot_name(&agent, id))
                    .or_else(|| bot_name(&agent, &entry.native_id));
                output.insert(
                    &entry.native_id,
                    entry.dir,
                    label.as_deref().unwrap_or("Mira"),
                );
            }
        }
    }

    let agent_homes = root.join("agent-homes");
    if let Ok(homes) = std::fs::read_dir(agent_homes) {
        for home in homes.flatten() {
            let Ok(text) = std::fs::read_to_string(home.path().join("session_index.jsonl")) else {
                continue;
            };
            for line in text.lines() {
                let Ok(value) = serde_json::from_str::<Value>(line) else {
                    continue;
                };
                let Some(native_id) = value.get("sessionId").and_then(Value::as_str) else {
                    continue;
                };
                let dir = value
                    .get("workDir")
                    .and_then(Value::as_str)
                    .and_then(work_dir);
                output.insert(native_id, dir, "Mira");
            }
        }
    }

    let plugin_index = root.join("plugin-index");
    if let Ok(files) = std::fs::read_dir(plugin_index) {
        for file in files.flatten() {
            let Ok(text) = std::fs::read_to_string(file.path()) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let workdirs = value.get("workdirs").and_then(Value::as_object);
            let keys = value.get("keys").and_then(Value::as_object);
            let session_keys: std::collections::HashSet<_> = [workdirs, keys]
                .into_iter()
                .flatten()
                .flat_map(|items| items.keys())
                .collect();
            for key in session_keys {
                let Some((agent, native_id)) = key.split_once(':') else {
                    continue;
                };
                if !matches!(agent, "kimi" | "codex" | "dsh" | "pi") {
                    continue;
                }
                let dir = workdirs
                    .and_then(|items| items.get(key))
                    .and_then(Value::as_str)
                    .and_then(work_dir);
                let label = bot_name(agent, native_id);
                output.insert(native_id, dir, label.as_deref().unwrap_or("Mira"));
            }
        }
    }
}

fn load_t3(connection: &Connection, output: &mut LauncherSessions) {
    let queries = [
        "SELECT COALESCE(json_extract(pt.payload_json, '$.nativeThreadRef.nativeId'), \
                         json_extract(pt.payload_json, '$.nativeConversationHeadRef.nativeId')), \
                json_extract(ps.payload_json, '$.cwd'), COALESCE(NULLIF(TRIM(proj.title), ''), t.title), proj.workspace_root \
         FROM orchestration_v2_projection_provider_threads pt \
         LEFT JOIN orchestration_v2_projection_provider_sessions ps \
           ON ps.provider_session_id = json_extract(pt.payload_json, '$.providerSessionId') \
         LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id \
         LEFT JOIN projection_projects proj ON proj.project_id = t.project_id",
        "SELECT s.provider_thread_id, t.worktree_path, COALESCE(NULLIF(TRIM(proj.title), ''), t.title), proj.workspace_root \
         FROM projection_thread_sessions s \
         LEFT JOIN projection_threads t ON t.thread_id = s.thread_id \
         LEFT JOIN projection_projects proj ON proj.project_id = t.project_id \
         WHERE s.provider_thread_id IS NOT NULL",
        "SELECT s.provider_session_id, t.worktree_path, COALESCE(NULLIF(TRIM(proj.title), ''), t.title), proj.workspace_root \
         FROM projection_thread_sessions s \
         LEFT JOIN projection_threads t ON t.thread_id = s.thread_id \
         LEFT JOIN projection_projects proj ON proj.project_id = t.project_id \
         WHERE s.provider_session_id IS NOT NULL",
    ];
    for query in queries {
        let Ok(mut statement) = connection.prepare(query) else {
            continue;
        };
        let Ok(rows) = statement.query_map([], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        }) else {
            continue;
        };
        for (native_id, cwd, title, root) in rows.flatten() {
            let Some(native_id) = native_id else { continue };
            let dir = root
                .as_deref()
                .and_then(work_dir)
                .or_else(|| cwd.as_deref().and_then(work_dir));
            let label = title.as_deref().and_then(display_label);
            output.insert(&native_id, dir, label.as_deref().unwrap_or("T3 Code"));
        }
    }
}

fn load_orca(connection: &Connection, output: &mut LauncherSessions) {
    let Ok(mut statement) = connection.prepare("SELECT record_json FROM agent_session_records")
    else {
        return;
    };
    let Ok(rows) = statement.query_map([], |row| row.get::<_, String>(0)) else {
        return;
    };
    for text in rows.flatten() {
        let Ok(record) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let location = record.get("location");
        let workspace_id = location
            .and_then(|value| value.get("workspaceId"))
            .and_then(Value::as_str);
        let workspace_dir = workspace_id.and_then(|id| id.split_once("::").map(|(_, path)| path));
        let dir = ["worktreePath", "cwd"]
            .iter()
            .find_map(|key| {
                location
                    .and_then(|value| value.get(*key))
                    .and_then(Value::as_str)
                    .and_then(work_dir)
            })
            .or_else(|| workspace_dir.and_then(work_dir));
        let label = record
            .get("conversationName")
            .and_then(Value::as_str)
            .and_then(display_label)
            .or_else(|| {
                record
                    .pointer("/providerConversationTitle/title")
                    .and_then(Value::as_str)
                    .and_then(display_label)
            });
        let mut native_ids = Vec::new();
        if let Some(chain) = record.get("providerHandleChain").and_then(Value::as_array) {
            for item in chain {
                let Some(handle) = item.get("handle") else {
                    continue;
                };
                if let Some(id) = ["nativeId", "sessionId", "threadId"]
                    .iter()
                    .find_map(|key| handle.get(*key).and_then(Value::as_str))
                {
                    native_ids.push(id);
                }
            }
        }
        if let Some(id) = record.get("nativeSessionId").and_then(Value::as_str) {
            native_ids.push(id);
        }
        if let Some(id) = record
            .pointer("/providerConversationTitle/providerSessionId")
            .and_then(Value::as_str)
        {
            native_ids.push(id);
        }
        for native_id in native_ids {
            output.insert(native_id, dir.clone(), label.as_deref().unwrap_or("Orca"));
        }
    }
}

#[cfg(test)]
pub(crate) fn load_from_roots(home: &Path, roaming: &Path) -> LauncherSessions {
    load(home, roaming, &mut Records::default())
}

fn databases(home: &Path, roaming: &Path) -> Vec<(PathBuf, bool)> {
    let mut paths = vec![
        (home.join(".t3/userdata/statev2.sqlite"), true),
        (home.join(".t3code/userdata/statev2.sqlite"), true),
        (home.join(".config/orca/agent-session-domain.db"), false),
    ];
    let extra = roaming.join("orca/agent-session-domain.db");
    if extra != paths[2].0 {
        paths.push((extra, false));
    }
    paths
}

fn load(home: &Path, roaming: &Path, records: &mut Records) -> LauncherSessions {
    let mut output = LauncherSessions::default();
    load_mira(&home.join(".mirasim"), &mut output, records);
    for (path, is_t3) in databases(home, roaming) {
        if let Some(connection) = open_readonly(&path) {
            if is_t3 {
                load_t3(&connection, &mut output);
            } else {
                load_orca(&connection, &mut output);
            }
        }
    }
    output
}

/// A cheap change check avoids walking every Mira record or querying every
/// SQLite row every minute. Include WAL changes and a periodic reconciliation
/// for in-place edits to old record.json files that leave parent mtimes alone.
fn fingerprint(home: &Path, roaming: &Path) -> Vec<(PathBuf, Stamp)> {
    let root = home.join(".mirasim");
    let mut paths = vec![
        root.join("chat/assistants.json"),
        root.join("chat/assistants/sessions.json"),
    ];
    for (name, child) in [
        ("sessions", ""),
        ("agent-homes", "session_index.jsonl"),
        ("plugin-index", ""),
    ] {
        let folder = root.join(name);
        if let Ok(entries) = std::fs::read_dir(&folder) {
            for entry in entries.flatten() {
                paths.push(if child.is_empty() {
                    entry.path()
                } else {
                    entry.path().join(child)
                });
            }
        }
        paths.push(folder);
    }
    for (file, _) in databases(home, roaming) {
        let mut wal = file.as_os_str().to_owned();
        wal.push("-wal");
        paths.extend([file, PathBuf::from(wal)]);
    }
    paths.sort();
    paths
        .into_iter()
        .map(|p| {
            let s = stamp(&p);
            (p, s)
        })
        .collect()
}

#[derive(Default)]
struct CachedHome {
    checked: Option<Instant>,
    rebuilt: Option<Instant>,
    version: Vec<(PathBuf, Stamp)>,
    records: Records,
    sessions: Arc<LauncherSessions>,
}

impl CachedHome {
    fn get(&mut self, home: &Path, roaming: &Path) -> Arc<LauncherSessions> {
        if self
            .checked
            .is_some_and(|time| time.elapsed() < Duration::from_secs(30))
        {
            return self.sessions.clone();
        }
        let version = fingerprint(home, roaming);
        if version != self.version
            || !self
                .rebuilt
                .is_some_and(|t| t.elapsed() < Duration::from_secs(600))
        {
            self.sessions = Arc::new(load(home, roaming, &mut self.records));
            self.rebuilt = Some(Instant::now());
            self.version = version;
        }
        self.checked = Some(Instant::now());
        self.sessions.clone()
    }
}

pub(crate) fn launcher_sessions(home: &Path) -> Arc<LauncherSessions> {
    type Homes = HashMap<PathBuf, Arc<Mutex<CachedHome>>>;
    static CACHE: OnceLock<Mutex<Homes>> = OnceLock::new();
    // A slow remote home must not hold the cache lock for local queries.
    let slot = CACHE
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(home.to_owned())
        .or_default()
        .clone();
    let roaming = if home == crate::settings::local_home() {
        dirs::data_dir().unwrap_or_else(|| home.join("AppData/Roaming"))
    } else {
        home.join(".config")
    };
    let mut cached = slot.lock().unwrap_or_else(|e| e.into_inner());
    cached.get(home, &roaming)
}

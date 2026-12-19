//! A native ID is only meaningful inside one client and one account home.
//! Never send a local path to the renderer just to form a React row key.
use super::{cli_of, is_generic_work_dir, load_session_index, LauncherSessions, Source};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(super) fn origin(source: Source, root: &Path) -> String {
    let mut hash = blake3::Hasher::new();
    hash.update(cli_of(source).as_bytes());
    hash.update(b"\0");
    hash.update(root.as_os_str().as_encoded_bytes());
    hash.finalize().to_hex()[..24].to_string()
}

pub(super) fn session_key(origin: &str, sid: &str) -> String {
    format!("{origin}:{sid}")
}

/// For archived logs that disappeared before the index gained a source field.
/// Use the common session root so Kimi parent and child agents stay together.
pub(super) fn legacy_origin(source: Source, key: &str) -> String {
    let file = Path::new(key);
    let root = file
        .ancestors()
        .find(|p| p.file_name().is_some_and(|n| n == "sessions"));
    origin(source, root.unwrap_or(file))
}

#[derive(Default)]
pub(super) struct Metadata {
    homes: Vec<(PathBuf, Arc<LauncherSessions>)>,
    roots: HashMap<String, Root>,
}

struct Root {
    launcher: Option<Arc<LauncherSessions>>,
    index: HashMap<String, String>,
}

impl Metadata {
    pub fn set_homes(&mut self, homes: Vec<(PathBuf, Arc<LauncherSessions>)>) {
        self.homes = homes;
    }

    pub fn clear(&mut self) {
        self.roots.clear();
    }

    pub fn register(&mut self, source: Source, root: &Path, id: &str) {
        let launcher = self
            .homes
            .iter()
            .filter(|(home, _)| root.starts_with(home))
            .max_by_key(|(home, _)| home.components().count())
            .map(|(_, meta)| meta.clone());
        let index = if matches!(source, Source::Kimi | Source::KimiWork) {
            root.parent().map(load_session_index).unwrap_or_default()
        } else {
            HashMap::new()
        };
        self.roots.insert(id.to_owned(), Root { launcher, index });
    }

    pub fn dir(&self, origin: &str, sid: &str) -> Option<&String> {
        let source = self.roots.get(origin)?;
        let index = source.index.get(sid);
        index
            .filter(|dir| !is_generic_work_dir(dir))
            .or_else(|| source.launcher.as_ref()?.dirs.get(sid))
            .or(index)
    }

    pub fn label(&self, origin: &str, sid: &str) -> Option<&String> {
        self.roots.get(origin)?.launcher.as_ref()?.labels.get(sid)
    }
}

pub(super) fn codex_session_id(path: &Path) -> String {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let bare = stem.strip_prefix("rollout-").unwrap_or(&stem);
    if let Some(id) = bare.get(bare.len().saturating_sub(36)..) {
        if id.len() == 36
            && id.bytes().enumerate().all(|(i, ch)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    ch == b'-'
                } else {
                    ch.is_ascii_hexdigit()
                }
            })
        {
            return id.to_owned();
        }
    }
    bare.to_owned()
}

pub(super) fn codex_meta(line: &str) -> Option<(Option<String>, Option<String>)> {
    if !line.contains("\"session_meta\"") {
        return None;
    }
    let rec: serde_json::Value = serde_json::from_str(line).ok()?;
    let payload = rec.get("payload")?;
    if rec["type"] != "session_meta" && payload["type"] != "session_meta" {
        return None;
    }
    let id = ["session_id", "id"].into_iter().find_map(|field| {
        payload
            .get(field)?
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    });
    let cwd = payload
        .get("cwd")
        .or_else(|| rec.get("cwd"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    Some((id, cwd))
}

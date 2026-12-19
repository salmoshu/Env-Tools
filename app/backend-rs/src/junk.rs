use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::Metadata;
use std::hash::{BuildHasher, RandomState};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

#[derive(Serialize)]
pub struct JunkItem {
    pub label: String,
    pub path: String,
    pub size_bytes: u64,
    pub stale_days: Option<u64>,
    pub safe: bool,
    pub read_error: Option<String>,
    /// Fixed location ids only clear eligible children, never the root.
    pub location: Option<String>,
    pub needs_admin: bool,
    /// File selection is bound to the metadata observed at scan time.
    pub stamp: Option<String>,
}

#[derive(Serialize)]
pub struct JunkGroup {
    pub id: String,
    pub title: String,
    pub note: String,
    pub cleanable: bool,
    pub total_bytes: u64,
    pub items: Vec<JunkItem>,
}

fn push_group(
    groups: &mut Vec<JunkGroup>,
    id: &str,
    title: &str,
    note: &str,
    cleanable: bool,
    mut items: Vec<JunkItem>,
) {
    if items.is_empty() {
        return;
    }
    items.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes).then_with(|| a.path.cmp(&b.path)));
    groups.push(JunkGroup {
        id: id.into(),
        title: title.into(),
        note: note.into(),
        cleanable,
        total_bytes: items.iter().map(|i| i.size_bytes).sum(),
        items,
    });
}

const INSTALLER_EXT: &[&str] = &[
    "dmg",
    "pkg",
    "iso",
    "msi",
    "msp",
    "msu",
    "exe",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "appimage",
    "deb",
    "rpm",
    "apk",
];
const ARCHIVE_EXT: &[&str] = &[
    "zip", "tar", "gz", "tgz", "xz", "7z", "rar", "bz2", "zst", "lz4", "tbz2", "txz",
];
const PARTIAL_EXT: &[&str] = &["crdownload", "part", "partial", "opdownload", "download", "td", "aria2"];
const PERSONAL: &[(&str, &str, &str)] = &[
    (
        "partial",
        "Unfinished downloads",
        "Download fragments unchanged for at least 7 days. Check for paused downloads.",
    ),
    (
        "installers",
        "Installers and executables",
        "Packages, disk images and portable programs in Downloads. Keep anything you still run.",
    ),
    (
        "archives",
        "Archives in Downloads",
        "Check that you have another copy before removing an archive.",
    ),
    (
        "scratch",
        "Old temporary files",
        "Temporary files unchanged for at least 14 days. Check for unsaved work.",
    ),
    (
        "diagnostics",
        "Old logs and crash dumps",
        "Logs and dumps of 1 MB or more, unchanged for at least 30 days.",
    ),
    (
        "backups",
        "Backup copies",
        "Backup files unchanged for at least 30 days. Keep any copies you may need to restore.",
    ),
    (
        "large",
        "Large files unchanged for 6 months",
        "At least 500 MB and 180 days since modification. You may still use these files.",
    ),
];

/// Assign one group in priority order. Extensions and timestamps alone never
/// qualify a personal file for automatic selection.
fn category(name: &str, downloads: bool, len: u64, days: u64) -> Option<&'static str> {
    if len == 0 {
        return None;
    }
    let name = name.to_ascii_lowercase();
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    if downloads && PARTIAL_EXT.contains(&ext) {
        return (days >= 7).then_some("partial");
    }
    if downloads && INSTALLER_EXT.contains(&ext) {
        return Some("installers");
    }
    if downloads && ARCHIVE_EXT.contains(&ext) && len >= 1_000_000 {
        return Some("archives");
    }
    if days >= 14 && (matches!(ext, "tmp" | "temp") || name.starts_with("~$")) {
        return Some("scratch");
    }
    if days >= 30
        && len >= 1_000_000
        && (matches!(ext, "dmp" | "mdmp" | "hdmp" | "log")
            || name
                .rsplit_once(".log.")
                .is_some_and(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())))
    {
        return Some("diagnostics");
    }
    if days >= 30 && (matches!(ext, "bak" | "old" | "orig") || name.ends_with('~')) {
        return Some("backups");
    }
    (len >= 500_000_000 && days >= 180).then_some("large")
}

// Process-local stamps expire on a backend restart. A changed, missing or
// redirected file requires fresh confirmation, even if its name still matches.
fn stamp(path: &Path, meta: &Metadata) -> Option<String> {
    static KEY: OnceLock<RandomState> = OnceLock::new();
    let fields = (
        path,
        meta.is_dir(),
        meta.len(),
        meta.modified().ok()?,
        meta.created().ok(),
    );
    #[cfg(windows)]
    let fields = (fields, crate::usage::file_info(path, meta).id?);
    #[cfg(unix)]
    let fields = {
        use std::os::unix::fs::MetadataExt;
        (fields, meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
    };
    Some(format!("{:016x}", KEY.get_or_init(RandomState::new).hash_one(fields)))
}

pub(crate) fn scan_stamp(path: &Path) -> Option<String> {
    let meta = path.symlink_metadata().ok()?;
    if !path.is_absolute() || crate::walk::is_link(&meta) { return None; }
    stamp(path, &meta)
}

pub(crate) fn matches_scan(path: &Path, expected: &str) -> bool {
    crate::walk::ensure_no_links(path).is_ok()
        && path
            .symlink_metadata()
            .is_ok_and(|m| !crate::walk::is_link(&m) && stamp(path, &m).as_deref() == Some(expected))
}

fn age(meta: &Metadata, now: SystemTime) -> Option<u64> {
    Some(now.duration_since(meta.modified().ok()?).ok()?.as_secs() / 86_400)
}

fn skipped_dir(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "node_modules" | "__pycache__" | "venv" | "$Recycle.Bin" | "System Volume Information"
        )
}

fn unreadable(path: &Path, reason: String) -> JunkItem {
    JunkItem {
        label: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
        path: path.to_string_lossy().into_owned(),
        size_bytes: 0,
        stale_days: None,
        safe: false,
        read_error: Some(reason),
        location: None,
        needs_admin: false,
        stamp: None,
    }
}

/// Walk known folders once, even when Downloads was redirected into Desktop.
/// Don't descend through cloud placeholders, junctions or repository metadata.
fn scan_personal(roots: &[PathBuf], downloads: &Path, now: SystemTime, groups: &mut Vec<JunkGroup>) {
    let mut buckets: HashMap<&str, Vec<JunkItem>> = HashMap::new();
    let mut issues = Vec::new();
    let mut visited = HashSet::new();
    let mut dirs = Vec::new();
    for root in roots {
        if root.parent().is_none() {
            continue;
        }
        match crate::walk::ensure_no_links(root) {
            Ok(()) => dirs.push(root.clone()),
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => issues.push(unreadable(root, e.to_string())),
        }
    }
    while let Some(dir) = dirs.pop() {
        if !visited.insert(dir.clone()) {
            continue;
        }
        // A child can have been replaced by a junction since it was queued.
        let entries = match dir.symlink_metadata().and_then(|meta| {
            if crate::walk::is_link(&meta) {
                return Err(std::io::Error::new(ErrorKind::InvalidInput, "Skipped linked folder"));
            }
            std::fs::read_dir(&dir)
        }) {
            Ok(entries) => entries,
            Err(e) => {
                issues.push(unreadable(&dir, e.to_string()));
                continue;
            }
        };
        let in_downloads = dir.starts_with(downloads);
        for entry in entries {
            let entry = match entry {
                Ok(e) => e,
                Err(e) => {
                    issues.push(unreadable(&dir, e.to_string()));
                    continue;
                }
            };
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else { continue };
            if name.starts_with('.') {
                continue;
            }
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => {
                    issues.push(unreadable(&entry.path(), e.to_string()));
                    continue;
                }
            };
            if crate::walk::is_link(&meta) {
                continue;
            }
            if meta.is_dir() {
                if !skipped_dir(name) {
                    dirs.push(entry.path());
                }
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let Some(days) = age(&meta, now) else { continue };
            let Some(id) = category(name, in_downloads, meta.len(), days) else {
                continue;
            };
            let path = entry.path();
            let Some(raw) = path.to_str() else { continue };
            let mut usage = crate::usage::Usage::default();
            let mut seen = crate::usage::Seen::thorough();
            usage.add_file(&path, &meta, &mut seen);
            let size_bytes = usage.bytes.saturating_sub(seen.linked_outside());
            if size_bytes == 0 {
                continue;
            }
            buckets.entry(id).or_default().push(JunkItem {
                label: name.to_owned(),
                path: raw.to_owned(),
                size_bytes,
                stale_days: Some(days),
                safe: false,
                location: None,
                needs_admin: false,
                read_error: None,
                stamp: stamp(&path, &meta),
            });
        }
    }
    for &(id, title, note) in PERSONAL {
        if let Some(items) = buckets.remove(id) {
            push_group(groups, id, title, note, true, items);
        }
    }
    issues.sort_by(|a, b| a.path.cmp(&b.path));
    issues.dedup_by(|a, b| a.path == b.path);
    push_group(
        groups,
        "skipped",
        "Skipped paths",
        "Some folders were inaccessible or redirected. Their contents are excluded.",
        false,
        issues,
    );
}

fn location_item(id: &str, label: &str) -> Option<JunkItem> {
    let loc = crate::cleaning::location(id)?;
    let (size_bytes, read_error) = crate::cleaning::preview_location(id)?;
    if size_bytes == 0 && read_error.is_none() {
        return None;
    }
    let first = loc.roots.first()?;
    let path = if loc.roots.len() > 1 {
        first.parent()?
    } else {
        first.as_path()
    };
    Some(JunkItem {
        label: label.into(),
        path: path.to_str()?.to_owned(),
        size_bytes,
        stale_days: None,
        safe: read_error.is_none() && id != "mail-downloads",
        read_error,
        location: Some(id.into()),
        needs_admin: loc.admin,
        stamp: None,
    })
}

fn scan(home: &Path) -> Vec<JunkGroup> {
    let mut groups = vec![];
    let mut locations = vec![];
    for (id, label) in [
        ("user-temp", "User temporary files"),
        ("shader-cache", "DirectX shader cache"),
        ("crash-dumps", "Crash dumps"),
        ("user-error-reports", "User error reports"),
        ("system-temp", "System temp folder"),
        ("update-downloads", "Windows Update downloads"),
        ("delivery-optimization", "Delivery Optimization cache and logs"),
        ("error-reports", "Error reporting archive"),
        ("mac-logs", "App logs and crash reports"),
        ("mail-downloads", "Mail attachment copies"),
        ("user-thumbnails", "Thumbnail cache"),
    ] {
        if let Some(item) = location_item(id, label) {
            locations.push(item);
        }
    }
    push_group(
        &mut groups,
        "temporary",
        "Temporary files and caches",
        "Only eligible contents are counted. Files changed in the last 24 hours are kept.",
        true,
        locations,
    );

    let downloads = dirs::download_dir().unwrap_or_else(|| home.join("Downloads"));
    let mut roots = vec![downloads.clone()];
    for (folder, fallback) in [
        (dirs::document_dir(), "Documents"),
        (dirs::desktop_dir(), "Desktop"),
        (dirs::audio_dir(), "Music"),
        (dirs::picture_dir(), "Pictures"),
        (dirs::video_dir(), "Videos"),
    ] {
        roots.push(folder.unwrap_or_else(|| home.join(fallback)));
    }
    roots.push(home.join("Movies"));
    roots.retain(|p| p != home && !home.starts_with(p));
    scan_personal(&roots, &downloads, SystemTime::now(), &mut groups);
    platform_groups(home, &mut groups);
    groups
}

#[cfg(any(target_os = "macos", windows))]
fn info(path: &Path, label: &str) -> Option<JunkItem> {
    if !path.try_exists().unwrap_or(true) {
        return None;
    }
    let mut item = unreadable(path, String::new());
    item.label = label.into();
    if let Err(err) = crate::walk::ensure_no_links(path) {
        item.read_error = Some(err.to_string());
        return Some(item);
    }
    item.read_error = None;
    let mut usage = crate::usage::Usage::default();
    let mut seen = crate::usage::Seen::default();
    for entry in crate::walk::walk(path).skip_hidden(false) {
        match entry {
            Ok(e) if e.read_children_error.is_none() => {
                if e.file_type().is_file() {
                    match e.metadata() {
                        Ok(m) if !crate::walk::is_link(&m) => usage.add_file(&e.path(), &m, &mut seen),
                        Err(err) => {
                            item.read_error.get_or_insert_with(|| err.to_string());
                        }
                        _ => {}
                    }
                }
            }
            Ok(e) => item.read_error = e.read_children_error.map(|err| err.to_string()),
            Err(err) => item.read_error = Some(err.to_string()),
        }
    }
    item.size_bytes = usage.bytes;
    (item.size_bytes > 0 || item.read_error.is_some()).then_some(item)
}

#[cfg(windows)]
fn platform_groups(_home: &Path, groups: &mut Vec<JunkGroup>) {
    let windows = PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()));
    if let Some(item) = info(&windows.join("Prefetch"), "Prefetch data") {
        push_group(
            groups,
            "win-prefetch",
            "Prefetch (informational)",
            "Windows manages these launch files automatically.",
            false,
            vec![item],
        );
    }
    if let Some(old) = windows.parent().map(|p| p.join("Windows.old")) {
        if let Some(item) = info(&old, "Previous Windows installation (Windows.old)") {
            push_group(
                groups,
                "windows-old",
                "Previous Windows installation",
                "Use Windows Storage settings after checking whether you need to roll back.",
                false,
                vec![item],
            );
        }
    }
}

#[cfg(target_os = "macos")]
fn platform_groups(home: &Path, groups: &mut Vec<JunkGroup>) {
    let root = home.join("Library/Application Support/MobileSync/Backup");
    let mut backups = vec![];
    if crate::walk::ensure_no_links(&root).is_ok() {
        if let Ok(entries) = std::fs::read_dir(root) {
            for e in entries.flatten() {
                let path = e.path();
                let Ok(meta) = path.symlink_metadata() else { continue };
                if !meta.is_dir() || crate::walk::is_link(&meta) || path.to_str().is_none() {
                    continue;
                }
                if let Some(mut item) = info(&path, &e.file_name().to_string_lossy()) {
                    item.stale_days = age(&meta, SystemTime::now());
                    if item.read_error.is_none() {
                        item.stamp = stamp(&path, &meta);
                    }
                    backups.push(item);
                }
            }
        }
    }
    push_group(
        groups,
        "devices",
        "iPhone and iPad backups",
        "Keep the newest backup of each device.",
        true,
        backups,
    );
    if let Some(item) = info(&home.join(".Trash"), "Trash contents") {
        push_group(
            groups,
            "trash",
            "Trash",
            "Empty the Trash in Finder when you are sure.",
            false,
            vec![item],
        );
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn platform_groups(_home: &Path, _groups: &mut Vec<JunkGroup>) {}

pub async fn junk_scan() -> Result<Vec<JunkGroup>, String> {
    tokio::task::spawn_blocking(|| {
        let _busy = crate::autocare::activity();
        let home = dirs::home_dir().ok_or("No home directory")?;
        Ok(scan(&home))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn classifications_are_exclusive_and_observe_age_boundaries() {
        let large = 500_000_000;
        for (name, download, len, days, expected) in [
            ("setup.EXE", true, large, 240, Some("installers")),
            ("portable.MSIXBUNDLE", true, 400, 0, Some("installers")),
            ("installer.exe", false, 20, 31, None),
            ("keep.zip", true, large, 181, Some("archives")),
            ("tool.tar.zst", true, 1_000_000, 2, Some("archives")),
            ("draft.crdownload", true, large, 6, None),
            ("draft.crdownload", true, large, 7, Some("partial")),
            ("draft.part", false, 40, 7, None),
            ("plan.tmp", false, 999, 13, None),
            ("plan.tmp", false, 999, 14, Some("scratch")),
            ("data.bak", false, 80, 30, Some("backups")),
            ("data.dmp", false, 1_000_000, 29, None),
            ("debug.log.2", false, 1_000_000, 30, Some("diagnostics")),
            ("notes.log.txt", false, 1_000_000, 30, None),
            ("film.mp4", false, large, 179, None),
            ("film.mp4", false, large, 180, Some("large")),
        ] {
            assert_eq!(category(name, download, len, days), expected, "{name}: {days}");
        }
    }

    #[test]
    fn nested_downloads_do_not_repeat_or_auto_select_and_changes_invalidate_stamps() {
        let now = SystemTime::now();
        let unique = now.duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("env-junk-{}-{unique}", std::process::id()));
        let downloads = root.join("Downloads");
        let nested = downloads.join("packages");
        fs::create_dir_all(nested.join("node_modules")).unwrap();
        let exe = nested.join("portable.exe");
        let part = nested.join("x.part");
        fs::write(&exe, [1u8; 4096]).unwrap();
        fs::write(&part, [2u8; 4096]).unwrap();
        fs::write(nested.join("node_modules/extra.exe"), [1u8; 4096]).unwrap();
        fs::write(nested.join("fresh.crdownload"), [1u8; 4096]).unwrap();
        fs::write(nested.join("linked.msi"), [1u8; 4096]).unwrap();
        fs::hard_link(nested.join("linked.msi"), root.join("kept")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, nested.join("loop")).unwrap();
        for path in [&exe, &part] {
            fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(now - Duration::from_secs(10 * 86400))
                .unwrap();
        }
        let mut groups = vec![];
        scan_personal(
            &[root.clone(), downloads.clone(), nested.clone()],
            &downloads,
            now,
            &mut groups,
        );
        let rows: Vec<_> = groups.iter().flat_map(|g| &g.items).collect();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| !r.safe && r.stamp.is_some()));
        let token = rows
            .iter()
            .find(|r| r.label == "portable.exe")
            .unwrap()
            .stamp
            .as_ref()
            .unwrap();
        assert!(matches_scan(&exe, token));
        assert!(!matches_scan(&part, token));
        fs::write(&exe, b"changed since scan").unwrap();
        assert!(!matches_scan(&exe, token));
        // PathBuf::join normalizes '..' on Windows verbatim paths. Pass the
        // untrusted spelling verbatim, as it would arrive from the renderer.
        let sep = std::path::MAIN_SEPARATOR;
        let raw = format!("{}{sep}..{sep}kept", downloads.display());
        assert!(crate::walk::ensure_no_links(Path::new(&raw)).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}

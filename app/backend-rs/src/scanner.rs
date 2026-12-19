use crate::rules::{all_rules, Category, Safety};
use crate::safety::{assess, Facts, Reason};
use serde::Serialize;
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

#[derive(Serialize, Clone)]
pub struct Finding {
    pub stamp: Option<String>,
    pub restore: &'static str,
    pub unchecked_files: u64,
    pub rule_id: String,
    pub name: String,
    pub description: String,
    pub category: Category,
    /// Worked out per finding by safety::assess, from the rule's facts and
    /// live checks of this machine.
    pub safety: Safety,
    /// Why: one line per question the rating answers, good answers included.
    pub reasons: Vec<Reason>,
    pub path: String,
    pub size_bytes: u64,
    /// What clearing this location would actually free. Lower than
    /// `size_bytes` when files are hard-linked from elsewhere, as uv's cache
    /// is from every virtualenv it installed into.
    pub reclaimable_bytes: u64,
    /// False when `reclaimable_bytes` is the quick estimate (only large files
    /// checked for links) and the UI should ask `reclaimable_size` for the
    /// exact figure.
    pub reclaimable_exact: bool,
    pub file_count: u64,
    /// Days since the newest file inside was modified (rough "last used").
    pub stale_days: Option<u64>,
    /// Direct children with their sizes, largest first (for drill-down).
    pub children: Vec<ChildEntry>,
    /// Present when this location could not be fully read, so the size shown
    /// is incomplete rather than accurate.
    pub read_error: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct ChildEntry {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
}

#[derive(Serialize, Clone)]
pub struct ScanResult {
    pub disk_total: u64,
    pub disk_free: u64,
    pub findings: Vec<Finding>,
}

struct DirStats {
    size: u64,
    /// What deleting the directory would free (see Finding).
    reclaimable: u64,
    reclaimable_exact: bool,
    unchecked_files: u64,
    files: u64,
    newest_mtime: Option<SystemTime>,
    /// Set when the directory exists but could not be fully read. Without this
    /// an unreadable cache would silently vanish from the results instead of
    /// telling the user that data is there but out of reach.
    read_error: Option<String>,
    /// Direct children measured during the same walk (largest first, 8 kept).
    children: Vec<ChildEntry>,
}

fn measure_dir(path: &Path) -> DirStats {
    // Counted like Deep clean: each physical file once, online-only cloud
    // files left out, so a cache's size matches what removing it frees.
    let mut usage = crate::usage::Usage::default();
    let mut seen = crate::usage::Seen::default();
    let mut newest: Option<SystemTime> = None;
    let mut read_error: Option<String> = None;
    // Direct children were measured in a second walk before; every large cache
    // paid for a full traversal twice. Accumulate the first path component's
    // bytes during this walk instead. Direct entries are seeded first so an
    // empty folder still appears, exactly like the old read_dir() list.
    let mut child_sizes: HashMap<OsString, u64> = HashMap::new();
    let mut child_paths: HashMap<OsString, std::path::PathBuf> = HashMap::new();
    if let Ok(rd) = std::fs::read_dir(path) {
        for entry in rd.flatten() {
            let name = entry.file_name();
            child_sizes.insert(name.clone(), 0);
            child_paths.insert(name, entry.path());
        }
    }

    for result in crate::walk::walk(path).skip_hidden(false) {
        let entry = match result {
            Ok(e) => e,
            Err(e) => {
                read_error.get_or_insert_with(|| e.to_string());
                continue;
            }
        };
        // A directory that could not be opened arrives as an Ok entry carrying
        // read_children_error; the Err arm above only catches walk failures.
        if let Some(e) = &entry.read_children_error {
            read_error.get_or_insert_with(|| e.to_string());
        }
        if entry.file_type().is_file() {
            match entry.metadata() {
                Ok(meta) => {
                    usage.add_file(&entry.path(), &meta, &mut seen);
                    if let Ok(relative) = entry.path().strip_prefix(path) {
                        if let Some(first) = relative.components().next() {
                            let name = first.as_os_str().to_os_string();
                            *child_sizes.entry(name.clone()).or_insert(0) += meta.len();
                            child_paths
                                .entry(name)
                                .or_insert_with(|| path.join(first.as_os_str()));
                        }
                    }
                    if let Ok(modified) = meta.modified() {
                        if newest.map_or(true, |n| modified > n) {
                            newest = Some(modified);
                        }
                    }
                }
                Err(e) => {
                    read_error.get_or_insert_with(|| e.to_string());
                }
            }
        }
    }
    // Windows skips small files in the quick walk. A zero link count is not proof of completeness.
    let linked = seen.linked_outside();
    let mut children: Vec<ChildEntry> = child_paths
        .into_iter()
        .map(|(name, child_path)| ChildEntry {
            name: name.to_string_lossy().into_owned(),
            path: child_path.to_string_lossy().into_owned(),
            size_bytes: child_sizes.get(&name).copied().unwrap_or(0),
        })
        .collect();
    children.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    children.truncate(8);
    DirStats {
        size: usage.bytes,
        reclaimable: usage.bytes.saturating_sub(linked),
        reclaimable_exact: seen.unchecked_files == 0 && read_error.is_none(),
        unchecked_files: seen.unchecked_files,
        files: usage.files,
        newest_mtime: newest,
        read_error,
        children,
    }
}

pub fn scan() -> ScanResult {
    // Rules are walked one at a time on purpose. jwalk already parallelises
    // each walk across rayon's global pool, so spawning a thread per rule
    // nests two layers of parallelism and starves that pool — walks then
    // return empty and their findings silently disappear.
    let findings: Vec<Finding> = {
        let mut collected: Vec<Finding> = vec![];
        let facts = Facts::gather();
        for rule in all_rules() {
            let mut per_rule: Vec<Finding> = vec![];
            for path in rule.paths() {
                if !path.exists() {
                    continue;
                }
                let stamp = crate::junk::scan_stamp(&path);
                let stats = measure_dir(&path);
                // Only skip when the directory is genuinely empty. If it
                // could not be read, report it so the user learns why.
                if stats.size == 0 && stats.read_error.is_none() {
                    continue;
                }
                let stale_days = stats.newest_mtime.and_then(|m| {
                    SystemTime::now().duration_since(m).ok().map(|d| d.as_secs() / 86_400)
                });
                let (safety, reasons) = assess(&rule, &path, &facts);
                per_rule.push(Finding {
                    stamp,
                    restore: match rule.restore {
                        crate::rules::Restore::Automatic => "automatic",
                        crate::rules::Restore::Download => "download",
                        crate::rules::Restore::Manual(_) => "manual",
                        crate::rules::Restore::Never(_) => "never",
                    },
                    unchecked_files: stats.unchecked_files,
                    rule_id: rule.id.to_string(),
                    name: if rule.id == "conda-envs" {
                        format!("Conda · {}", path.file_name().unwrap_or_default().to_string_lossy())
                    } else { rule.name.to_string() },
                    description: rule.description.to_string(),
                    category: rule.category,
                    safety,
                    reasons,
                    path: path.to_string_lossy().into_owned(),
                    size_bytes: stats.size,
                    reclaimable_bytes: stats.reclaimable.min(stats.size),
                    reclaimable_exact: stats.reclaimable_exact,
                    file_count: stats.files,
                    stale_days,
                    children: stats.children,
                    read_error: stats.read_error,
                });
            }
            collected.extend(per_rule);
        }
        collected
    };

    let mut findings = findings;
    findings.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));

    let (disk_total, disk_free) = disk_totals();
    ScanResult { disk_total, disk_free, findings }
}

const SCAN_CACHE_TTL: Duration = Duration::from_secs(30);

fn scan_cache() -> &'static Mutex<Option<(Instant, ScanResult)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, ScanResult)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// Shared by the Overview's "cleanable" section and the Dev clean page, which
/// both scan the same locations. A fresh result is reused briefly so opening
/// either page right after the other does not walk every cache again. The
/// page's Rescan button passes `force`, and every clean invalidates this.
pub fn scan_cached(force: bool) -> ScanResult {
    let requested = Instant::now();
    static SCANNING: Mutex<()> = Mutex::new(());
    let _scan = SCANNING.lock().unwrap_or_else(|e| e.into_inner());
    {
        let cache = scan_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, result)) = cache.as_ref() {
            if *at >= requested || (!force && at.elapsed() < SCAN_CACHE_TTL) {
                return result.clone();
            }
        }
    }
    let generation = GENERATION.load(std::sync::atomic::Ordering::Acquire);
    let result = scan();
    if let Ok(mut cache) = scan_cache().lock() {
        if generation == GENERATION.load(std::sync::atomic::Ordering::Acquire) {
            *cache = Some((Instant::now(), result.clone()));
        }
    }
    result
}

static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn invalidate_cache() {
    GENERATION.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    if let Ok(mut cache) = scan_cache().lock() {
        *cache = None;
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn direct_children_are_measured_in_the_same_walk() {
        let root = std::env::temp_dir().join(format!("jharu scanner children {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("alpha")).unwrap();
        std::fs::create_dir_all(root.join("beta")).unwrap();
        std::fs::write(root.join("alpha").join("one.bin"), [0u8; 3]).unwrap();
        std::fs::write(root.join("beta").join("two.bin"), [0u8; 5]).unwrap();
        std::fs::write(root.join("top.bin"), [0u8; 2]).unwrap();
        let stats = super::measure_dir(&root);
        #[cfg(windows)]
        {
            assert!(!stats.reclaimable_exact);
            assert_eq!(stats.unchecked_files, 3);
        }
        let size = |name: &str| {
            stats
                .children
                .iter()
                .find(|child| child.name == name)
                .map(|child| child.size_bytes)
        };
        assert_eq!(size("alpha"), Some(3));
        assert_eq!(size("beta"), Some(5));
        assert_eq!(size("top.bin"), Some(2));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Read-only scan of this machine: `cargo test --lib smoke_scan -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn smoke_scan() {
        let result = super::scan();
        println!(
            "disk: {:.1} GB total, {:.1} GB free",
            result.disk_total as f64 / 1e9,
            result.disk_free as f64 / 1e9
        );
        for f in &result.findings {
            println!(
                "{:>9.2} GB (frees {:>6.2} GB)  {:8}  {}  ({} files){}",
                f.size_bytes as f64 / 1e9,
                f.reclaimable_bytes as f64 / 1e9,
                format!("{:?}", f.safety),
                f.name,
                f.file_count,
                f.read_error
                    .as_deref()
                    .map(|e| format!("  [READ ERROR: {e}]"))
                    .unwrap_or_default()
            );
            for r in &f.reasons {
                println!("               {:?}: {}", r.level, r.text);
            }
        }
        assert!(result.disk_total > 0);
    }
}

fn disk_totals() -> (u64, u64) {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let home = dirs::home_dir().unwrap_or_default();
    disks
        .list()
        .iter()
        .filter(|d| home.starts_with(d.mount_point()))
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| (d.total_space(), d.available_space()))
        .unwrap_or((0, 0))
}

use serde::Serialize;
#[cfg(any(windows, target_os = "macos"))]
use std::collections::HashSet;
#[cfg(any(windows, target_os = "macos"))]
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[cfg(any(windows, test))]
mod fusion;

#[derive(Serialize)]
pub struct AppInfo {
    pub stamp: Option<String>,
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    /// Data the app has accumulated in library/appdata locations.
    pub data_bytes: u64,
    pub bundle_id: Option<String>,
    pub version: Option<String>,
    pub last_used_days: Option<u64>,
    /// Windows only: the command that runs the program's own uninstaller.
    pub uninstall_command: Option<String>,
    /// A registered removal method exists, but must be handled by Windows.
    #[cfg(windows)]
    pub uninstall_via_settings: bool,
}

#[derive(Serialize)]
pub struct LeftoverEntry {
    pub stamp: Option<String>,
    pub label: String,
    pub path: String,
    pub size_bytes: u64,
    /// true when matched by bundle id (high confidence) vs name (lower)
    pub confident: bool,
}

#[cfg(windows)]
fn dir_size(path: &Path) -> u64 {
    if crate::walk::ensure_no_links(path).is_err() {
        return 0;
    }
    if path.is_file() {
        return path.metadata().map(|meta| meta.len()).unwrap_or(0);
    }
    // On Windows, DirEntry already holds file sizes from the directory listing.
    // Reuse that metadata instead of reopening every file by its full path.
    let mut dirs = vec![path.to_path_buf()];
    let mut total = 0;
    while let Some(dir) = dirs.pop() {
        let Ok(entries) = std::fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if crate::walk::is_link(&meta) {
                continue;
            }
            if meta.is_dir() {
                dirs.push(entry.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    total
}

#[cfg(not(windows))]
fn dir_size(path: &Path) -> u64 {
    if crate::walk::ensure_no_links(path).is_err() {
        return 0;
    }
    if path.is_file() {
        return path.metadata().map(|m| m.len()).unwrap_or(0);
    }
    crate::walk::walk(path)
        .skip_hidden(false)
        .into_iter()
        .flatten()
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| e.metadata().ok())
        .map(|m| m.len())
        .sum()
}

fn search_dirs(home: &Path) -> Vec<(&'static str, PathBuf)> {
    #[cfg(target_os = "macos")]
    return vec![
        ("Application Support", home.join("Library/Application Support")),
        ("Caches", home.join("Library/Caches")),
        ("Preferences", home.join("Library/Preferences")),
        ("Logs", home.join("Library/Logs")),
        ("Containers", home.join("Library/Containers")),
        ("Group Containers", home.join("Library/Group Containers")),
        ("Saved State", home.join("Library/Saved Application State")),
        ("WebKit", home.join("Library/WebKit")),
        ("HTTP Storage", home.join("Library/HTTPStorages")),
    ];
    #[cfg(target_os = "windows")]
    return vec![
        ("AppData Roaming", home.join("AppData/Roaming")),
        ("AppData Local", home.join("AppData/Local")),
    ];
    #[cfg(all(unix, not(target_os = "macos")))]
    return vec![
        ("Config", home.join(".config")),
        ("Cache", home.join(".cache")),
        ("Data", home.join(".local/share")),
    ];
}

fn normalize(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
}

struct IndexEntry {
    label: String,
    path: PathBuf,
    lower_name: String,
    norm_name: String,
}

fn build_index(home: &Path) -> Vec<IndexEntry> {
    let mut index = vec![];
    for (label, dir) in search_dirs(home) {
        if crate::walk::ensure_no_links(&dir).is_err() {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            let Ok(name) = entry.file_name().into_string() else { continue };
            let Ok(metadata) = entry.path().symlink_metadata() else { continue };
            if crate::walk::is_link(&metadata) {
                continue;
            }
            index.push(IndexEntry {
                label: format!("{label} · {name}"),
                path: entry.path(),
                lower_name: name.to_lowercase(),
                norm_name: normalize(&name),
            });
        }
    }
    index
}

fn matches(entry: &IndexEntry, bundle_id: Option<&str>, norm_name: &str) -> Option<bool> {
    // Only an exact bundle identifier or its known metadata file may be
    // preselected. A sibling app or helper can share the entire prefix.
    if let Some(id) = bundle_id.filter(|id| id.contains('.') && id.split('.').all(|part| !part.is_empty())) {
        if matches!(entry.lower_name.strip_prefix(id), Some("" | ".plist" | ".savedstate")) {
            return Some(true);
        }
    }
    if norm_name.len() >= 5 && entry.norm_name == norm_name {
        return Some(false);
    }
    None
}

#[cfg(target_os = "macos")]
fn read_bundle_info(app: &Path) -> (Option<String>, Option<String>) {
    let info = app.join("Contents/Info.plist");
    match plist::Value::from_file(&info) {
        Ok(plist::Value::Dictionary(d)) => {
            let get = |k: &str| d.get(k).and_then(|v| v.as_string()).map(|s| s.to_string());
            (get("CFBundleIdentifier"), get("CFBundleShortVersionString"))
        }
        _ => (None, None),
    }
}

/// Days since the app was last opened, via Spotlight metadata.
#[cfg(target_os = "macos")]
fn last_used_days(app: &Path) -> Option<u64> {
    let out = std::process::Command::new("mdls")
        .args(["-name", "kMDItemLastUsedDate", "-raw"])
        .arg(app)
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    let date = s.trim().split(' ').next()?;
    let mut parts = date.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.parse().ok()?;
    let days = days_from_civil(y, m, d);
    let today = days_from_civil_now()?;
    Some((today - days).max(0) as u64)
}

/// Howard Hinnant's civil-date algorithm: days since 1970-01-01.
#[cfg(target_os = "macos")]
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(target_os = "macos")]
fn days_from_civil_now() -> Option<i64> {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_secs();
    Some((secs / 86_400) as i64)
}

#[cfg(any(windows, test))]
fn local_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() > 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/')
        && !path[3..].contains([':', '"', '<', '>', '|', '*', '?', '\0', '\n', '\r'])
        && path[3..].split(['\\', '/']).all(|part| !part.is_empty() && !part.ends_with([' ', '.']))
}

#[cfg(any(windows, test))]
fn install_folder(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let raw = raw.strip_prefix('"').and_then(|p| p.strip_suffix('"')).unwrap_or(raw);
    let path = crate::startup::expand_env(raw).replace('/', "\\");
    let path = path.trim_end_matches('\\');
    if !local_drive_path(path) {
        return None;
    }
    // Never measure a drive, shared installation root or profile as one app.
    let lower = path[3..].to_lowercase();
    if matches!(lower.as_str(), "program files" | "program files (x86)" | "programdata" | "windows" | "users")
        || lower.starts_with("windows\\")
        || (lower.starts_with("users\\") && lower.matches('\\').count() == 1)
        || ["\\appdata", "\\appdata\\local", "\\appdata\\roaming", "\\appdata\\local\\programs"]
            .iter().any(|suffix| lower.ends_with(suffix))
    {
        return None;
    }
    Some(path.to_owned())
}

#[cfg(any(windows, test))]
fn uninstall_string(standard: Option<String>, quiet: Option<String>) -> Option<String> {
    // Prefer the interactive flow, including when a silent variant is available.
    [standard, quiet].into_iter().flatten().find(|s| !s.trim().is_empty())
        .map(|s| crate::startup::expand_env(s.trim()))
}

/// Keep the registry's argument string intact. Splitting at the first space or
/// probing executable prefixes could run Program.exe instead of the intended file.
#[cfg(any(windows, test))]
fn split_uninstaller(command: &str) -> Option<(&str, &str)> {
    if command.contains(['\0', '\r', '\n']) {
        return None;
    }
    let (program, args) = if let Some(quoted) = command.strip_prefix('"') {
        let (file, rest) = quoted.split_once('"')?;
        if !rest.is_empty() && !rest.starts_with([' ', '\t', '/', '-']) {
            return None;
        }
        (file, rest)
    } else {
        let mut ends = command.match_indices([' ', '\t']).map(|(i, _)| i).chain(std::iter::once(command.len()))
            .filter(|&i| {
                let part = &command[..i];
                part.eq_ignore_ascii_case("msiexec")
                    || part.as_bytes().last_chunk::<4>().is_some_and(|ext| ext.eq_ignore_ascii_case(b".exe"))
            });
        let end = ends.next()?;
        // An unquoted path such as "C:\Vendor.exe Tools\remove.exe" has two
        // plausible executable boundaries. Do not guess which one was meant.
        if ends.any(|i| local_drive_path(&command[..i])) {
            return None;
        }
        command.split_at(end)
    };
    let args = args.trim_start();
    if program.eq_ignore_ascii_case("msiexec") || program.eq_ignore_ascii_case("msiexec.exe") {
        return (!args.is_empty()).then_some(("msiexec.exe", args));
    }
    let name = program.rsplit(['\\', '/']).next()?.to_ascii_lowercase();
    if !local_drive_path(program) || !name.ends_with(".exe")
        || matches!(name.as_str(), "cmd.exe" | "powershell.exe" | "pwsh.exe" | "wscript.exe" | "cscript.exe" | "mshta.exe")
    {
        return None;
    }
    Some((program, args))
}

#[cfg(any(windows, test))]
fn registered_uninstaller<'a>(requested: &str, mut commands: impl Iterator<Item = &'a str>) -> Result<(&'a str, &'a str), String> {
    let registered = commands.find(|&value| value == requested)
        .ok_or("Uninstaller not found in the current app list. Rescan and try again.")?;
    split_uninstaller(registered).ok_or_else(|| "Unsupported uninstaller. Use Windows Settings to remove this app.".into())
}

/// Listing and launch validation share the same visibility and duplicate rules.
/// Rechecking the registry at launch must not trigger a filesystem size scan.
#[cfg(windows)]
fn registered_windows_apps() -> (Vec<AppInfo>, Vec<PathBuf>) {
    use winreg::enums::*;
    use winreg::{RegKey, HKEY};

    const ROOTS: [(isize, &str); 3] = [
        (HKEY_LOCAL_MACHINE as isize, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_LOCAL_MACHINE as isize, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_CURRENT_USER as isize, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
    ];

    let mut apps: Vec<AppInfo> = vec![];
    let mut installed = vec![];
    let mut seen: HashSet<String> = HashSet::new();

    for (hive, path) in ROOTS {
        let root = RegKey::predef(hive as HKEY);
        let Ok(uninstall) = root.open_subkey_with_flags(path, KEY_READ) else { continue };

        for key_name in uninstall.enum_keys().flatten() {
            let Ok(key) = uninstall.open_subkey_with_flags(&key_name, KEY_READ) else { continue };

            let name: String = match key.get_value("DisplayName") {
                Ok(n) => n,
                Err(_) => continue,
            };
            // Skip patches and updates, which are not user-uninstallable entries.
            if name.trim().is_empty()
                || key.get_value::<u32, _>("SystemComponent").unwrap_or(0) == 1
                || key.get_value::<String, _>("ParentKeyName").is_ok()
                || !seen.insert(name.to_lowercase())
            {
                continue;
            }

            let version: Option<String> = key.get_value("DisplayVersion").ok();
            let registered = if key.get_value::<u32, _>("NoRemove").unwrap_or(0) == 1 {
                None
            } else {
                uninstall_string(key.get_value("UninstallString").ok(), key.get_value("QuietUninstallString").ok())
            };
            // Resolve the same way at scan time and immediately before launch.
            // Never pass a script host or a shell through as an executable.
            let (uninstall_command, uninstall_via_settings) = match registered {
                None => (None, false),
                Some(cmd) if split_uninstaller(&cmd).is_some() => (Some(cmd), false),
                Some(cmd) => {
                    let publisher: String = key.get_value("Publisher").unwrap_or_default();
                    match fusion::resolve(&name, &publisher, &key_name, &cmd) {
                        Some(command) => (Some(command), false),
                        None => (None, true),
                    }
                }
            };
            let location = key.get_value::<String, _>("InstallLocation").ok().and_then(|s| install_folder(&s));
            let icon = key.get_value::<String, _>("DisplayIcon").ok().and_then(|s| {
                let file = s.rsplit_once(',').filter(|(_, index)| index.trim().parse::<i32>().is_ok())
                    .map_or(s.as_str(), |(file, _)| file);
                install_folder(file)
            });
            let exe = uninstall_command.as_deref().and_then(split_uninstaller).map(|(p, _)| p);
            for path in [location.as_deref(), icon.as_deref(), exe].into_iter().flatten() {
                if local_drive_path(path) {
                    installed.push(PathBuf::from(path.to_lowercase()));
                }
            }
            let estimated_kb: u32 = key.get_value("EstimatedSize").unwrap_or(0);

            apps.push(AppInfo {
                stamp: None,
                name,
                path: location.unwrap_or_default(),
                size_bytes: u64::from(estimated_kb) * 1024,
                data_bytes: 0,
                bundle_id: None,
                version,
                last_used_days: None,
                uninstall_command,
                uninstall_via_settings,
            });
        }
    }

    (apps, installed)
}

// AppData\Local also holds live installations. Some packages supply no
// InstallLocation, but put an uninstaller or their main executable in the data tree.
#[cfg(any(windows, test))]
fn overlaps_installation(entry: &IndexEntry, installed: &[PathBuf]) -> bool {
    let candidate = PathBuf::from(entry.path.to_string_lossy().to_lowercase());
    matches!(entry.lower_name.as_str(), "microsoft" | "packages" | "programs" | "windows" | "temp"
        | "crashdumps" | "package cache" | "common files" | "google" | "adobe" | "nvidia")
        || installed.iter().any(|path| path.starts_with(&candidate) || candidate.starts_with(path))
}

#[cfg(any(windows, test))]
fn installation_marker(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.ends_with(".exe") || name.ends_with(".dll") || matches!(name.as_str(), "bin" | "application")
        || name.strip_prefix("app-").is_some_and(|v| v.starts_with(|c: char| c.is_ascii_digit()))
}

#[cfg(windows)]
fn windows_data_index(home: &Path, names: &HashSet<String>, installed: &[PathBuf]) -> Vec<IndexEntry> {
    build_index(home).into_iter().filter(|entry| {
        names.contains(&entry.norm_name) && !overlaps_installation(entry, installed)
            && std::fs::read_dir(&entry.path).is_ok_and(|mut files| {
                files.all(|file| file.is_ok_and(|f| !installation_marker(&f.file_name().to_string_lossy())))
            })
    }).collect()
}

#[cfg(windows)]
fn list_windows_apps(home: &Path, preview: impl FnOnce(&[AppInfo])) -> Vec<AppInfo> {
    let (mut apps, installed) = registered_windows_apps();
    apps.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
    preview(&apps);
    let names = apps.iter().map(|app| normalize(&app.name)).filter(|name| name.len() >= 5).collect();
    let mut data_bytes = HashMap::<String, u64>::new();
    for entry in windows_data_index(home, &names, &installed) {
        *data_bytes.entry(entry.norm_name).or_default() += dir_size(&entry.path);
    }
    let mut sizes = HashMap::new();
    for app in &mut apps {
        let folder = Path::new(&app.path);
        if app.size_bytes == 0 && !app.path.is_empty() && folder.is_dir() && !home.starts_with(folder) {
            app.size_bytes = *sizes.entry(folder.to_path_buf()).or_insert_with(|| dir_size(folder));
        }
        app.data_bytes = data_bytes.get(&normalize(&app.name)).copied().unwrap_or(0);
    }
    apps.sort_by(|a, b| (b.size_bytes + b.data_bytes).cmp(&(a.size_bytes + a.data_bytes)));
    apps
}

#[cfg(any(windows, test))]
fn registered_name_present<'a>(mut names: impl Iterator<Item = &'a str>, requested: &str) -> bool {
    names.any(|name| name.eq_ignore_ascii_case(requested))
}

#[cfg(windows)]
fn launch_uninstaller(name: &str, requested: &str) -> Result<usize, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        ShellExecuteExW, SHGetFolderPathW, CSIDL_SYSTEM, SEE_MASK_NOASYNC,
        SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let (apps, _) = registered_windows_apps();
    let app = apps.iter().find(|app| app.name.eq_ignore_ascii_case(name))
        .ok_or("Uninstaller not found in the current app list. Rescan and try again.")?;
    let command = app.uninstall_command.as_deref()
        .ok_or("Uninstaller not found in the current app list. Rescan and try again.")?;
    let (program, args) = registered_uninstaller(requested, std::iter::once(command))?;
    let exe = if program == "msiexec.exe" {
        // Resolve the Windows Installer through the OS, never PATH or the current directory.
        let mut dir = [0u16; 260];
        let result = unsafe { SHGetFolderPathW(std::ptr::null_mut(), CSIDL_SYSTEM as i32, std::ptr::null_mut(), 0, dir.as_mut_ptr()) };
        if result != 0 {
            return Err("Windows Installer directory not found.".into());
        }
        let end = dir.iter().position(|&ch| ch == 0).ok_or("Invalid Windows Installer directory.")?;
        PathBuf::from(String::from_utf16(&dir[..end]).map_err(|e| e.to_string())?).join(program)
    } else {
        PathBuf::from(program)
    };
    if !exe.is_absolute() || crate::walk::ensure_no_links(&exe).is_err() || !exe.is_file() {
        return Err("Uninstaller missing or linked. Use Windows Settings to remove this app.".into());
    }

    // The executable and its original parameters are separate fields. Windows
    // can prompt for elevation if needed, without invoking a command interpreter.
    let file: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
    let params: Vec<u16> = args.encode_utf16().chain(Some(0)).collect();
    let directory: Vec<u16> = exe.parent().ok_or("Uninstaller directory not found.")?
        .as_os_str().encode_wide().chain(Some(0)).collect();
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpFile = file.as_ptr();
        info.lpParameters = params.as_ptr();
        info.lpDirectory = directory.as_ptr();
        info.nShow = SW_SHOWNORMAL;
        if ShellExecuteExW(&mut info) == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(info.hProcess as usize)
    }
}

#[cfg(windows)]
fn monitor_uninstaller(app: crate::jharu_host::AppHandle, name: String, command: String, process: usize) {
    use crate::jharu_host::Emitter;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE};

    let mut exit_code = None;
    if process != 0 {
        let handle = process as HANDLE;
        unsafe {
            WaitForSingleObject(handle, INFINITE);
            let mut code = 0u32;
            if GetExitCodeProcess(handle, &mut code) != 0 {
                exit_code = Some(code);
            }
            CloseHandle(handle);
        }
    }

    let missing = || {
        let (apps, _) = registered_windows_apps();
        !registered_name_present(apps.iter().map(|app| app.name.as_str()), &name)
    };
    let mut removed = missing();
    // Some uninstallers spawn a child and return before unregistering. With no
    // process handle, keep watching longer and let the registration decide.
    let attempts = if process == 0 { 600 } else { 20 };
    let delay = if process == 0 { Duration::from_secs(1) } else { Duration::from_millis(500) };
    for _ in 0..attempts {
        if removed { break; }
        std::thread::sleep(delay);
        removed = missing();
    }
    let _ = app.emit("app-uninstall-finished", serde_json::json!({
        "name": name,
        "command": command,
        "removed": removed,
        "exit_code": exit_code,
    }));
}

/// Starts the program's own uninstaller, then monitors it independently so
/// launching one app never holds up launches for any other app.
pub async fn run_uninstaller(
    app: crate::jharu_host::AppHandle,
    name: String,
    command: String,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let launch_name = name.clone();
        let launch_command = command.clone();
        let process = tokio::task::spawn_blocking(move || launch_uninstaller(&launch_name, &launch_command))
            .await.map_err(|e| e.to_string())??;
        tokio::task::spawn_blocking(move || monitor_uninstaller(app, name, command, process));
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, name, command);
        Err("Running an uninstaller command is only supported on Windows.".to_string())
    }
}

pub async fn list_apps(app: crate::jharu_host::AppHandle, token: Option<String>) -> Result<Vec<AppInfo>, String> {
    tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            use crate::jharu_host::Emitter;
            let home = dirs::home_dir().ok_or("No home directory")?;
            return Ok(list_windows_apps(&home, |apps| {
                if let Some(token) = token {
                    let _ = app.emit("app-list-preview", (token, apps));
                }
            }));
        }
        #[cfg(not(windows))]
        let _ = (app, token);
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            return Err("App listing is available on macOS and Windows.".to_string());
        }
        #[cfg(target_os = "macos")]
        {
            let home = dirs::home_dir().ok_or("No home directory")?;
            let roots = [PathBuf::from("/Applications"), home.join("Applications")];
            let bundles: Vec<PathBuf> = roots
                .iter()
                .filter_map(|r| std::fs::read_dir(r).ok())
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().map_or(false, |e| e == "app"))
                .collect();

            // Basic info first (cheap), sizes in parallel after.
            struct Basic {
                bundle: PathBuf,
                name: String,
                bundle_id: Option<String>,
                version: Option<String>,
            }
            let basics: Vec<Basic> = bundles
                .into_iter()
                .map(|bundle| {
                    let (bundle_id, version) = read_bundle_info(&bundle);
                    Basic {
                        name: bundle.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                        bundle,
                        bundle_id,
                        version,
                    }
                })
                .collect();

            // One index of all app-data locations, matched per app by name.
            let index = build_index(&home);
            let mut matched_per_app: Vec<Vec<usize>> = vec![];
            let mut unique_paths: HashSet<usize> = HashSet::new();
            for b in &basics {
                let bid = b.bundle_id.as_deref().map(|s| s.to_lowercase());
                let norm = normalize(&b.name);
                let mut hits = vec![];
                for (i, e) in index.iter().enumerate() {
                    if matches(e, bid.as_deref(), &norm).is_some() {
                        hits.push(i);
                        unique_paths.insert(i);
                    }
                }
                matched_per_app.push(hits);
            }

            // Measure every unique matched data dir once. Sequential on
            // purpose — see the note in scanner.rs about nesting threads
            // around jwalk walks.
            let sizes: HashMap<usize, u64> = unique_paths
                .iter()
                .map(|&i| (i, dir_size(&index[i].path)))
                .collect();

            let mut apps: Vec<AppInfo> = basics
                .iter()
                .zip(matched_per_app.iter())
                .map(|(b, hits)| {
                    let data_bytes: u64 = hits.iter().filter_map(|i| sizes.get(i)).sum();
                    AppInfo {
                        stamp: crate::junk::scan_stamp(&b.bundle),
                        size_bytes: dir_size(&b.bundle),
                        last_used_days: last_used_days(&b.bundle),
                        path: b.bundle.to_string_lossy().into_owned(),
                        name: b.name.clone(),
                        data_bytes,
                        bundle_id: b.bundle_id.clone(),
                        version: b.version.clone(),
                        uninstall_command: None,
                    }
                })
                .collect();

            apps.sort_by(|a, b| (b.size_bytes + b.data_bytes).cmp(&(a.size_bytes + a.data_bytes)));
            Ok(apps)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn app_leftovers(bundle_id: Option<String>, name: String) -> Result<Vec<LeftoverEntry>, String> {
    tokio::task::spawn_blocking(move || {
        let home = dirs::home_dir().ok_or("No home directory")?;
        let norm_name = normalize(&name);
        let bid = bundle_id.map(|b| b.to_lowercase());

        let mut found = vec![];
        #[cfg(windows)]
        let index = {
            let (_, installed) = registered_windows_apps();
            windows_data_index(&home, &HashSet::from([norm_name.clone()]), &installed)
        };
        #[cfg(not(windows))]
        let index = build_index(&home);
        for entry in index {
            if let Some(confident) = matches(&entry, bid.as_deref(), &norm_name) {
                found.push(LeftoverEntry {
                    stamp: crate::junk::scan_stamp(&entry.path),
                    size_bytes: dir_size(&entry.path),
                    path: entry.path.to_string_lossy().into_owned(),
                    label: entry.label,
                    confident,
                });
            }
        }
        found.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes));
        found.truncate(40);
        Ok(found)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str) -> IndexEntry {
        IndexEntry {
            label: name.into(),
            path: PathBuf::from("C:/Users/A/AppData/Local").join(name),
            lower_name: name.to_lowercase(),
            norm_name: normalize(name),
        }
    }

    #[test]
    fn interactive_uninstaller_wins_and_launch_requires_an_exact_current_match() {
        let standard = r#""C:\Program Files\Demo\remove.exe" /uninstall"#;
        let quiet = r#""C:\Program Files\Demo\remove.exe" /quiet"#;
        let chosen = uninstall_string(Some(standard.into()), Some(quiet.into()));
        assert_eq!(chosen.as_deref(), Some(standard));
        assert_eq!(uninstall_string(Some("   ".into()), Some(quiet.into())).as_deref(), Some(quiet));
        assert_eq!(uninstall_string(None, Some("".into())), None);
        let visible = [standard];
        assert!(registered_uninstaller(standard, visible.into_iter()).is_ok());
        assert!(registered_uninstaller(quiet, visible.into_iter()).is_err());
        assert!(registered_uninstaller(&format!("{standard} /other"), visible.into_iter()).is_err());
        assert!(registered_uninstaller(standard, std::iter::empty()).is_err());
    }

    #[test]
    fn completion_is_based_on_the_registration_disappearing() {
        let names = ["First App", "Second App"];
        assert!(registered_name_present(names.into_iter(), "first app"));
        assert!(registered_name_present(names.into_iter(), "SECOND APP"));
        assert!(!registered_name_present(names.into_iter(), "Removed App"));
        assert!(!registered_name_present(std::iter::empty(), "First App"));
    }

    #[test]
    fn keeps_full_executable_and_registered_argument_boundaries() {
        let exe = r"C:\Program Files (x86)\My Tools\Uninstall Demo.EXE";
        let args = r#"/remove /log "C:\My logs\A & B.log""#;
        for cmd in [format!(r#""{exe}" {args}"#), format!("{exe}\t{args}")] {
            assert_eq!(split_uninstaller(&cmd), Some((exe, args)));
        }
        assert_eq!(split_uninstaller(exe), Some((exe, "")));
        assert_eq!(split_uninstaller("MsiExec.exe /X{123}"), Some(("msiexec.exe", "/X{123}")));
        assert_eq!(split_uninstaller(r#""msiexec"/I {123}"#), Some(("msiexec.exe", "/I {123}")));
    }

    #[test]
    fn refuses_ambiguous_or_interpreted_commands_even_if_registered() {
        for cmd in [
            "", "uninstall.exe", "msiexec", r".\uninstall.exe", r"C:relative.exe", r"\\share\tool.exe",
            r"C:\App\..\other.exe", r"C:\App\remove.cmd", r#""C:\My App\remove.exe"#,
            r"C:\Vendor.exe Tools\remove.exe /quiet",
            r#""C:\My App\remove.exe"suffix"#, r"C:\Windows\System32\cmd.exe /C remove",
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -File remove.ps1",
            "C:\\App\\remove.exe\0extra", "C:\\App\\remove.exe\nextra",
        ] {
            assert!(registered_uninstaller(cmd, std::iter::once(cmd)).is_err(), "{cmd:?}");
        }
    }

    #[test]
    fn empty_relative_and_shared_install_locations_are_not_measured() {
        for raw in ["", "  ", ".", r#""""#, r"C:\", r"C:\Users\Alice", r"C:\Program Files",
            r"C:\Users\A\AppData\Local\", r"C:\Windows\System32", r"AppData\Local", r"C:\App\..\Windows"] {
            assert_eq!(install_folder(raw), None, "{raw:?}");
        }
        assert_eq!(install_folder(r#" "C:\Program Files\Demo\" "#).as_deref(), Some(r"C:\Program Files\Demo"));
    }

    #[test]
    fn related_data_requires_whole_name_or_bundle_not_a_substring() {
        let app = normalize("Code Studio");
        assert_eq!(matches(&entry("Code-Studio"), None, &app), Some(false));
        assert_eq!(matches(&entry("Other Code Studio"), None, &app), None);
        assert_eq!(matches(&entry("Code Studio Pro"), None, &app), None);
        assert_eq!(matches(&entry("anything"), Some(""), ""), None);
        for name in ["com.vendor.app", "com.vendor.app.plist", "com.vendor.app.savedState"] {
            assert_eq!(matches(&entry(name), Some("com.vendor.app"), ""), Some(true));
        }
        for name in ["com.vendor.app2", "com.vendor.app.helper", "org.other.com.vendor.app"] {
            assert_eq!(matches(&entry(name), Some("com.vendor.app"), ""), None);
        }
    }

    #[test]
    fn reject_shared_data_and_installations_with_or_without_install_location() {
        let app = entry("DemoTool");
        let root = PathBuf::from("c:/users/a/appdata/local/demotool");
        assert!(overlaps_installation(&app, std::slice::from_ref(&root)));
        assert!(overlaps_installation(&app, &[root.join("v1/remove.exe")]));
        assert!(!overlaps_installation(&entry("DemoTool2"), &[root]));
        assert!(overlaps_installation(&entry("Programs"), &[]));
        for marker in ["DemoTool.EXE", "Uninstall.exe", "app-1.0.0", "Application", "Bin", "library.dll"] {
            assert!(installation_marker(marker));
        }
        assert!(!installation_marker("app-cache"));
        assert!(!installation_marker("demo.exe.log"));
    }
}

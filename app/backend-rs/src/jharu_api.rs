use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::jharu_host::AppHandle;

/// WSL 2 的虚拟机进程：所有发行版共用一台，各发行版的虚拟磁盘挂在它上面。
const WSL_VM_PROCESSES: &[&str] = &["vmmemwsl", "vmmem"];

/// Docker 的虚拟磁盘此刻为何不能动。Docker Desktop 退出后它的 WSL 发行版
/// 会停下，但磁盘文件可以仍被 WSL 2 虚拟机占着（持有者是 System 进程）：
/// 只要还有别的发行版在跑，虚拟机就不退出。这时再提示"退出 Docker"是
/// 答非所问，所以要分清是哪一种。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DockerBlock {
    /// Docker Desktop 或 dockerd 在运行。
    DockerRunning,
    /// Docker 自己的 WSL 发行版（docker-desktop / docker-desktop-data）在运行。
    DistroRunning,
    /// Docker 没在运行，磁盘文件却被占用，而 WSL 2 虚拟机还在：多半是它
    /// 还挂着这块盘。
    FileLockedWslVm,
    /// Docker 和 WSL 虚拟机都没在运行，文件却被别的程序占用。
    FileLocked,
}

/// 一次清理里 Docker 的现场，只采集一次：进程表和 wsl.exe 都不便宜。
struct DockerUse {
    /// 规则声明的 Docker 进程里正在运行的那几个。
    running_tools: Vec<&'static str>,
    /// 正在运行的 Docker 内部发行版。
    docker_distros: Vec<String>,
    /// 其它正在运行的 WSL 发行版：它们让虚拟机保持运行。
    other_distros: Vec<String>,
    /// WSL 2 虚拟机进程在运行。
    wsl_vm: bool,
}

impl DockerUse {
    fn gather(rule: Option<&crate::rules::Rule>) -> DockerUse {
        let facts = crate::safety::Facts::gather();
        DockerUse::from_parts(rule, &facts.running, crate::settings::running_wsl_distros())
    }

    fn from_parts(
        rule: Option<&crate::rules::Rule>,
        running: &HashSet<String>,
        distros: Vec<String>,
    ) -> DockerUse {
        let running_tools = rule
            .map(|rule| rule.tools.iter().copied().filter(|tool| running.contains(*tool)).collect())
            .unwrap_or_default();
        let mut docker_distros = vec![];
        let mut other_distros = vec![];
        for name in distros {
            if crate::settings::is_docker_wsl_distro(&name) {
                docker_distros.push(name);
            } else {
                other_distros.push(name);
            }
        }
        DockerUse {
            running_tools,
            docker_distros,
            other_distros,
            wsl_vm: WSL_VM_PROCESSES.iter().any(|name| running.contains(*name)),
        }
    }

    /// Docker 的进程或发行版在运行：磁盘可能正在被写，不去动它。
    fn running_block(&self) -> Option<DockerBlock> {
        if !self.running_tools.is_empty() {
            Some(DockerBlock::DockerRunning)
        } else if !self.docker_distros.is_empty() {
            Some(DockerBlock::DistroRunning)
        } else {
            None
        }
    }

    /// 移动因文件被占用而失败时的原因；调用前已确认 Docker 并没有在运行。
    fn locked_block(&self) -> DockerBlock {
        if self.wsl_vm || !self.other_distros.is_empty() {
            DockerBlock::FileLockedWslVm
        } else {
            DockerBlock::FileLocked
        }
    }

    /// 给日志和直接调用 API 的一句话；界面按 `DockerBlock` 另行本地化。
    fn note(&self, raw: &str, block: DockerBlock) -> String {
        match block {
            DockerBlock::DockerRunning => format!(
                "{raw}: Docker is running right now ({}), so its disk may be in use. Quit Docker Desktop (or stop the Docker service) and try again.",
                self.running_tools.join(", ")
            ),
            DockerBlock::DistroRunning => format!(
                "{raw}: Docker's WSL distro is still running ({}). Quit Docker Desktop, or stop the distro with wsl --terminate <name>, and try again.",
                self.docker_distros.join(", ")
            ),
            DockerBlock::FileLockedWslVm => format!(
                "{raw}: a file inside is still open in another program, so nothing was moved. Docker Desktop is not running and its WSL distro is stopped. The file is usually held by the WSL 2 virtual machine, which keeps running while another distro does ({}). Run wsl --shutdown, then try again before anything restarts WSL.",
                self.other_distros.join(", ")
            ),
            DockerBlock::FileLocked => format!(
                "{raw}: a file inside is still open in another program, so nothing was moved. Docker Desktop is not running, so another program has the file open. Close it and try again."
            ),
        }
    }
}

#[derive(Default, Serialize)]
struct CleanOutcome {
    freed_bytes: u64,
    moved: u64,
    errors: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    docker_in_use: Vec<String>,
    /// `docker_in_use` 非空时的原因，界面据此说明该做什么。
    #[serde(skip_serializing_if = "Option::is_none")]
    docker_reason: Option<DockerBlock>,
    /// 此刻在运行、不属于 Docker 的 WSL 发行版（提示里要点名）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    wsl_running: Vec<String>,
}

/// 这次清理里的一个路径：是不是 Docker 的虚拟磁盘。
enum Target<'a> {
    Other,
    Docker(&'a DockerUse),
}

async fn scan_system(force: bool) -> Result<crate::scanner::ScanResult, String> {
    tokio::task::spawn_blocking(move || {
        let _busy = crate::autocare::activity();
        crate::scanner::scan_cached(force)
    })
    .await
    .map_err(|e| e.to_string())
}

async fn clean_paths(
    paths: Vec<String>,
    source: Option<String>,
    stamps: Option<std::collections::HashMap<String, String>>,
) -> Result<CleanOutcome, String> {
    tokio::task::spawn_blocking(move || {
        let _busy = crate::autocare::activity();
        let mut out = CleanOutcome::default();
        let rules = crate::rules::all_rules();
        let docker_rule = rules.iter().find(|rule| rule.id == "docker");
        let docker_roots = docker_rule.as_ref().map(|rule| rule.paths()).unwrap_or_default();
        let mut docker_use: Option<DockerUse> = None;
        let mut facts = None;
        let mut rule_roots = None;
        let mut seen = HashSet::new();
        for raw in paths {
            let path = PathBuf::from(&raw);
            if !seen.insert(path.clone()) { continue; }
            if crate::deep::protected_target(&path) {
                out.errors.push(format!("{raw}: protected folder"));
                continue;
            }
            if let Err(e) = crate::walk::ensure_no_links(&path) {
                out.errors.push(format!("{raw}: {e}"));
                continue;
            }
            let stamp = stamps.as_ref().and_then(|s| s.get(&raw)).map(String::as_str);
            if !stamp.is_some_and(|s| crate::junk::matches_scan(&path, s)) {
                out.errors.push(format!("{raw}: changed since the scan, skipped"));
                continue;
            }
            let is_docker = docker_roots.iter().any(|root| crate::safety::is_under(&path, root));
            // 进程表和 wsl.exe 都不便宜：碰到第一项 Docker 路径时才看一次现场。
            let target = if is_docker {
                let docker = docker_use.get_or_insert_with(|| DockerUse::gather(docker_rule));
                out.wsl_running = docker.other_distros.clone();
                Target::Docker(docker)
            } else {
                Target::Other
            };
            let facts = facts.get_or_insert_with(crate::safety::Facts::gather);
            let roots = rule_roots.get_or_insert_with(|| rules.iter()
                .flat_map(|rule| rule.paths().into_iter().map(move |p| (p, rule))).collect::<Vec<_>>());
            if !is_docker && busy_target(&path, facts, roots) {
                out.errors.push(format!("{raw}: a program is using this location, skipped"));
                continue;
            }
            clean_one(&mut out, &raw, &path, target, source.as_deref(), stamp);
        }
        if out.moved > 0 {
            crate::deep::invalidate_cache();
            crate::scanner::invalidate_cache();
        }
        out
    })
    .await
    .map_err(|e| e.to_string())
}

fn busy_target(path: &Path, facts: &crate::safety::Facts, roots: &[(PathBuf, &crate::rules::Rule)]) -> bool {
    !facts.running_from(path).is_empty() || roots.iter().any(|(root, rule)| {
        crate::safety::is_under(path, root) && (
            rule.tools.iter().any(|name| facts.running.contains(*name))
            || rule.lock.is_some_and(|lock| crate::safety::lock_held(&root.join(lock)))
            || (rule.id == "uv" && facts.uv_symlink_mode)
        )
    })
}

/// 清理一项：先看 Docker 是否在运行，再移动；移动被拒时说清原因。
fn clean_one(out: &mut CleanOutcome, raw: &str, path: &Path, target: Target<'_>, source: Option<&str>, stamp: Option<&str>) {
    // 1. Docker 的进程或发行版在运行：磁盘可能正在被写，不去动它。
    if let Target::Docker(docker) = target {
        if let Some(block) = docker.running_block() {
            leave_docker(out, raw, block, docker);
            return;
        }
    }

    let size = crate::usage::reclaimable(path);
    // Measuring a large folder can take long enough for its path to change.
    if let Err(e) = crate::walk::ensure_no_links(path) {
        out.errors.push(format!("{raw}: {e}"));
        return;
    }
    if crate::deep::protected_target(path) || stamp.is_some_and(|s| !crate::junk::matches_scan(path, s)) {
        out.errors.push(format!("{raw}: changed since the scan, skipped"));
        return;
    }
    let moved = crate::trashlog::to_bin_detailed(std::slice::from_ref(&path));
    let sharing_violation = moved.as_ref().err().is_some_and(|e| recycle_bin_sharing_error(e));
    match (target, moved) {
        (_, Ok(())) if path.symlink_metadata().is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => {
            out.moved += 1;
            out.freed_bytes += size;
            crate::trashlog::record(path, size, source.unwrap_or("Env-Tools"));
        }
        (_, Ok(())) => out.errors.push(format!("{raw}: could not verify the move to the recycle bin")),
        // 2. Docker 没在运行，Windows 却因文件被占用拒绝移动：说清最可能是谁占着。
        (Target::Docker(docker), Err(_)) if sharing_violation => {
            leave_docker(out, raw, docker.locked_block(), docker);
        }
        (_, Err(e)) if path.exists() && (sharing_violation || e.to_string().contains("aborted")) => out.errors.push(format!(
            "{raw}: something inside is open in another program, so nothing was moved. Close programs that may be using it and try again."
        )),
        (_, Err(e)) => out.errors.push(format!("{raw}: {e}")),
    }
}

/// 把一项 Docker 数据留在原地，并记下为什么。
fn leave_docker(out: &mut CleanOutcome, raw: &str, block: DockerBlock, docker: &DockerUse) {
    out.errors.push(docker.note(raw, block));
    out.docker_in_use.push(raw.to_string());
    // 多项时保留第一个原因：它们都在同一个现场里。
    out.docker_reason.get_or_insert(block);
}

fn recycle_bin_sharing_error(error: &trash::Error) -> bool {
    // IFileOperation reports shell HRESULTs as well as HRESULT_FROM_WIN32.
    matches!(error, trash::Error::Os { code, .. }
        if matches!(*code as u32, 0x8027_0027 | 0x8027_0028 | 0x8007_0020 | 0x8007_0021))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn all_manual_sources_skip_missing_or_changed_scan_stamps() {
        let dir = std::env::temp_dir().join(format!("env-manual-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("example");
        std::fs::write(&path, "old").unwrap();
        let key = path.to_string_lossy().to_string();
        let stamp = crate::junk::scan_stamp(&path).unwrap();
        std::fs::rename(&path, dir.join("renamed")).unwrap();
        std::fs::write(&path, "new").unwrap();
        assert!(!crate::junk::matches_scan(&path, &stamp));
        for source in ["Deep clean", "Dev clean", "Python", "Browsers", "ML models", "Desktop", "Uninstaller", "Junk files"] {
            for stamps in [None, Some(std::collections::HashMap::from([(key.clone(), stamp.clone())]))] {
                let out = clean_paths(vec![key.clone()], Some(source.into()), stamps).await.unwrap();
                assert_eq!(out.moved, 0);
                assert!(out.errors[0].contains("changed since the scan"));
            }
        }
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn running_from_target_blocks_manual_clean() {
        let path = std::env::temp_dir().join("env-tools-test");
        let mut facts = crate::safety::Facts::default();
        assert!(!busy_target(&path, &facts, &[]));
        facts.exes.push(path.join("python"));
        assert!(busy_target(&path, &facts, &[]));
    }


    #[test]
    fn detects_shell_sharing_errors_without_relying_on_localized_text() {
        let error = |code| trash::Error::Os { code, description: String::new() };
        assert!(recycle_bin_sharing_error(&error(-2144927704)));
        assert!(recycle_bin_sharing_error(&error(0x8007_0020u32 as i32)));
        assert!(!recycle_bin_sharing_error(&error(0x8007_0005u32 as i32)));
    }

    #[test]
    fn only_the_docker_internal_distros_block_docker_cleanup() {
        assert!(crate::settings::is_docker_wsl_distro("docker-desktop"));
        assert!(crate::settings::is_docker_wsl_distro("Docker-Desktop-Data"));
        assert!(!crate::settings::is_docker_wsl_distro("Ubuntu-22.04"));
        assert!(!crate::settings::is_docker_wsl_distro("docker-desktop-backup"));
    }

    fn names(list: &[&str]) -> HashSet<String> {
        list.iter().map(|name| name.to_string()).collect()
    }

    fn docker_rule() -> Option<crate::rules::Rule> {
        crate::rules::all_rules().into_iter().find(|rule| rule.id == "docker")
    }

    /// The report from a Windows machine: Docker Desktop had quit and
    /// `docker-desktop` showed as stopped, yet `main\ext4.vhdx` was still held
    /// (by the System process) because `vmmemWSL` was up for another distro.
    #[test]
    fn docker_that_quit_while_the_wsl_vm_stays_up_is_not_reported_as_running() {
        let quit = DockerUse::from_parts(
            docker_rule().as_ref(),
            &names(&["vmmemwsl", "explorer"]),
            vec!["Ubuntu-20.04".into()],
        );
        assert_eq!(quit.running_block(), None, "nothing of Docker is running");
        assert_eq!(quit.locked_block(), DockerBlock::FileLockedWslVm);
        let note = quit.note("C:/Docker/wsl", DockerBlock::FileLockedWslVm);
        assert!(note.contains("Docker Desktop is not running"), "{note}");
        assert!(note.contains("wsl --shutdown") && note.contains("Ubuntu-20.04"), "{note}");
    }

    #[test]
    fn a_running_docker_app_is_told_apart_from_a_running_distro() {
        let app = DockerUse::from_parts(
            docker_rule().as_ref(),
            &names(&["docker desktop", "vmmemwsl"]),
            vec!["Ubuntu-20.04".into()],
        );
        assert_eq!(app.running_tools, vec!["docker desktop"]);
        assert_eq!(app.running_block(), Some(DockerBlock::DockerRunning));

        let distro = DockerUse::from_parts(
            docker_rule().as_ref(),
            &names(&["explorer"]),
            vec!["Ubuntu-22.04".into(), "docker-desktop".into()],
        );
        assert_eq!(distro.running_block(), Some(DockerBlock::DistroRunning));
        assert_eq!(distro.docker_distros, vec!["docker-desktop".to_string()]);
        assert_eq!(distro.other_distros, vec!["Ubuntu-22.04".to_string()]);
        assert!(distro.note("C:/Docker/wsl", DockerBlock::DistroRunning).contains("wsl --terminate"));
    }

    #[test]
    fn a_locked_disk_with_no_wsl_at_all_blames_no_virtual_machine() {
        let none = DockerUse::from_parts(docker_rule().as_ref(), &names(&["explorer"]), vec![]);
        assert_eq!(none.running_block(), None);
        assert_eq!(none.locked_block(), DockerBlock::FileLocked);
        // The path is chosen not to contain the word, so only the wording is checked.
        let note = none.note("/home/me/.local/share/docker", DockerBlock::FileLocked);
        assert!(!note.to_lowercase().contains("wsl"), "{note}");
        assert!(note.contains("Docker Desktop is not running"), "{note}");
    }

    /// The interface picks its wording from these names.
    #[test]
    fn the_reason_reaches_the_interface_as_a_stable_name() {
        assert_eq!(serde_json::to_string(&DockerBlock::FileLockedWslVm).unwrap(), "\"file_locked_wsl_vm\"");
        assert_eq!(serde_json::to_string(&DockerBlock::DockerRunning).unwrap(), "\"docker_running\"");

        let quit = DockerUse::from_parts(docker_rule().as_ref(), &names(&["vmmemwsl"]), vec!["Ubuntu-20.04".into()]);
        let mut out = CleanOutcome::default();
        leave_docker(&mut out, "C:/Docker/wsl", quit.locked_block(), &quit);
        out.wsl_running = quit.other_distros.clone();
        let json = serde_json::to_value(&out).unwrap();
        assert_eq!(json["docker_reason"], "file_locked_wsl_vm");
        assert_eq!(json["docker_in_use"], serde_json::json!(["C:/Docker/wsl"]));
        assert_eq!(json["wsl_running"], serde_json::json!(["Ubuntu-20.04"]));
        assert_eq!(json["freed_bytes"], 0);

        // A clean that never met Docker sends the same payload as before.
        let plain = serde_json::to_value(CleanOutcome::default()).unwrap();
        assert!(plain.get("docker_reason").is_none());
        assert!(plain.get("docker_in_use").is_none());
        assert!(plain.get("wsl_running").is_none());
    }

    /// A small temp file held open without any sharing, so the Recycle Bin
    /// cannot move it. The holder stays open for as long as the caller keeps it.
    #[cfg(windows)]
    fn held_file(tag: &str) -> (PathBuf, std::fs::File) {
        use std::os::windows::fs::OpenOptionsExt;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("envtools {tag} {} {nanos}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("ext4.vhdx");
        std::fs::write(&file, "not a real disk").unwrap();
        let holder = std::fs::OpenOptions::new().read(true).share_mode(0).open(&file).unwrap();
        (file, holder)
    }

    /// The whole path, on a real file: Windows refuses to move it, and Docker's
    /// disk is left in place with the reason, not with "quit Docker Desktop".
    #[cfg(windows)]
    #[test]
    fn a_docker_disk_still_held_open_is_left_in_place_with_the_reason() {
        let (file, holder) = held_file("docker disk");
        let quit = DockerUse::from_parts(
            docker_rule().as_ref(),
            &names(&["vmmemwsl", "explorer"]),
            vec!["Ubuntu-20.04".into()],
        );
        let raw = file.to_string_lossy().into_owned();
        let mut out = CleanOutcome::default();
        clean_one(&mut out, &raw, &file, Target::Docker(&quit), Some("test"), None);
        let exists_after = file.exists();
        drop(holder);
        let _ = std::fs::remove_dir_all(file.parent().unwrap());

        assert!(exists_after, "a disk that is in use stays where it is");
        assert_eq!(out.docker_in_use, vec![raw.clone()]);
        assert_eq!(out.docker_reason, Some(DockerBlock::FileLockedWslVm));
        assert_eq!(out.freed_bytes, 0);
        assert_eq!(out.errors.len(), 1, "{:?}", out.errors);
        assert!(out.errors[0].contains("Docker Desktop is not running"), "{}", out.errors[0]);
    }

    #[cfg(windows)]
    #[test]
    fn any_other_file_in_use_gets_the_plain_message() {
        let (file, holder) = held_file("plain file");
        let raw = file.to_string_lossy().into_owned();
        let mut out = CleanOutcome::default();
        clean_one(&mut out, &raw, &file, Target::Other, Some("test"), None);
        let exists_after = file.exists();
        drop(holder);
        let _ = std::fs::remove_dir_all(file.parent().unwrap());

        assert!(exists_after);
        assert!(out.docker_in_use.is_empty());
        assert_eq!(out.docker_reason, None);
        assert_eq!(out.errors.len(), 1, "{:?}", out.errors);
        assert!(out.errors[0].contains("something inside is open in another program"), "{}", out.errors[0]);
    }
}

fn arg<T: DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
    let value = args.get(name).ok_or_else(|| format!("missing argument: {name}"))?;
    serde_json::from_value(value.clone()).map_err(|e| format!("invalid argument {name}: {e}"))
}

fn optional<T: DeserializeOwned>(args: &Value, name: &str) -> Result<Option<T>, String> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|e| format!("invalid argument {name}: {e}")),
    }
}

fn response<T: Serialize>(result: Result<T, String>) -> Result<Value, String> {
    result.and_then(|value| serde_json::to_value(value).map_err(|e| e.to_string()))
}

fn value<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

pub async fn execute(command: &str, args: Value) -> Result<Value, String> {
    let app = AppHandle;
    match command {
        "scan_system" => response(scan_system(optional(&args, "force")?.unwrap_or(false)).await),
        "clean_paths" => response(clean_paths(
            arg(&args, "paths")?, optional(&args, "source")?, optional(&args, "stamps")?,
        ).await),
        "reclaimable_details" => {
            let path: String = arg(&args, "path")?;
            let stamp: String = arg(&args, "stamp")?;
            tokio::task::spawn_blocking(move || {
                let path = PathBuf::from(path);
                if !crate::junk::matches_scan(&path, &stamp) { return Err("Scan expired".to_string()); }
                let (bytes, exact) = crate::usage::measured_reclaimable(&path);
                if !crate::junk::matches_scan(&path, &stamp) { return Err("Scan expired".to_string()); }
                Ok(serde_json::json!({ "bytes":bytes, "exact":exact }))
            }).await.map_err(|e| e.to_string())?
        }
        "reclaimable_size" => {
            let path: String = arg(&args, "path")?;
            response(
                tokio::task::spawn_blocking(move || crate::usage::reclaimable(&PathBuf::from(path)))
                    .await
                    .map_err(|e| e.to_string()),
            )
        }
        "cancel_deep_scan" => {
            crate::deep::cancel(&arg::<String>(&args, "token")?);
            Ok(Value::Null)
        }
        "deep_scan" => response(
            crate::deep::deep_scan(
                app,
                optional(&args, "path")?,
                arg(&args, "token")?,
                optional(&args, "force")?.unwrap_or(false),
            )
            .await,
        ),
        "browser_scan" => response(crate::browsers::browser_scan().await),
        "list_apps" => response(crate::apps::list_apps(app, optional(&args, "token")?).await),
        "app_leftovers" => response(
            crate::apps::app_leftovers(optional(&args, "bundle_id")?, arg(&args, "name")?).await,
        ),
        "run_uninstaller" => response(crate::apps::run_uninstaller(
            app, arg(&args, "name")?, arg(&args, "command")?,
        ).await),
        "drive_health" => response(crate::health::drive_health(app).await),
        "junk_scan" => response(crate::junk::junk_scan().await),
        "model_scan" => response(crate::models::model_scan().await),
        "python_scan" => response(crate::python::python_scan().await),
        "desktop_scan" => response(crate::desktop::desktop_scan().await),
        "move_to_folder" => response(
            crate::desktop::move_to_folder(arg(&args, "paths")?, arg(&args, "destination")?, arg(&args, "stamps")?).await,
        ),
        "worktree_scan" => response(crate::worktrees::worktree_scan().await),
        "remove_worktrees" => response(
            crate::worktrees::remove_worktrees(app, arg(&args, "items")?, arg(&args, "token")?).await,
        ),
        "clean_locations" => response(
            crate::cleaning::clean_locations(app, arg(&args, "ids")?, arg(&args, "token")?).await,
        ),
        "bin_list" => response(crate::bin::bin_list().await),
        "bin_log" => response(crate::bin::bin_log().await),
        "bin_purge" => response(
            crate::bin::bin_purge(
                app,
                arg(&args, "items")?,
                arg(&args, "scope")?,
                optional(&args, "days")?,
                arg(&args, "token")?,
            )
            .await,
        ),
        "bin_restore" => response(
            crate::bin::bin_restore(app, arg(&args, "ids")?, arg(&args, "token")?).await,
        ),
        "bin_cancel" => {
            crate::bin::bin_cancel(arg(&args, "token")?);
            value(())
        }
        "build_scan" => response(
            crate::projects::build_scan(app, arg(&args, "extra_roots")?, arg(&args, "token")?).await,
        ),
        "remove_build_folders" => response(
            crate::projects::remove_build_folders(app, arg(&args, "items")?, arg(&args, "token")?).await,
        ),
        "cancel_build_work" => {
            crate::projects::cancel_build_work(arg(&args, "token")?);
            value(())
        }
        "system_space_scan" => response(crate::system_space::system_space_scan().await),
        "system_space_inspect" => response(
            crate::system_space::system_space_inspect(app, arg(&args, "item_id")?, arg(&args, "token")?).await,
        ),
        "system_space_run" => response(
            crate::system_space::system_space_run(app, arg(&args, "action_id")?, arg(&args, "token")?).await,
        ),
        "system_space_cancel" => {
            crate::system_space::system_space_cancel(arg(&args, "token")?);
            value(())
        }
        "dupes_default_roots" => value(crate::dupes::dupes_default_roots()),
        "dupes_check_folder" => response(crate::dupes::dupes_check_folder(arg(&args, "path")?)),
        "dupes_scan" => response(
            crate::dupes::dupes_scan(app, arg(&args, "request")?, arg(&args, "token")?).await,
        ),
        "dupes_remove" => response(
            crate::dupes::dupes_remove(app, arg(&args, "groups")?, arg(&args, "token")?).await,
        ),
        "dupes_cancel" => {
            crate::dupes::dupes_cancel(arg(&args, "token")?);
            value(())
        }
        "history_overview" => response(crate::spacehistory::history_overview(app).await),
        "history_compare" => response(
            crate::spacehistory::history_compare(app, optional(&args, "root")?, optional(&args, "from_ts")?).await,
        ),
        "history_forecasts" => response(crate::spacehistory::history_forecasts(app).await),
        "history_verdict" => response(crate::spacehistory::history_verdict(arg(&args, "path")?).await),
        "history_snapshot_now" => response(
            crate::spacehistory::history_snapshot_now(app, optional(&args, "root")?).await,
        ),
        "history_cancel" => {
            crate::spacehistory::history_cancel();
            value(())
        }
        "autocare_set" => response(crate::autocare::autocare_set(app, arg(&args, "settings")?).await),
        "autocare_preview" => response(
            crate::autocare::autocare_preview(app, optional(&args, "settings")?).await,
        ),
        "autocare_run_now" => response(
            crate::autocare::autocare_run_now(app, arg(&args, "paths")?, optional(&args, "settings")?).await,
        ),
        "autocare_test_alert" => response(crate::autocare::autocare_test_alert(app)),
        "sandbox_scan" => response(crate::sandboxes::sandbox_scan(app, arg(&args, "token")?).await),
        "remove_sandbox_items" => response(
            crate::sandboxes::remove_sandbox_items(app, arg(&args, "items")?, arg(&args, "token")?).await,
        ),
        "cancel_sandbox_task" => {
            crate::sandboxes::cancel_sandbox_task(arg(&args, "token")?);
            value(())
        }
        "ai_tools_scan" => response(crate::ai_tools::ai_tools_scan().await),
        "remove_ai_leftovers" => response(
            crate::ai_tools::remove_ai_leftovers(app, arg(&args, "items")?, arg(&args, "token")?).await,
        ),
        "cancel_ai_removal" => {
            crate::ai_tools::cancel_ai_removal(arg(&args, "token")?);
            value(())
        }
        "startup_scan" => response(crate::startup::startup_scan(app, optional(&args, "token")?).await),
        "set_startup_enabled" => response(
            crate::startup::set_startup_enabled(arg(&args, "ids")?, arg(&args, "enable")?).await,
        ),
        "overview_quick" => response(crate::overview::overview_quick(app).await),
        "overview_map" => response(
            crate::overview::overview_map(app, arg(&args, "root")?).await,
        ),
        "overview_cleanable" => response(crate::overview::overview_cleanable().await),
        "overview_star_done" => response(crate::overview::overview_star_done(app).await),
        "process_list" => response(crate::processes::process_list().await),
        "process_close" => response(
            crate::processes::process_close(app, arg(&args, "items")?, arg(&args, "token")?).await,
        ),
        "process_force_quit" => response(crate::processes::process_force_quit(arg(&args, "items")?).await),
        "process_cancel" => {
            crate::processes::process_cancel(arg(&args, "token")?);
            value(())
        }
        "gadget_get" => response(crate::gadget::gadget_get()),
        "gadget_set" => response(crate::gadget::gadget_set(arg(&args, "enabled")?, arg(&args, "mode")?)),
        "gadget_position" => response(crate::gadget::gadget_position(optional(&args, "right")?, optional(&args, "y")?)),
        "overview_load" => crate::gadget::overview_load().await,
        "gadget_snapshot" => response(crate::gadget::gadget_snapshot().await),
        _ => Err(format!("unknown disk command: {command}")),
    }
}

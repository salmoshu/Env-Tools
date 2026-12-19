//! `apply-update` 子命令：zip/tar.gz 升级包的解压与目录交换（v0.7.7 起原生实现，
//! 取代 Electron 运行时生成的 upgrade.ps1/upgrade.sh 与 Expand-Archive/tar 调用）。
//!
//! 调用方（Electron 主进程）在退出前 detached 拉起：
//!   env-tools-api apply-update --archive <zip|tar.gz> --cur <安装目录> --exe <Env-Tools.exe|Env-Tools>
//! 本进程与正在运行的 server 实例互不干扰（不连端口），处理完直接 exit，不起 server。
//!
//! 语义与原脚本一致：等旧进程退出 → cur 改名 cur.old → 新目录就位 → 拉起新 exe →
//! 5s 后验证；任何一步失败都回滚到旧版本。退出码 0 成功 / 1 失败。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

/// 超时保留当前安装，不按同名进程强制终止其他实例。
const WAIT_EXIT_SECS: u64 = 60;
/// 新 exe 拉起后的存活验证延迟（同原脚本 Start-Sleep 5）
const VERIFY_DELAY_SECS: u64 = 5;

struct Options {
    archive: PathBuf,
    cur: PathBuf,
    exe: String,
}

pub fn run(args: &[String]) -> i32 {
    let opts = match parse_args(args) {
        Ok(opts) => opts,
        Err(err) => {
            eprintln!("[apply-update] {err}");
            return 1;
        }
    };
    // 本进程若以 <cur> 内的二进制运行（Electron 就地拉起 env-tools-api），自身镜像
    // 会永久占住"后端二进制"探测锁、Windows 上还会卡住目录改名：复制自身到 cur 同级
    // 临时目录接力执行，原进程随即退出释放锁。
    if exe_inside(&opts.cur) {
        if std::env::var_os("ENV_TOOLS_APPLY_UPDATE_SELFCOPY").is_some() {
            // 兜底防死循环：接力副本落在 cur 外，正常不会走到这里
            eprintln!("[apply-update] self-copy still resolves inside install dir; aborting");
            return 1;
        }
        match reexec_from_copy(&opts, args) {
            // 副本已 detached 拉起，本进程直接退出释放文件锁
            Ok(()) => std::process::exit(0),
            Err(err) => {
                eprintln!("[apply-update] self-copy re-exec failed: {err}");
                return 1;
            }
        }
    }
    let result = execute(&opts);
    if let Some(dir) = verified_selfcopy(&opts) {
        remove_selfcopy_dir(&dir);
    }
    match result {
        Ok(()) => {
            eprintln!("[apply-update] done");
            0
        }
        Err(err) => {
            eprintln!("[apply-update] FAILED: {err}");
            1
        }
    }
}

fn parse_args(args: &[String]) -> Result<Options, String> {
    let mut archive = None;
    let mut cur = None;
    let mut exe = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--archive" => archive = iter.next().cloned(),
            "--cur" => cur = iter.next().cloned(),
            "--exe" => exe = iter.next().cloned(),
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    let archive = PathBuf::from(archive.ok_or("missing --archive <path>")?);
    // 去掉结尾分隔符，避免 cur.old 等派生路径出现双斜杠
    let cur_raw = cur.ok_or("missing --cur <dir>")?;
    let cur = PathBuf::from(cur_raw.trim_end_matches(['/', '\\']));
    let exe = exe.ok_or("missing --exe <name>")?;
    if !archive.is_file() {
        return Err(format!("archive not found: {}", archive.display()));
    }
    if !cur.is_dir() {
        return Err(format!("install dir not found: {}", cur.display()));
    }
    if !cur.is_absolute()
        || cur.parent().is_none()
        || cur.is_symlink()
        || !archive.is_absolute()
        || !matches!(exe.as_str(), "Env-Tools.exe" | "Env-Tools")
        || !cur.join(&exe).is_file()
    {
        return Err("invalid installation or archive path".into());
    }
    Ok(Options { archive, cur, exe })
}

/// 当前进程镜像是否位于 dir 内（Windows 路径大小写不敏感）。
fn exe_inside(dir: &Path) -> bool {
    let Ok(self_exe) = std::env::current_exe() else {
        return false;
    };
    let self_exe = self_exe.canonicalize().unwrap_or(self_exe);
    let dir = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    if cfg!(windows) {
        self_exe
            .to_string_lossy()
            .to_lowercase()
            .starts_with(dir.to_string_lossy().to_lowercase().as_str())
    } else {
        self_exe.starts_with(&dir)
    }
}

/// 复制自身到 cur 同级临时目录并 detached 接力执行同一子命令。
fn reexec_from_copy(opts: &Options, args: &[String]) -> Result<(), String> {
    let self_exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
    let parent = opts.cur.parent().ok_or("install dir has no parent")?;
    let copy_dir = parent.join(format!(".env-tools-update-self-{}", std::process::id()));
    std::fs::create_dir(&copy_dir)
        .map_err(|e| format!("cannot create {}: {e}", copy_dir.display()))?;
    let file_name = self_exe.file_name().ok_or("current exe has no file name")?;
    let copy_exe = copy_dir.join(file_name);
    std::fs::copy(&self_exe, &copy_exe).map_err(|e| {
        format!(
            "cannot copy {} to {}: {e}",
            self_exe.display(),
            copy_exe.display()
        )
    })?;
    #[cfg(unix)]
    mark_executable(&copy_exe);
    eprintln!(
        "[apply-update] re-executing from {} ...",
        copy_exe.display()
    );
    let mut cmd = Command::new(&copy_exe);
    cmd.arg("apply-update")
        .args(args)
        .current_dir(&copy_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("ENV_TOOLS_APPLY_UPDATE_SELFCOPY", &copy_dir);
    detach(&mut cmd);
    cmd.spawn()
        .map_err(|e| format!("cannot spawn self copy: {e}"))?;
    Ok(())
}

fn verified_selfcopy(opts: &Options) -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("ENV_TOOLS_APPLY_UPDATE_SELFCOPY")?);
    let suffix = dir
        .file_name()?
        .to_str()?
        .strip_prefix(".env-tools-update-self-")?;
    if suffix.parse::<u32>().is_err()
        || dir.is_symlink()
        || dir.parent()?.canonicalize().ok()? != opts.cur.parent()?.canonicalize().ok()?
        || std::env::current_exe()
            .ok()?
            .parent()?
            .canonicalize()
            .ok()?
            != dir.canonicalize().ok()?
    {
        return None;
    }
    Some(dir)
}

fn validate_layout(dir: &Path, exe: &str) -> Result<(), String> {
    let backend = if exe.ends_with(".exe") {
        "env-tools-api.exe"
    } else {
        "env-tools-api"
    };
    let backend = format!("resources/app/backend-rs/target/release/{backend}");
    for relative in [
        exe,
        backend.as_str(),
        "resources/VERSION",
        "resources/app/package.json",
        "resources/app/electron/main.js",
        "resources/app/electron/preload.js",
        "resources/app/dist/index.html",
        "resources/app/dist/assets/app.js",
        "resources/scripts/setup.sh",
        "resources/scripts/setup.ps1",
    ] {
        let file = dir.join(relative);
        if !file.is_file() || file.is_symlink() || file.metadata().map_or(true, |m| m.len() == 0) {
            return Err(format!("incomplete update package: {relative}"));
        }
    }
    let version =
        std::fs::read_to_string(dir.join("resources/VERSION")).map_err(|e| e.to_string())?;
    let data = std::fs::read(dir.join("resources/app/package.json")).map_err(|e| e.to_string())?;
    let meta: serde_json::Value = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
    if version.trim().is_empty() || meta["version"].as_str() != Some(version.trim()) {
        return Err("version disagreement in update package".into());
    }
    Ok(())
}

fn execute(opts: &Options) -> Result<(), String> {
    let exe_path = opts.cur.join(&opts.exe);
    let backend = opts
        .cur
        .join("resources")
        .join("app")
        .join("backend-rs")
        .join("target")
        .join("release")
        .join(if cfg!(windows) {
            "env-tools-api.exe"
        } else {
            "env-tools-api"
        });
    let probes = vec![exe_path.clone(), backend.clone()];

    // 1. 解压到 cur 同级临时目录（同卷，保证后续 rename/move 可用）
    let parent = opts
        .cur
        .parent()
        .ok_or("install dir has no parent")?
        .to_path_buf();
    let temp = TempDir::new(parent.join(format!(".env-tools-update-{}", std::process::id())))?;
    let extract_dir = temp.path().join("extracted");
    std::fs::create_dir_all(&extract_dir)
        .map_err(|e| format!("cannot create {}: {e}", extract_dir.display()))?;
    eprintln!("[apply-update] extracting {} ...", opts.archive.display());
    let name = opts
        .archive
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if name.ends_with(".zip") {
        extract_zip(&opts.archive, &extract_dir)?;
    } else if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        extract_targz(&opts.archive, &extract_dir)?;
    } else {
        return Err(format!(
            "unsupported archive type (expect .zip or .tar.gz): {name}"
        ));
    }
    // 校验：恰好一个顶层目录且内含 <exe>（口径同 Electron extractUpdate 调用方）
    let entries: Vec<PathBuf> = std::fs::read_dir(&extract_dir)
        .map_err(|e| format!("cannot list {}: {e}", extract_dir.display()))?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .collect();
    if entries.len() != 1 {
        return Err(format!(
            "unexpected package layout: {} top-level entries (expect exactly 1)",
            entries.len()
        ));
    }
    let new_dir = entries.into_iter().next().unwrap();
    if !new_dir.is_dir() || !new_dir.join(&opts.exe).is_file() {
        return Err(format!(
            "unexpected package layout: {} missing {}",
            new_dir.display(),
            opts.exe
        ));
    }

    validate_layout(&new_dir, &opts.exe)?;
    if !wait_until_unlocked(&probes, WAIT_EXIT_SECS) {
        return Err("old process still running; install dir untouched".into());
    }
    // A unique backup is outside the extraction guard, so failure to restore
    // cannot lose the original installation on scope exit.
    let old = suffixed(&opts.cur, &format!(".old-{}", std::process::id()));
    let activate = || {
        #[cfg(unix)]
        {
            mark_executable(&exe_path);
            mark_executable(&backend);
        }
        let mut child =
            spawn_detached(&exe_path, &opts.cur).map_err(|e| format!("start failed: {e}"))?;
        std::thread::sleep(Duration::from_secs(VERIFY_DELAY_SECS));
        match child.try_wait() {
            Ok(None) => Ok(()),
            Ok(Some(status)) => Err(format!("new version exited early: {status}")),
            Err(e) => Err(format!("cannot verify launch: {e}")),
        }
    };
    replace_install(&opts.cur, &new_dir, &old, activate, || {
        spawn_detached(&exe_path, &opts.cur)
            .map(|_| ())
            .map_err(|e| e.to_string())
    })?;
    remove_dir_all_retry(&old);
    Ok(())
}

fn replace_install(
    cur: &Path,
    staged: &Path,
    backup: &Path,
    activate: impl FnOnce() -> Result<(), String>,
    restart: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if backup.symlink_metadata().is_ok() {
        return Err(format!("backup already exists: {}", backup.display()));
    }
    std::fs::rename(cur, backup).map_err(|e| format!("cannot back up {}: {e}", cur.display()))?;
    let failure = match std::fs::rename(staged, cur) {
        Err(e) => format!("cannot place new version: {e}"),
        Ok(()) => match activate() {
            Ok(()) => return Ok(()),
            Err(reason) => {
                std::fs::rename(cur, staged).map_err(|e| {
                    format!(
                        "{reason}; rollback blocked: {e}; previous version at {}",
                        backup.display()
                    )
                })?;
                reason
            }
        },
    };
    std::fs::rename(backup, cur).map_err(|e| {
        format!(
            "{failure}; rollback failed: {e}; previous version at {}",
            backup.display()
        )
    })?;
    restart()
        .map_err(|err| format!("{failure}; previous version restored but cannot restart: {err}"))?;
    Err(format!("{failure}; rolled back to previous version"))
}

/// "进程是否还活着"探测：以写模式打开目标文件（不落任何字节，纯访问位探测）。
/// 运行中的可执行文件（Windows 共享冲突 / Linux ETXTBSY）会打开失败；文件不存在
/// 视为未运行。注意必须用 write 而非 append：Windows 11 24H2 起运行中镜像的
/// FILE_APPEND_DATA 打开不再被拒（实测可成功），FILE_WRITE_DATA 仍会冲突。
fn path_locked(path: &Path) -> bool {
    match std::fs::OpenOptions::new().write(true).open(path) {
        Ok(_) => false,
        Err(err) => err.kind() != std::io::ErrorKind::NotFound,
    }
}

fn wait_until_unlocked(probes: &[PathBuf], max_secs: u64) -> bool {
    for _ in 0..=max_secs {
        if !probes.iter().any(|p| path_locked(p)) {
            return true;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    false
}

/// detached 拉起（等价原脚本的 Start-Process / nohup）：stdio 全空，Windows 加
/// DETACHED_PROCESS 标志，unix 直接 spawn（父进程退出后子进程由 init 收养）。
fn spawn_detached(exe: &Path, workdir: &Path) -> std::io::Result<std::process::Child> {
    let mut cmd = Command::new(exe);
    cmd.current_dir(workdir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    detach(&mut cmd);
    cmd.spawn()
}

fn detach(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    {
        let _ = cmd;
    }
}

#[cfg(unix)]
fn mark_executable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if path.is_file() {
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
    }
}

/// `path` 同级派生路径（保持 OsString，不经过 UTF-8 转换）：cur → cur.old
fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn extract_zip(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive)
        .map_err(|e| format!("cannot open {}: {e}", archive.display()))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("invalid zip {}: {e}", archive.display()))?;
    for index in 0..zip.len() {
        let mut entry = zip
            .by_index(index)
            .map_err(|e| format!("zip entry #{index}: {e}"))?;
        // enclosed_name 过滤 zip-slip（绝对路径/.. 穿越）
        let name = entry.enclosed_name().ok_or("invalid zip path")?;
        let out = dest.join(name);
        if entry.is_dir() {
            std::fs::create_dir_all(&out)
                .map_err(|e| format!("cannot create {}: {e}", out.display()))?;
            continue;
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let mut target = std::fs::File::create(&out)
            .map_err(|e| format!("cannot write {}: {e}", out.display()))?;
        std::io::copy(&mut entry, &mut target)
            .map_err(|e| format!("cannot extract {}: {e}", out.display()))?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&out, std::fs::Permissions::from_mode(mode));
        }
    }
    Ok(())
}

fn extract_targz(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive)
        .map_err(|e| format!("cannot open {}: {e}", archive.display()))?;
    let decoder = flate2::read::GzDecoder::new(file);
    let mut tar = tar::Archive::new(decoder);
    for entry in tar.entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let kind = entry.header().entry_type();
        if (!kind.is_file() && !kind.is_dir())
            || !entry.unpack_in(dest).map_err(|e| e.to_string())?
        {
            return Err("unexpected link or invalid archive path".into());
        }
    }
    Ok(())
}

/// 临时目录守卫：离开作用域即尽力删除（交换完成后 extracted/ 已空）
struct TempDir(PathBuf);

impl TempDir {
    fn new(path: PathBuf) -> Result<Self, String> {
        std::fs::create_dir(&path).map_err(|e| format!("cannot create {}: {e}", path.display()))?;
        Ok(Self(path))
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 接力副本目录收尾：unix 直接删；Windows 运行中的自身 exe 删不掉，交给后台
/// powershell 延迟删除（本进程退出后锁才释放）。路径经环境变量传入，避免命令行
/// 拼接转义问题。实测注意：powershell 在 DETACHED_PROCESS 下不执行命令（静默
/// 退出），必须用 CREATE_NO_WINDOW；cmd timeout 在 null stdio 下会挂起，也不可用。
fn remove_selfcopy_dir(dir: &Path) {
    if cfg!(windows) {
        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-Command",
            "Start-Sleep -Seconds 2; Remove-Item -LiteralPath $env:ENV_TOOLS_RM_DIR -Recurse -Force",
        ])
        .env("ENV_TOOLS_RM_DIR", dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        // cwd 不能落在待删目录内（本进程 cwd 即接力副本目录，子进程会继承）
        if let Some(parent) = dir.parent() {
            cmd.current_dir(parent);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let _ = cmd.spawn();
    } else {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// 带重试的目录删除：刚交换/解压出来的 exe 可能被 Defender、索引器等瞬时占用，
/// 直接放弃会留下 cur.old 残留；重试几次，最终失败仅记日志（升级本身已成功）。
fn remove_dir_all_retry(dir: &Path) {
    for attempt in 0..5 {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(err) => {
                if attempt == 4 {
                    eprintln!(
                        "[apply-update] cannot remove {}: {err} (left in place)",
                        dir.display()
                    );
                    return;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::fs;

    fn fixture(tag: &str) -> TempDir {
        TempDir::new(std::env::temp_dir().join(
            format!("envtools-update-{}-{tag}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()),
        ))
        .unwrap()
    }

    #[test]
    fn failed_swap_or_launch_restores_original_and_restarts_only_that_copy() {
        for (tag, staged_exists) in [("failed-move", false), ("failed-boot", true)] {
            let temp = fixture(tag);
            let cur = temp.path().join("App with spaces");
            let staged = temp.path().join("stage");
            let backup = temp.path().join("backup");
            fs::create_dir(&cur).unwrap();
            fs::write(cur.join("state"), "old").unwrap();
            if staged_exists {
                fs::create_dir(&staged).unwrap();
            }
            let restarts = Cell::new(0);
            let err = replace_install(
                &cur,
                &staged,
                &backup,
                || Err("crashed".into()),
                || {
                    assert_eq!(fs::read_to_string(cur.join("state")).unwrap(), "old");
                    restarts.set(restarts.get() + 1);
                    Ok(())
                },
            )
            .unwrap_err();
            assert!(err.contains("rolled back"));
            assert_eq!(restarts.get(), 1);
            assert!(!backup.exists());
        }
    }

    #[test]
    fn unrelated_backup_is_untouched_and_success_swaps_once() {
        let temp = fixture("success");
        let cur = temp.path().join("cur");
        let staged = temp.path().join("new");
        let backup = temp.path().join("backup");
        fs::create_dir(&cur).unwrap();
        fs::create_dir(&staged).unwrap();
        fs::write(staged.join("app"), "new").unwrap();
        fs::write(&backup, "owned").unwrap();
        assert!(replace_install(&cur, &staged, &backup, || panic!(), || panic!()).is_err());
        assert_eq!(fs::read_to_string(backup).unwrap(), "owned");
        replace_install(
            &cur,
            &staged,
            &temp.path().join("free"),
            || Ok(()),
            || panic!(),
        )
        .unwrap();
        assert_eq!(fs::read_to_string(cur.join("app")).unwrap(), "new");
    }

    #[test]
    fn validates_extracted_layout_and_version_before_swap() {
        let temp = fixture("layout");
        let dir = temp.path();
        assert!(validate_layout(dir, "Env-Tools").is_err());
        for f in [
            "Env-Tools",
            "resources/app/backend-rs/target/release/env-tools-api",
            "resources/app/electron/main.js",
            "resources/app/electron/preload.js",
            "resources/app/dist/index.html",
            "resources/app/dist/assets/app.js",
            "resources/scripts/setup.sh",
            "resources/scripts/setup.ps1",
        ] {
            let f = dir.join(f);
            fs::create_dir_all(f.parent().unwrap()).unwrap();
            fs::write(f, "test").unwrap();
        }
        fs::write(dir.join("resources/VERSION"), "1.0.1\n").unwrap();
        fs::write(
            dir.join("resources/app/package.json"),
            r#"{"version":"1.0.0"}"#,
        )
        .unwrap();
        assert!(validate_layout(dir, "Env-Tools").is_err());
        fs::write(
            dir.join("resources/app/package.json"),
            r#"{"version":"1.0.1"}"#,
        )
        .unwrap();
        validate_layout(dir, "Env-Tools").unwrap();
        fs::remove_file(dir.join("resources/app/electron/preload.js")).unwrap();
        assert!(validate_layout(dir, "Env-Tools").is_err());
    }
}

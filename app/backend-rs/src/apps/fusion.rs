//! Fusion registers a script that locates the latest Webdeploy streamer.
//! Resolve that executable directly without running the script or trusting its contents.
use std::path::{Path, PathBuf};

fn matches_registration(name: &str, publisher: &str, id: &str, command: &str, meta: &Path) -> bool {
    if !matches!(name, "Autodesk Fusion" | "Autodesk Fusion 360")
        || !publisher.eq_ignore_ascii_case("Autodesk, Inc.")
        || id.len() != 32
        || !id.bytes().all(|c| c.is_ascii_hexdigit())
    {
        return false;
    }
    let script = meta.join("uninstall.wsf");
    let args = format!(r#""{}" -a "{id}" -p uninstall -s production"#, script.display());
    [r#""wscript.exe""#, "wscript.exe"]
        .iter()
        .any(|host| command.eq_ignore_ascii_case(&format!("{host} {args}")))
}

fn latest_streamer(meta: &Path) -> Option<PathBuf> {
    let root = meta.join("streamer");
    crate::walk::ensure_no_links(&root).ok()?;
    let mut latest = None;
    for entry in std::fs::read_dir(&root).ok()? {
        let entry = entry.ok()?;
        let stamp = entry.file_name();
        let Some(stamp) = stamp.to_str() else { continue };
        if stamp.len() == 14 && stamp.bytes().all(|c| c.is_ascii_digit()) && entry.file_type().ok()?.is_dir() {
            latest = latest.max(Some(entry.path()));
        }
    }
    let exe = latest?.join("streamer.exe");
    crate::walk::ensure_no_links(&exe).ok()?;
    exe.is_file().then_some(exe)
}

#[cfg(windows)]
pub(super) fn resolve(name: &str, publisher: &str, id: &str, command: &str) -> Option<String> {
    let meta = dirs::data_local_dir()?.join(r"Autodesk\webdeploy\meta");
    if !matches_registration(name, publisher, id, command, &meta) {
        return None;
    }
    let exe = latest_streamer(&meta)?;
    if !signed_by_autodesk(&exe) {
        return None;
    }
    // The vendor wrapper passes only the product ID and fixed removal options.
    Some(format!(r#""{}" -a {id} -p uninstall -s production"#, exe.to_str()?))
}

#[cfg(windows)]
fn signed_by_autodesk(exe: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Security::Cryptography::{szOID_COMMON_NAME, CertGetNameStringW, CERT_NAME_ATTR_TYPE};
    use windows_sys::Win32::Security::WinTrust::*;

    let path: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
    // Inspect the signer of the verified file, never the registry publisher alone.
    // Keep verification local and close the trust state even on failure.
    unsafe {
        let mut file: WINTRUST_FILE_INFO = std::mem::zeroed();
        file.cbStruct = std::mem::size_of_val(&file) as u32;
        file.pcwszFilePath = path.as_ptr();
        let mut trust: WINTRUST_DATA = std::mem::zeroed();
        trust.cbStruct = std::mem::size_of_val(&trust) as u32;
        trust.dwUIChoice = WTD_UI_NONE;
        trust.dwUnionChoice = WTD_CHOICE_FILE;
        trust.Anonymous.pFile = &mut file;
        trust.dwStateAction = WTD_STATEACTION_VERIFY;
        trust.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
        let mut policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
        let result = WinVerifyTrust(std::ptr::null_mut(), &mut policy, std::ptr::from_mut(&mut trust).cast());
        let signer_matches = || {
            if trust.hWVTStateData.is_null() {
                return false;
            }
            let data = WTHelperProvDataFromStateData(trust.hWVTStateData);
            if data.is_null() {
                return false;
            }
            let signer = WTHelperGetProvSignerFromChain(data, 0, 0, 0);
            if signer.is_null() {
                return false;
            }
            let cert = WTHelperGetProvCertFromChain(signer, 0);
            if cert.is_null() || (*cert).pCert.is_null() {
                return false;
            }
            let mut name = [0u16; 128];
            let n = CertGetNameStringW(
                (*cert).pCert,
                CERT_NAME_ATTR_TYPE,
                0,
                szOID_COMMON_NAME.cast(),
                name.as_mut_ptr(),
                name.len() as u32,
            ) as usize;
            n > 1 && n <= name.len() && String::from_utf16_lossy(&name[..n - 1]).eq_ignore_ascii_case("Autodesk, Inc.")
        };
        let trusted = result == 0 && signer_matches();
        trust.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(std::ptr::null_mut(), &mut policy, std::ptr::from_mut(&mut trust).cast());
        trusted
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_expected_fusion_registration_is_resolved() {
        let meta = Path::new("Local AppData/Autodesk/webdeploy/meta");
        let id = "0123456789abcdef0123456789abcdef";
        let cmd = format!(
            r#""wscript.exe" "{}" -a "{id}" -p uninstall -s production"#,
            meta.join("uninstall.wsf").display()
        );
        let matches = |s: &str| matches_registration("Autodesk Fusion", "Autodesk, Inc.", id, s, meta);
        assert!(matches(&cmd));
        assert!(matches(&cmd.replace(r#""wscript.exe""#, "WScript.exe")));
        assert!(!matches(&cmd.replace("uninstall.wsf", "other.wsf")));
        assert!(!matches(&cmd.replace(id, "11111111111111111111111111111111")));
        assert!(!matches(&cmd.replace("production", "preview")));
        assert!(!matches(&format!("{cmd} /quiet")));
        assert!(!matches_registration("Other", "Autodesk, Inc.", id, &cmd, meta));
        assert!(!matches_registration("Autodesk Fusion", "Other", id, &cmd, meta));
        assert!(super::super::split_uninstaller(&cmd).is_none());
    }

    #[test]
    fn use_only_the_latest_timestamped_streamer() {
        let meta = std::env::temp_dir().join(format!("env-tools-fusion-test-{}", std::process::id()));
        let root = meta.join("streamer");
        for version in ["20250301123456", "20260227094542", "latest", "222222222222222"] {
            let dir = root.join(version);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("streamer.exe"), b"fixture").unwrap();
        }
        let exe = root.join("20260227094542").join("streamer.exe");
        assert_eq!(latest_streamer(&meta).as_ref(), Some(&exe));
        #[cfg(windows)]
        assert!(!signed_by_autodesk(&exe));
        std::fs::remove_file(&exe).unwrap();
        assert_eq!(latest_streamer(&meta), None);
        std::fs::remove_dir_all(meta).unwrap();
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires Autodesk Fusion installed via Webdeploy, read-only"]
    fn installed_fusion_resolves_without_launching() {
        let apps = super::super::registered_windows_apps().0;
        let fusion = apps
            .iter()
            .find(|app| app.name == "Autodesk Fusion")
            .expect("Fusion registration");
        assert!(!fusion.uninstall_via_settings);
        let cmd = fusion
            .uninstall_command
            .as_deref()
            .expect("verified native uninstaller");
        let (exe, args) =
            super::super::registered_uninstaller(cmd, apps.iter().filter_map(|app| app.uninstall_command.as_deref()))
                .unwrap();
        assert!(Path::new(exe).ends_with("streamer.exe"));
        assert!(args.starts_with("-a ") && args.ends_with(" -p uninstall -s production"));
    }
}

use std::path::Path;

#[cfg(windows)]
use std::path::PathBuf;

/// Comparable path spelling for the Recycle Bin, worktree and tool inventory.
pub(crate) fn comparison_key(path: &Path) -> String {
    #[cfg(windows)]
    let expanded = expand_short_prefix(path);
    #[cfg(windows)]
    let path = expanded.as_deref().unwrap_or(path);

    let text = path.to_string_lossy().replace('\\', "/");
    let text = text.trim_end_matches('/');
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        text.to_lowercase()
    } else {
        text.to_owned()
    }
}

#[cfg(windows)]
fn expand_short_prefix(path: &Path) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Component, Prefix};
    use std::ptr::null_mut;
    use windows_sys::Win32::Storage::FileSystem::GetLongPathNameW;

    let Some(Component::Prefix(prefix)) = path.components().next() else { return None };
    if !path.is_absolute() || !matches!(prefix.kind(), Prefix::Disk(_)) {
        return None;
    }

    // The final path may have been recycled. Expand the alias using the
    // nearest existing component and preserve the rest of the original path.
    for ancestor in path.ancestors() {
        if !ancestor.file_name().is_some_and(|name| name.to_string_lossy().contains('~')) {
            continue;
        }

        let mut short: Vec<u16> = ancestor.as_os_str().encode_wide().collect();
        if short.contains(&0) {
            return None;
        }
        short.push(0);

        let needed = unsafe { GetLongPathNameW(short.as_ptr(), null_mut(), 0) };
        if needed == 0 {
            continue;
        }
        let mut long = vec![0u16; needed as usize];
        let written = unsafe { GetLongPathNameW(short.as_ptr(), long.as_mut_ptr(), needed) };
        if written > 0 && written < needed {
            let expanded = PathBuf::from(OsString::from_wide(&long[..written as usize]));
            return Some(expanded.join(path.strip_prefix(ancestor).ok()?));
        }
    }
    None
}

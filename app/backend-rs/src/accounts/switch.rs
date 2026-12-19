//! Account registry and Codex login changes are serialized. Publish active last.
//! On an I/O error restore this scope, without undoing successful independent scopes.
use super::{codex_default_backup, effective_active, Provider};
use serde_json::Value;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static NEXT: AtomicU64 = AtomicU64::new(1);

fn snapshot(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match fs::read(path) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot read {}: {e}", path.display())),
    }
}

pub(super) fn registry(path: &Path) -> Result<Value, String> {
    let Some(bytes) = snapshot(path)? else {
        return Ok(serde_json::json!({}));
    };
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("Cannot read account registry: {e}"))?;
    if !value.is_object()
        || value
            .get("accounts")
            .is_some_and(|accounts| !accounts.is_array())
    {
        return Err("Invalid account registry".into());
    }
    Ok(value)
}

fn replace(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("Missing account directory")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&tmp).map_err(|e| e.to_string())?;
    let written = file.write_all(data).and_then(|_| file.sync_all());
    drop(file);
    if let Err(error) = written.and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(tmp);
        return Err(format!("Cannot replace {}: {error}", path.display()));
    }
    Ok(())
}

#[derive(Default)]
struct Changes(Vec<(PathBuf, Option<Vec<u8>>)>);

impl Changes {
    fn put(&mut self, path: &Path, data: &[u8]) -> Result<(), String> {
        let old = snapshot(path)?;
        if old.as_deref() == Some(data) {
            return Ok(());
        }
        replace(path, data)?;
        self.0.push((path.to_path_buf(), old));
        if snapshot(path)?.as_deref() != Some(data) {
            return Err(format!(
                "Account file changed during switch: {}",
                path.display()
            ));
        }
        Ok(())
    }

    fn rollback(self, error: String) -> String {
        let mut message = error;
        for (path, old) in self.0.into_iter().rev() {
            let result = match old {
                Some(bytes) => replace(&path, &bytes),
                None => fs::remove_file(&path).map_err(|e| e.to_string()),
            };
            if let Err(e) = result {
                message.push_str(&format!("; failed to restore {}: {e}", path.display()));
            }
        }
        message
    }
}

fn login(data: &[u8]) -> Result<Value, String> {
    let value: Value = serde_json::from_slice(data).map_err(|_| "Invalid Codex login file")?;
    if [
        value.pointer("/tokens/access_token"),
        value.get("OPENAI_API_KEY"),
    ]
    .into_iter()
    .flatten()
    .any(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
    {
        Ok(value)
    } else {
        Err("Codex login is missing or invalid. Sign in before switching accounts.".into())
    }
}

fn named(home: &Path, id: &str) -> PathBuf {
    home.join(".config/ai-usage-monitor/codex-accounts")
        .join(id)
        .join("auth.json")
}

// No default credential is inferred from the live file while a named profile is active.
fn prepare_codex(
    changes: &mut Changes,
    home: &Path,
    live: &Path,
    before: &Value,
    id: &str,
    mirror: Option<&[u8]>,
) -> Result<Vec<u8>, String> {
    let backup = codex_default_backup(home);
    let previous = effective_active(Provider::Codex, before);
    let was_default = previous.as_deref() == Some("default");
    let target = if id != "default" {
        named(home, id)
    } else if was_default {
        live.to_owned()
    } else {
        backup.clone()
    };
    let data = match mirror {
        Some(bytes) => bytes.to_vec(),
        None => snapshot(&target)?
            .ok_or_else(|| format!("Sign in to Codex account '{id}' before switching"))?,
    };
    login(&data)?;
    if let Some(old) = snapshot(live)? {
        if old != data {
            changes.put(&live.with_file_name("previous-auth.json"), &old)?;
        }
        if was_default && id != "default" {
            // Preserve the latest default sign-in, including a re-login after the first switch.
            // A stale or damaged login is still worth preserving, but must not block a valid target.
            changes.put(&backup, &old)?;
        }
    }
    if mirror.is_some() && id != "default" {
        changes.put(&target, &data)?;
    }
    changes.put(live, &data)?;
    Ok(data)
}

pub(super) fn commit(
    provider: Provider,
    home: &Path,
    live: &Path,
    path: &Path,
    before: &Value,
    next: &Value,
    activate: bool,
    mirror: Option<&[u8]>,
) -> Result<Option<Vec<u8>>, String> {
    let mut changes = Changes::default();
    let result = (|| {
        let credential = if provider == Provider::Codex && activate {
            let id = effective_active(provider, next)
                .ok_or("Switch to a valid account before removing the active Codex account")?;
            Some(prepare_codex(
                &mut changes,
                home,
                live,
                before,
                &id,
                mirror,
            )?)
        } else {
            None
        };
        let config = serde_json::to_vec_pretty(next).map_err(|e| e.to_string())?;
        changes.put(path, &config)?;
        Ok(credential)
    })();
    result.map_err(|error| changes.rollback(error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const WORK: &[u8] = br#"{"tokens":{"access_token":"test-work","account_id":"w"}}"#;
    const DEFAULT: &[u8] = br#"{"tokens":{"access_token":"test-default","account_id":"d"}}"#;

    struct Fixture(PathBuf);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    impl Fixture {
        fn new() -> Self {
            let home = std::env::temp_dir().join(format!(
                "env-tools-switch-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&home).unwrap();
            Self(home)
        }
        fn live(&self) -> PathBuf {
            self.0.join(".codex/auth.json")
        }
        fn path(&self) -> PathBuf {
            self.0.join("registry.json")
        }
        fn run(&self, id: &str) -> Result<Option<Vec<u8>>, String> {
            let before = registry(&self.path())?;
            let next = json!({"active":id, "accounts":[{"id":"work"}]});
            commit(
                Provider::Codex,
                &self.0,
                &self.live(),
                &self.path(),
                &before,
                &next,
                true,
                None,
            )
        }
    }

    #[test]
    fn invalid_or_missing_profile_does_not_change_login_or_registry() {
        let f = Fixture::new();
        replace(&f.live(), DEFAULT).unwrap();
        assert!(f.run("work").is_err());
        replace(&named(&f.0, "work"), b"{}").unwrap();
        assert!(f.run("work").is_err());
        assert_eq!(fs::read(f.live()).unwrap(), DEFAULT);
        assert!(!f.path().exists());
    }

    #[test]
    fn missing_default_never_treats_a_named_login_as_default() {
        let f = Fixture::new();
        replace(&named(&f.0, "work"), WORK).unwrap();
        f.run("work").unwrap();
        assert!(f.run("default").is_err());
        assert_eq!(registry(&f.path()).unwrap()["active"], "work");
        assert_eq!(fs::read(f.live()).unwrap(), WORK);
        replace(&codex_default_backup(&f.0), DEFAULT).unwrap();
        f.run("default").unwrap();
        assert_eq!(fs::read(f.live()).unwrap(), DEFAULT);
    }

    #[test]
    fn registry_failure_rolls_back_live_and_backups() {
        let f = Fixture::new();
        replace(&f.live(), DEFAULT).unwrap();
        replace(&named(&f.0, "work"), WORK).unwrap();
        fs::create_dir(f.path()).unwrap();
        let next = json!({"active":"work", "accounts":[{"id":"work"}]});
        assert!(commit(
            Provider::Codex,
            &f.0,
            &f.live(),
            &f.path(),
            &json!({}),
            &next,
            true,
            None
        )
        .is_err());
        assert_eq!(fs::read(f.live()).unwrap(), DEFAULT);
        assert!(!codex_default_backup(&f.0).exists());
    }

    #[test]
    fn selected_mirror_and_active_removal_restore_default() {
        let f = Fixture::new();
        replace(&f.live(), DEFAULT).unwrap();
        let next = json!({"active":"work","accounts":[{"id":"work"}]});
        commit(
            Provider::Codex,
            &f.0,
            &f.live(),
            &f.path(),
            &json!({}),
            &next,
            true,
            Some(WORK),
        )
        .unwrap();
        assert_eq!(fs::read(f.live()).unwrap(), WORK);
        assert_eq!(fs::read(named(&f.0, "work")).unwrap(), WORK);
        let removed = super::super::apply_action(
            Provider::Codex,
            &next,
            &json!({"action":"remove","id":"work"}),
        )
        .unwrap();
        commit(
            Provider::Codex,
            &f.0,
            &f.live(),
            &f.path(),
            &next,
            &removed,
            true,
            None,
        )
        .unwrap();
        assert_eq!(fs::read(f.live()).unwrap(), DEFAULT);
        assert_eq!(registry(&f.path()).unwrap()["active"], "default");
    }
}

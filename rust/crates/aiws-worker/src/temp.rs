//! A private temporary folder for the files of one transfer (a bundle on its way), removed with everything in it when
//! the transfer ends, whether it succeeded or not.

use crate::Error;
use std::hash::{BuildHasher as _, Hasher as _};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub struct TempFolder(PathBuf);

impl TempFolder {
    /// A new folder `<prefix><random>` in the system's temporary folder, readable only by this user (as `mkdtemp`).
    pub fn new(prefix: &str) -> Result<Self, Error> {
        let base = std::env::temp_dir();
        let mut last = None;
        for attempt in 0u32..16 {
            let path = base.join(format!("{prefix}{}", random_name(attempt)));
            match create_private(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => last = Some(error),
                Err(error) => {
                    return Err(Error(format!("Cannot create a temporary folder in {}: {error}", base.display())));
                }
            }
        }
        Err(Error(format!(
            "Cannot create a temporary folder in {}: {}",
            base.display(),
            last.map_or_else(String::new, |e| e.to_string())
        )))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Six letters and digits that differ between processes and calls (the standard library's hasher keys are random).
fn random_name(attempt: u32) -> String {
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u32(std::process::id());
    hasher.write_u32(attempt);
    hasher.write_u128(SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_nanos()));
    let mut value = hasher.finish();
    let mut name = String::with_capacity(6);
    for _ in 0..6 {
        let digit = u32::try_from(value % 36).unwrap_or(0);
        name.push(char::from_digit(digit, 36).unwrap_or('0'));
        value /= 36;
    }
    name
}

#[cfg(unix)]
fn create_private(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt as _;
    std::fs::DirBuilder::new().mode(0o700).create(path)
}

#[cfg(not(unix))]
fn create_private(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_folder_and_its_files_go_away_with_it() {
        let (first, second) = (TempFolder::new("aiws-test-").unwrap(), TempFolder::new("aiws-test-").unwrap());
        assert_ne!(first.path(), second.path());
        std::fs::create_dir(first.path().join("nested")).unwrap();
        std::fs::write(first.path().join("nested").join("file"), "x").unwrap();
        let path = first.path().to_owned();
        drop(first);
        assert!(!path.exists() && second.path().is_dir());
    }
}

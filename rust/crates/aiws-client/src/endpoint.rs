//! Which service `aiws control` talks to and with which credential.

use crate::Error;
use aiws_contract::{client, control_endpoint};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// Reads an environment variable; tests pass their own.
pub type Vars<'a> = &'a dyn Fn(&str) -> Option<String>;

/// The process environment (a variable that is not valid Unicode counts as unset).
pub fn process_vars(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

/// A variable that is set and not empty (JavaScript's `env.NAME || …`).
fn non_empty(vars: Vars, name: &str) -> Option<String> {
    vars(name).filter(|value| !value.is_empty())
}

/// The service the command talks to: the given URL, `AIWS_CONTROL_URL`, the running local service, then the default.
pub fn control_url(explicit: Option<&str>, vars: Vars) -> String {
    explicit
        .filter(|url| !url.is_empty())
        .map(str::to_owned)
        .or_else(|| non_empty(vars, control_endpoint::URL_ENV))
        .or_else(|| local_service_url(&service_data_dir(vars)?))
        .unwrap_or_else(default_control_url)
}

/// The address of a control service on this computer's default port.
pub fn default_control_url() -> String {
    format!("http://127.0.0.1:{}", control_endpoint::DEFAULT_CONTROL_PORT)
}

/// The data directory of the local service: `AIWS_CONTROL_DATA`, else `AIWS_CONTROL_DATA_DIR`, else the default
/// folder under the home folder. None when there is no home folder to find it in.
pub fn service_data_dir(vars: Vars) -> Option<PathBuf> {
    if let Some(data) = non_empty(vars, control_endpoint::DATA_ENV) {
        return Some(PathBuf::from(data));
    }
    // `??` in TypeScript: an empty AIWS_CONTROL_DATA_DIR is the current folder.
    if let Some(data) = vars(control_endpoint::DATA_DIR_ENV) {
        return std::path::absolute(data).ok();
    }
    let home = std::env::home_dir()?;
    Some(control_endpoint::DEFAULT_DATA_DIR.split('/').fold(home, |path, part| path.join(part)))
}

/// The address in the service lock of `directory`, while the service holding it is alive and keeps the lock fresh.
fn local_service_url(directory: &Path) -> Option<String> {
    let path = directory.join(control_endpoint::SERVICE_LOCK_FILE);
    let lock: Value = serde_json::from_str(&std::fs::read_to_string(&path).ok()?).ok()?;
    let pid = lock.get("pid")?.as_f64()?;
    let age = SystemTime::now().duration_since(std::fs::metadata(&path).ok()?.modified().ok()?).unwrap_or_default();
    if !process_alive(pid) || age > Duration::from_millis(control_endpoint::SERVICE_LOCK_STALE_MS) {
        return None;
    }
    lock.get("url")?.as_str().map(str::to_owned)
}

/// Whether a process with this ID runs, as Node.js's `process.kill(pid, 0)` tells the TypeScript CLI (a process of
/// another user counts). Linux answers through `/proc`. The standard library has no such call elsewhere and this
/// workspace has no unsafe code, so macOS and other Unix systems ask `ps -p`, Windows `tasklist`; this runs only when a
/// command finds the address in a fresh lock. When neither answers, the lock is trusted while it is fresh: its owner
/// touches it regularly and a lock left by a crash goes stale within `serviceLockStaleMs`.
fn process_alive(pid: f64) -> bool {
    if pid.fract() != 0.0 || pid < 0.0 {
        return false;
    }
    let proc = Path::new("/proc");
    if proc.join("self").exists() {
        return proc.join(format!("{pid}")).exists();
    }
    process_listed(&format!("{pid}")).unwrap_or(true)
}

/// `tasklist` prints a CSV line with the quoted ID when the process exists, else a (translated) note.
#[cfg(windows)]
fn process_listed(pid: &str) -> Option<bool> {
    use std::os::windows::process::CommandExt as _;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).contains(&format!("\",\"{pid}\",")))
}

/// `ps -p` exits with 0 exactly when the process exists, whoever owns it.
#[cfg(not(windows))]
fn process_listed(pid: &str) -> Option<bool> {
    let status = std::process::Command::new("ps")
        .args(["-p", pid, "-o", "pid="])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok()?;
    Some(status.success())
}

/// The credential the command sends: `AIWS_CONTROL_TOKEN`, else the content of the file `AIWS_CONTROL_TOKEN_FILE`
/// names, read again on every call.
pub fn control_token(vars: Vars) -> Result<Option<String>, Error> {
    if let Some(token) = non_empty(vars, control_endpoint::TOKEN_ENV) {
        return Ok(Some(token));
    }
    let Some(file) = non_empty(vars, control_endpoint::TOKEN_FILE_ENV) else { return Ok(None) };
    match std::fs::read_to_string(&file) {
        Ok(text) => {
            let token = text.trim_matches(|char: char| char.is_whitespace() || char == '\u{feff}');
            Ok((!token.is_empty()).then(|| token.to_owned()))
        }
        Err(error) => Err(Error(format!(
            "Cannot read the control token from {file} ({}): {}",
            control_endpoint::TOKEN_FILE_ENV,
            io_message(&error, &file)
        ))),
    }
}

/// An I/O error as Node.js words it (`ENOENT: no such file or directory, open '<file>'`) when it has a code.
fn io_message(error: &std::io::Error, file: &str) -> String {
    let text = match crate::error_code(error) {
        Some("ENOENT") => "ENOENT: no such file or directory",
        Some("EACCES") => "EACCES: permission denied",
        Some("EISDIR") => "EISDIR: illegal operation on a directory",
        _ => return error.to_string(),
    };
    format!("{text}, open '{file}'")
}

/// After a token read from `AIWS_CONTROL_TOKEN_FILE` was refused: waits up to `tokenRefreshWaitMs` for the file to
/// hold another token (the service issued a new one after a restart; the kubelet refreshes a mounted Secret only
/// within about a minute) and returns it, at once when the file already holds another one. None at once when the token
/// does not come from that file (`AIWS_CONTROL_TOKEN` is set, or no file is named).
pub fn replaced_token(previous: &str, vars: Vars) -> Option<String> {
    replaced_token_within(
        previous,
        vars,
        Duration::from_millis(client::TOKEN_REFRESH_WAIT_MS),
        Duration::from_millis(client::TOKEN_REFRESH_POLL_MS),
    )
}

pub(crate) fn replaced_token_within(previous: &str, vars: Vars, wait: Duration, poll: Duration) -> Option<String> {
    let read = || control_token(vars).ok().flatten().filter(|current| current != previous);
    if non_empty(vars, control_endpoint::TOKEN_ENV).is_some()
        || non_empty(vars, control_endpoint::TOKEN_FILE_ENV).is_none()
    {
        return None;
    }
    // The file may already hold the next token: it changed while the refused request was on its way.
    let deadline = Instant::now() + wait;
    loop {
        if let Some(current) = read() {
            return Some(current);
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(poll);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn vars(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
        let map: HashMap<String, String> = pairs.iter().map(|(key, value)| ((*key).into(), (*value).into())).collect();
        move |name| map.get(name).cloned()
    }

    fn temporary(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("aiws-client-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn the_url_is_the_flag_then_the_variable_then_the_local_service_then_the_default() {
        let folder = temporary("url");
        let data = folder.to_str().unwrap();
        let env = vars(&[("AIWS_CONTROL_URL", "http://env:1"), ("AIWS_CONTROL_DATA", data)]);
        assert_eq!(control_url(Some("http://flag:1"), &env), "http://flag:1");
        assert_eq!(control_url(Some(""), &env), "http://env:1");
        let env = vars(&[("AIWS_CONTROL_URL", ""), ("AIWS_CONTROL_DATA", data)]);
        assert_eq!(control_url(None, &env), "http://127.0.0.1:4317");
        let lock = serde_json::json!({ "pid": std::process::id(), "url": "http://127.0.0.1:9" });
        std::fs::write(folder.join("service.lock"), lock.to_string()).unwrap();
        assert_eq!(control_url(None, &env), "http://127.0.0.1:9");
        std::fs::write(folder.join("service.lock"), r#"{"pid":"1","url":"http://127.0.0.1:9"}"#).unwrap();
        assert_eq!(control_url(None, &env), "http://127.0.0.1:4317");
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn a_lock_of_a_process_that_ended_names_no_service() {
        assert!(process_alive(f64::from(std::process::id())));
        let (shell, args) = if cfg!(windows) { ("cmd", ["/C", "exit"]) } else { ("sh", ["-c", "exit"]) };
        let mut child = std::process::Command::new(shell).args(args).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!process_alive(f64::from(pid)));
        assert!(!process_alive(1.5) && !process_alive(-1.0));
    }

    #[test]
    fn the_data_directory_follows_the_service() {
        assert_eq!(
            service_data_dir(&vars(&[("AIWS_CONTROL_DATA", "/a"), ("AIWS_CONTROL_DATA_DIR", "/b")])),
            Some("/a".into())
        );
        assert_eq!(
            service_data_dir(&vars(&[("AIWS_CONTROL_DATA", ""), ("AIWS_CONTROL_DATA_DIR", "/b")])),
            std::path::absolute("/b").ok()
        );
        let home = std::env::home_dir().unwrap();
        assert_eq!(service_data_dir(&vars(&[])), Some(home.join(".aiws").join("control")));
    }

    #[test]
    fn the_token_comes_from_the_variable_or_the_file() {
        let folder = temporary("token");
        let file = folder.join("token");
        std::fs::write(&file, "\u{feff} aiws_run_first\n").unwrap();
        let path = file.to_str().unwrap();
        assert_eq!(control_token(&vars(&[("AIWS_CONTROL_TOKEN_FILE", path)])), Ok(Some("aiws_run_first".into())));
        let both = vars(&[("AIWS_CONTROL_TOKEN", "control"), ("AIWS_CONTROL_TOKEN_FILE", path)]);
        assert_eq!(control_token(&both), Ok(Some("control".into())));
        assert_eq!(control_token(&vars(&[])), Ok(None));
        let missing = folder.join("missing");
        let missing = missing.to_str().unwrap();
        let error = control_token(&vars(&[("AIWS_CONTROL_TOKEN_FILE", missing)])).unwrap_err();
        assert_eq!(
            error.0,
            format!(
                "Cannot read the control token from {missing} (AIWS_CONTROL_TOKEN_FILE): ENOENT: no such file or directory, open '{missing}'"
            )
        );
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn a_refused_token_from_the_file_waits_for_the_next_one() {
        let folder = temporary("refresh");
        let file = folder.join("token");
        std::fs::write(&file, "aiws_run_old").unwrap();
        let env = vars(&[("AIWS_CONTROL_TOKEN_FILE", file.to_str().unwrap())]);
        let (wait, poll) = (Duration::from_secs(5), Duration::from_millis(10));
        let writer = {
            let file = file.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                std::fs::write(file, "aiws_run_new").unwrap();
            })
        };
        assert_eq!(replaced_token_within("aiws_run_old", &env, wait, poll), Some("aiws_run_new".into()));
        writer.join().unwrap();
        assert_eq!(replaced_token_within("aiws_run_new", &env, Duration::from_millis(50), poll), None);
        // The file changed while the refused request was on its way: its token is the next one.
        assert_eq!(replaced_token_within("aiws_run_other", &env, wait, poll), Some("aiws_run_new".into()));
        let both = vars(&[("AIWS_CONTROL_TOKEN", "aiws_run_new"), ("AIWS_CONTROL_TOKEN_FILE", file.to_str().unwrap())]);
        assert_eq!(replaced_token_within("aiws_run_new", &both, wait, poll), None);
        let _ = std::fs::remove_dir_all(folder);
    }
}

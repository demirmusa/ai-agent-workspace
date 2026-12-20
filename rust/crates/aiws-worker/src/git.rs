//! The Git commands of a transfer, run with the `git` program as the TypeScript CLI ran them (`gitAsync`/`gitQuery`
//! of `control-server/git.ts`): Git bundles, `clone` from a bundle and the worker's commit need no Git library, and
//! Git is on every machine and in the worker image.
//!
//! The service guards its own Git against configuration an agent plants in a repository (`git-safety.ts`), because it
//! runs with more rights than the agent. A worker's Git runs as the agent, in the agent's workspace, so nothing is
//! gained there; it keeps the settings that always hold (no hooks, no fsmonitor, no `ext::` transport, no submodule
//! recursion, no prompts).

use crate::Error;
use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// How long a Git command may take unless the caller says otherwise (`gitResult`).
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a query may take (`gitQuery`).
const QUERY_TIMEOUT: Duration = Duration::from_secs(5);

/// What a Git command printed and how it ended.
pub struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Git with the settings every command of a transfer gets.
pub struct Git {
    settings: Vec<String>,
}

impl Git {
    /// `hooks` is an empty folder: `core.hooksPath` names it, so Git finds no hook to run. Commands that run no hook
    /// (queries) need none.
    pub fn new(hooks: Option<&Path>) -> Self {
        let mut settings = Vec::new();
        let hooks = hooks.map(|hooks| format!("core.hooksPath={}", hooks.display()));
        for setting in ["core.fsmonitor=false", "protocol.ext.allow=never", "submodule.recurse=false"]
            .into_iter()
            .chain(hooks.as_deref())
        {
            settings.extend(["-c".to_owned(), setting.to_owned()]);
        }
        Self { settings }
    }

    /// Runs Git in `cwd` and returns its output whatever its exit code; a command that runs longer than `timeout` is
    /// stopped and fails.
    pub fn run(&self, cwd: &Path, args: &[&str], timeout: Duration) -> Result<Output, Error> {
        let mut command = Command::new("git");
        command
            .args(&self.settings)
            .args(args)
            .current_dir(cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_window(&mut command);
        let mut child = command.spawn().map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => Error::from("Git: spawn git ENOENT"),
            _ => Error(format!("Git: {error}")),
        })?;
        let stdout = read_in_background(child.stdout.take());
        let stderr = read_in_background(child.stderr.take());
        if !finished_within(&mut child, timeout) {
            // The readers are left behind: a process Git started may still hold the pipes.
            return Err(Error(format!(
                "Git: git {} did not finish within {} s.",
                subcommand(args),
                timeout.as_secs_f64()
            )));
        }
        let code = child.wait().map_err(|error| Error(format!("Git: {error}")))?.code();
        let text = |reader: std::thread::JoinHandle<Vec<u8>>| {
            String::from_utf8_lossy(&reader.join().unwrap_or_default()).into_owned()
        };
        Ok(Output { code, stdout: text(stdout), stderr: text(stderr) })
    }

    /// Git's trimmed output; a non-zero exit fails with Git's own words (`gitAsync`).
    pub fn git(&self, cwd: &Path, args: &[&str], timeout: Duration) -> Result<String, Error> {
        let output = self.run(cwd, args, timeout)?;
        if output.code == Some(0) {
            return Ok(output.stdout.trim().to_owned());
        }
        let said = [output.stdout.trim(), output.stderr.trim()].into_iter().filter(|text| !text.is_empty());
        let said = redact_url_credentials(&said.collect::<Vec<_>>().join("\n"));
        Err(Error(if said.is_empty() {
            format!("Git: git {} failed", subcommand(args))
        } else {
            format!("Git: {said}")
        }))
    }

    /// Git's trimmed output, or nothing when it fails for any reason (`gitQuery`).
    pub fn query(&self, cwd: &Path, args: &[&str]) -> String {
        match self.run(cwd, args, QUERY_TIMEOUT) {
            Ok(output) if output.code == Some(0) => output.stdout.trim().to_owned(),
            _ => String::new(),
        }
    }
}

/// The first argument that is not an option (`-c key=value` included).
fn subcommand<'a>(args: &[&'a str]) -> &'a str {
    let mut index = 0;
    while let Some(arg) = args.get(index).filter(|arg| arg.starts_with('-')) {
        index += if *arg == "-c" || *arg == "-C" { 2 } else { 1 };
    }
    args.get(index).copied().unwrap_or("")
}

fn read_in_background(pipe: Option<impl Read + Send + 'static>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut bytes);
        }
        bytes
    })
}

/// Waits for the child until `timeout`; a child still running then is killed.
fn finished_within(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut pause = Duration::from_millis(1);
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return true,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
            Ok(None) => {
                std::thread::sleep(pause.min(deadline.saturating_duration_since(Instant::now())));
                pause = (pause * 2).min(Duration::from_millis(50));
            }
        }
    }
}

#[cfg(windows)]
fn hide_window(command: &mut Command) {
    use std::os::windows::process::CommandExt as _;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_window(_: &mut Command) {}

/// Text without credentials embedded in URLs (`scheme://user:secret@host` → `scheme://***@host`), as
/// `redactUrlCredentials` of `shared/core/url-credentials.ts` does.
pub fn redact_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (before, after) = rest.split_at(at);
        let scheme_start = before
            .char_indices()
            .rev()
            .take_while(|(_, char)| char.is_ascii_alphanumeric() || "+.-".contains(*char))
            .last()
            .map(|(index, _)| index);
        // The scheme starts with a letter at a word boundary.
        let scheme = scheme_start
            .map(|start| before[start..].trim_start_matches(|char: char| !char.is_ascii_alphabetic()))
            .filter(|scheme| !scheme.is_empty());
        let user_end = after[3..].find(|char: char| char.is_whitespace() || "/@'\"".contains(char));
        match (scheme, user_end) {
            (Some(_), Some(end)) if end > 0 && after[3 + end..].starts_with('@') => {
                out.push_str(before);
                out.push_str("://***@");
                rest = &after[3 + end + 1..];
            }
            _ => {
                out.push_str(before);
                out.push_str("://");
                rest = &after[3..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp::TempFolder;

    #[test]
    fn runs_git_and_words_its_failures() {
        let temp = TempFolder::new("aiws-git-test-").unwrap();
        let git = Git::new(Some(&temp.path().join("hooks")));
        let version = git.git(temp.path(), &["--version"], DEFAULT_TIMEOUT).unwrap();
        assert!(version.starts_with("git version "), "{version}");
        let error = git.git(temp.path(), &["rev-parse", "HEAD"], DEFAULT_TIMEOUT).unwrap_err();
        assert!(error.0.starts_with("Git: fatal: not a git repository"), "{error}");
        assert_eq!(git.query(temp.path(), &["rev-parse", "HEAD"]), "");
        assert_eq!(git.query(&temp.path().join("missing"), &["--version"]), "");
    }

    #[test]
    fn names_the_subcommand_after_the_settings() {
        assert_eq!(subcommand(&["-c", "user.name=x", "commit", "-m", "y"]), "commit");
        assert_eq!(subcommand(&["clone", "--quiet"]), "clone");
    }

    #[test]
    fn removes_credentials_from_urls() {
        assert_eq!(
            redact_url_credentials("fatal: https://user:secret@example.test/a.git and git+ssh://t@h x://@y"),
            "fatal: https://***@example.test/a.git and git+ssh://***@h x://@y"
        );
        assert_eq!(redact_url_credentials("no url: a://b/c@d"), "no url: a://b/c@d");
    }
}

//! `aiws control transfer download|upload`: the worker side of the run workspace transfer
//! (`src/control-server/service/run-transfer.ts`). The init step of a worker that shares no disk with the service
//! downloads the run's input and source, its finish step uploads the task branch; `aiws control complete` uploads first
//! in such a workspace. The worker needs only the control URL and its run token; the code host's credentials never
//! reach it.
//!
//! Everything travels through files and is streamed: the input archive and the source bundle are written to a private
//! temporary folder while they arrive, the result bundle is sent from one. The folder goes away whatever happens, and a
//! failed input download removes what it wrote.

use crate::archive::{self, RUN_INPUT_LIMITS};
use crate::git::{DEFAULT_TIMEOUT, Git};
use crate::temp::TempFolder;
use crate::{Context, Error, js_number, js_string};
use aiws_client::{Body, Client, Method, Reply, control_token, segment};
use aiws_contract::transfer;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const MISSING_RUN: &str = "Use --run or AIWS_RUN_ID.";
/// Git configuration of a downloaded workspace: the run, its task branch and the commit the source held.
const CONFIG_RUN: &str = "aiws.run";
const CONFIG_BRANCH: &str = "aiws.branch";
const CONFIG_BASE: &str = "aiws.base";
/// The largest input archive accepted: the files the limits allow, deflate's worst case for them, and a local and
/// a central header per file with a long name. It only stops a stream that would fill the disk; the archive's own
/// entries are checked against the limits before anything is written.
const MAX_INPUT_ARCHIVE: u64 = RUN_INPUT_LIMITS.total_bytes
    + RUN_INPUT_LIMITS.total_bytes / 64
    + RUN_INPUT_LIMITS.files * (30 + 46 + 2 * 4096)
    + 65_557;

/// Move a run's workspace to a remote worker and its result back; the worker's run token is enough.
#[derive(clap::Subcommand, Debug)]
pub enum Transfer {
    Download(Download),
    Upload(Upload),
    /// Internal: pack checked files from stdin as a ZIP on stdout.
    #[command(hide = true, name = transfer::PACK_COMMAND)]
    Pack,
}

impl Transfer {
    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        let result = match self {
            Self::Download(download) => download.run(context)?,
            Self::Upload(upload) => upload.run(context)?,
            Self::Pack => {
                return archive::write::pack(std::io::stdin().lock(), &mut *context.out)
                    .map_err(|error| Error(format!("Cannot pack ZIP archive: {error}")));
            }
        };
        context.print(&result)
    }
}

/// Download the run's source into an empty workspace folder (a clone of its task branch), and its input and skills.
#[derive(clap::Args, Debug)]
pub struct Download {
    /// run ID (default: AIWS_RUN_ID)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub run: Option<String>,
    /// empty folder for the source
    #[arg(long, value_name = "dir", allow_hyphen_values = true)]
    pub workspace: String,
    /// empty folder for the run input: prompt.md, agents.json, images
    #[arg(long, value_name = "dir", allow_hyphen_values = true)]
    pub input: Option<String>,
    /// empty folder for the run's skills
    #[arg(long, value_name = "dir", allow_hyphen_values = true)]
    pub skills: Option<String>,
    /// longest each download may take
    #[arg(long, value_name = "seconds", default_value_t = transfer::DEFAULT_TIMEOUT_SECONDS.to_string(), allow_hyphen_values = true)]
    pub timeout: String,
}

/// Commit what is left and upload the task branch's new commits as the run's result.
#[derive(clap::Args, Debug)]
pub struct Upload {
    /// run ID (default: AIWS_RUN_ID)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub run: Option<String>,
    /// the folder "transfer download" filled
    #[arg(long, value_name = "dir", allow_hyphen_values = true)]
    pub workspace: String,
    /// longest the upload may take
    #[arg(long, value_name = "seconds", default_value_t = transfer::DEFAULT_TIMEOUT_SECONDS.to_string(), allow_hyphen_values = true)]
    pub timeout: String,
}

/// Where a worker reaches its run: the service with the transfer's time limit per request, and the run.
struct Target<'a> {
    client: Client<'a>,
    run: String,
    timeout: Duration,
}

impl Target<'_> {
    fn path(&self, action: &str) -> String {
        format!("/api/runs/{}/workspace/{action}", segment(&self.run))
    }
}

impl<'a> Context<'a> {
    /// The run and the time limit of a transfer; the token is read up front, so an unreadable token file fails before
    /// any folder is touched.
    fn target(&self, run: Option<&str>, timeout: &str) -> Result<Target<'a>, Error> {
        let run = self.run_id(run, MISSING_RUN)?;
        let seconds = js_number(timeout);
        if !seconds.is_finite() || seconds.fract() != 0.0 || seconds < 1.0 {
            return Err("--timeout must be a whole number of seconds.".into());
        }
        control_token(self.vars)?;
        // Past about 136 years a limit is no limit.
        let timeout = Duration::from_secs(seconds.min(f64::from(u32::MAX)) as u64);
        Ok(Target { client: self.client.with_time_limit(timeout), run, timeout })
    }
}

impl Download {
    fn run(self, context: &Context) -> Result<Value, Error> {
        let target = context.target(self.run.as_deref(), &self.timeout)?;
        let workspace = empty_folder(&self.workspace, "workspace")?;
        let folder =
            |path: Option<String>, name| path.filter(|path| !path.is_empty()).map(|path| empty_folder(&path, name));
        let roots = [
            ("input", folder(self.input, "input").transpose()?),
            ("skills", folder(self.skills, "skills").transpose()?),
        ];
        let temp = TempFolder::new("aiws-transfer-")?;
        let git = Git::new(Some(&hooks(&temp)?));
        let input_files =
            if roots.iter().any(|(_, root)| root.is_some()) { download_input(&target, &temp, &roots)? } else { 0 };

        let reply = target.client.open(Method::Get, &target.path("source"), Body::Empty)?;
        let header =
            |name: &str| reply.headers().get(name).and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
        let (branch, commit) = (header(transfer::source_headers::BRANCH), header(transfer::source_headers::COMMIT));
        if !is_branch_name(&git, temp.path(), &branch) || !is_commit(&commit) {
            return Err("The control server sent no valid source bundle.".into());
        }
        let bundle = temp.path().join("source.bundle");
        save(&target.client, reply, &bundle, None)?;
        let (bundle, folder) = (text(&bundle)?, text(&workspace)?);
        git.git(temp.path(), &["clone", "--quiet", "--branch", &branch, "--", bundle, folder], target.timeout)?;
        // The bundle file goes away: the workspace keeps no remote, so nothing points back at it.
        git.git(&workspace, &["remote", "remove", "origin"], DEFAULT_TIMEOUT)?;
        let head = git.git(&workspace, &["rev-parse", "HEAD"], DEFAULT_TIMEOUT)?;
        if head != commit {
            return Err(Error(format!("The source bundle holds {head}, not {commit}.")));
        }
        for (key, value) in [(CONFIG_RUN, target.run.as_str()), (CONFIG_BRANCH, &branch), (CONFIG_BASE, &commit)] {
            git.git(&workspace, &["config", "--local", key, value], DEFAULT_TIMEOUT)?;
        }
        Ok(json!({ "runId": target.run, "branch": branch, "commit": commit, "inputFiles": input_files }))
    }
}

impl Upload {
    fn run(self, context: &Context) -> Result<Value, Error> {
        let target = context.target(self.run.as_deref(), &self.timeout)?;
        upload_result(&target, &resolve(Path::new(&self.workspace)))
    }
}

/// `aiws control complete` in a workspace `transfer download` filled for this run uploads the result first, so it
/// reaches the service before the run ends, and a refused result (a protected path, a rewritten branch) stops the
/// completion where the agent sees why. Elsewhere (native and Docker workspaces) it does nothing.
pub fn upload_before_completion(context: &Context, run: &str, folder: Option<&str>) -> Result<(), Error> {
    let folder = match folder {
        Some(folder) => resolve(Path::new(folder)),
        None => std::env::current_dir().map_err(|error| Error(error.to_string()))?,
    };
    let git = Git::new(None);
    let top = git.query(&folder, &["rev-parse", "--show-toplevel"]);
    if top.is_empty() || git.query(Path::new(&top), &["config", "--local", "--get", CONFIG_RUN]) != run {
        return Ok(());
    }
    let timeout = Duration::from_secs(transfer::DEFAULT_TIMEOUT_SECONDS);
    let target = Target { client: context.client.with_time_limit(timeout), run: run.to_owned(), timeout };
    let result = upload_result(&target, &resolve(Path::new(&top)))?;
    let one = result.get("commits").and_then(Value::as_f64) == Some(1.0);
    eprintln!(
        "Uploaded the result to {}: {} new commit{}.",
        js_string(result.get("branch")),
        js_string(result.get("commits")),
        if one { "" } else { "s" }
    );
    Ok(())
}

/// Uploads the task branch of a workspace `transfer download` filled: uncommitted changes on the branch are committed
/// first, then the commits since the downloaded one go to the service as a Git bundle. Without new commits nothing is
/// sent. The service applies the result to the task branch and delivers it.
fn upload_result(target: &Target, workspace: &Path) -> Result<Value, Error> {
    let temp = TempFolder::new("aiws-transfer-")?;
    let git = Git::new(Some(&hooks(&temp)?));
    let setting = |key: &str| git.query(workspace, &["config", "--local", "--get", key]);
    let (run, branch, base) = (setting(CONFIG_RUN), setting(CONFIG_BRANCH), setting(CONFIG_BASE));
    if branch.is_empty() || !is_commit(&base) {
        return Err(Error(format!(
            "{} is not a workspace that \"aiws control transfer download\" created.",
            workspace.display()
        )));
    }
    if run != target.run {
        return Err(Error(format!("{} belongs to run {run}, not {}.", workspace.display(), target.run)));
    }
    let on_branch = git.query(workspace, &["symbolic-ref", "--short", "HEAD"]) == branch;
    if !git.git(workspace, &["status", "--porcelain"], DEFAULT_TIMEOUT)?.is_empty() {
        if !on_branch {
            return Err(Error(format!(
                "The workspace has uncommitted changes, but it is not on the task branch {branch}. Commit them to {branch} first."
            )));
        }
        // A worker image without a Git identity still records the agent's last changes.
        let identity: &[&str] = if git.query(workspace, &["config", "user.email"]).is_empty() {
            &["-c", "user.name=AIWS worker", "-c", "user.email=aiws-worker@localhost"]
        } else {
            &[]
        };
        git.git(workspace, &["add", "--all"], DEFAULT_TIMEOUT)?;
        let message = format!("Uncommitted changes at the end of run {run}");
        git.git(workspace, &[identity, &["commit", "--quiet", "-m", &message]].concat(), DEFAULT_TIMEOUT)?;
    }
    let reference = format!("refs/heads/{branch}");
    let head = git.git(workspace, &["rev-parse", "--verify", &format!("{reference}^{{commit}}")], DEFAULT_TIMEOUT)?;
    if head == base {
        return Ok(json!({ "runId": run, "branch": branch, "base": base, "head": head, "commits": 0 }));
    }
    let bundle = temp.path().join("result.bundle");
    let range = format!("{base}..{reference}");
    git.git(workspace, &["bundle", "create", "--quiet", text(&bundle)?, &range], target.timeout)?;
    let body = Body::File { path: &bundle, content_type: transfer::RESULT_BUNDLE_TYPES[0] };
    let reply = target.client.open(Method::Post, &format!("{}?base={base}", target.path("result")), body)?;
    let result = target.client.value(reply)?;
    // The task branch on the service is now at the uploaded commit: a later upload (the finish step after a completion)
    // starts there.
    git.git(workspace, &["config", "--local", CONFIG_BASE, &js_string(result.get("head"))], DEFAULT_TIMEOUT)?;
    Ok(result)
}

/// Downloads the run input archive and writes its entries into their folders; returns how many files it wrote.
/// Entries can only be plain files inside their folder: absolute paths, `..` and symbolic links are refused. Entries of
/// a folder that was not asked for are checked too. When an entry fails, what was written is removed again.
fn download_input(target: &Target, temp: &TempFolder, roots: &[(&str, Option<PathBuf>)]) -> Result<u64, Error> {
    let reply = target.client.open(Method::Get, &target.path("input"), Body::Empty)?;
    let path = temp.path().join("input.zip");
    let length = save(&target.client, reply, &path, Some(MAX_INPUT_ARCHIVE))?;
    let file = File::open(&path).map_err(|error| Error(format!("Cannot read {}: {error}", path.display())))?;
    let outside = |name: &str| Error(format!("The run input has an entry outside its folders: {name}"));
    let rule = |name: &str| {
        let path = archive::archive_path(name).ok_or_else(|| outside(name))?;
        let top = path.split('/').next().unwrap_or_default();
        if !transfer::RUN_INPUT_FOLDERS.contains(&top) || path == top {
            return Err(outside(name));
        }
        Ok(path)
    };
    let mut written = Written::default();
    let mut files = 0;
    let result = archive::read(&mut BufReader::new(file), length, RUN_INPUT_LIMITS, rule, |file, entry| {
        let (top, rest) = entry.path.split_once('/').unwrap_or_default();
        match roots.iter().find(|(name, _)| *name == top).and_then(|(_, root)| root.as_ref()) {
            Some(root) => {
                let mut out = written.file(root, rest, entry.executable, &entry.path)?;
                archive::extract(file, entry, &mut out)?;
                files += 1;
            }
            None => archive::extract(file, entry, &mut std::io::sink())?,
        }
        Ok(())
    });
    if result.is_err() {
        written.remove();
    }
    result.map(|()| files)
}

/// What an input download created, newest last, so a failure can take it back, and the folders it checked.
#[derive(Default)]
struct Written {
    created: Vec<PathBuf>,
    /// Folders known to be real folders: each is created or checked once, not again for every file in it.
    folders: HashSet<PathBuf>,
}

impl Written {
    /// A new file `rest` (an archive path below its top folder) under `root`, with the folders it needs. Every folder on
    /// the way must be a real folder (this download made it, in a folder that was empty), never a link.
    fn file(&mut self, root: &Path, rest: &str, executable: bool, shown: &str) -> Result<File, Error> {
        let outside = || Error(format!("The run input has an entry outside its folders: {shown}"));
        let parts = rest.split('/').collect::<Vec<_>>();
        if parts.iter().any(|part| !matches!(Path::new(part).components().next(), Some(Component::Normal(_)))) {
            return Err(outside());
        }
        let (name, folders) = parts.split_last().ok_or_else(outside)?;
        let mut folder = root.to_path_buf();
        for part in folders {
            folder.push(part);
            if self.folders.contains(&folder) {
                continue;
            }
            match std::fs::create_dir(&folder) {
                Ok(()) => self.created.push(folder.clone()),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    let real = std::fs::symlink_metadata(&folder).is_ok_and(|meta| meta.is_dir());
                    if !real {
                        return Err(outside());
                    }
                }
                Err(error) => return Err(Error(format!("Cannot create {}: {error}", folder.display()))),
            }
            self.folders.insert(folder.clone());
        }
        let path = folder.join(name);
        let mut options = OpenOptions::new();
        // A new file only: an existing file or a link at its place is never written through.
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, if executable { 0o755 } else { 0o644 });
        #[cfg(not(unix))]
        let _ = executable;
        let file = options.open(&path).map_err(|error| Error(format!("Cannot write {}: {error}", path.display())))?;
        self.created.push(path);
        Ok(file)
    }

    fn remove(&mut self) {
        self.folders.clear();
        for path in self.created.drain(..).rev() {
            let _ = if path.is_dir() { std::fs::remove_dir(&path) } else { std::fs::remove_file(&path) };
        }
    }
}

/// Writes a reply's body to a new file while it arrives and returns its length; a body longer than `limit` is refused
/// before it is all there.
fn save(client: &Client, reply: Reply, path: &Path, limit: Option<u64>) -> Result<u64, Error> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| Error(format!("Cannot write {}: {error}", path.display())))?;
    let mut file = BufWriter::with_capacity(64 * 1024, file);
    let mut body = reply.into_body().into_reader();
    let mut buffer = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let read = match body.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(client.broken_off(&error)),
        };
        total += read as u64;
        if let Some(limit) = limit.filter(|limit| total > *limit) {
            return Err(Error(format!(
                "The run input archive is larger than {} MiB, more than its files may hold.",
                limit / (1024 * 1024)
            )));
        }
        file.write_all(&buffer[..read]).map_err(|error| Error(format!("Cannot write {}: {error}", path.display())))?;
    }
    file.flush().map_err(|error| Error(format!("Cannot write {}: {error}", path.display())))?;
    Ok(total)
}

/// A folder the download may fill: it does not exist yet or is empty, so nothing in it (such as a symbolic link)
/// predates the download.
fn empty_folder(path: &str, name: &str) -> Result<PathBuf, Error> {
    let folder = resolve(Path::new(path));
    let used = match std::fs::metadata(&folder) {
        Ok(meta) => !meta.is_dir() || std::fs::read_dir(&folder).map_or(true, |mut entries| entries.next().is_some()),
        Err(_) => false,
    };
    if used {
        return Err(Error(format!("The {name} folder {} must be empty.", folder.display())));
    }
    std::fs::create_dir_all(&folder).map_err(|error| Error(format!("Cannot create {}: {error}", folder.display())))?;
    Ok(folder)
}

/// An absolute path without `.` and `..` segments, as Node.js's `path.resolve` gives it.
fn resolve(path: &Path) -> PathBuf {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            other => resolved.push(other),
        }
    }
    resolved
}

/// The empty folder `core.hooksPath` names for the transfer's Git commands.
fn hooks(temp: &TempFolder) -> Result<PathBuf, Error> {
    let hooks = temp.path().join("hooks");
    std::fs::create_dir(&hooks).map_err(|error| Error(format!("Cannot create {}: {error}", hooks.display())))?;
    Ok(hooks)
}

/// A path Git gets on its command line; the TypeScript CLI only ever had Unicode paths.
fn text(path: &Path) -> Result<&str, Error> {
    path.to_str().ok_or_else(|| Error(format!("{} is not a valid Unicode path.", path.display())))
}

/// A full commit ID (SHA-1 or SHA-256).
fn is_commit(value: &str) -> bool {
    (value.len() == 40 || value.len() == 64) && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A name Git accepts for a branch (`isBranchName` of `control-server/git.ts`).
fn is_branch_name(git: &Git, cwd: &Path, value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && !value.contains("@{")
        && git
            .run(cwd, &["check-ref-format", "--branch", value], DEFAULT_TIMEOUT)
            .is_ok_and(|output| output.code == Some(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commits_and_paths_read_as_the_service_writes_them() {
        assert!(is_commit(&"a".repeat(40)) && is_commit(&"0".repeat(64)));
        assert!(!is_commit(&"A".repeat(40)) && !is_commit(&"a".repeat(41)) && !is_commit(""));
        let base = std::path::absolute("x").unwrap();
        assert_eq!(resolve(Path::new("x/./y/../z")), base.join("z"));
    }

    #[test]
    fn a_folder_with_anything_in_it_is_not_used() {
        let temp = TempFolder::new("aiws-transfer-test-").unwrap();
        let used = temp.path().join("used");
        std::fs::create_dir(&used).unwrap();
        std::fs::write(used.join("file"), "x").unwrap();
        let error = empty_folder(used.to_str().unwrap(), "workspace").unwrap_err();
        assert_eq!(error.0, format!("The workspace folder {} must be empty.", used.display()));
        let file = temp.path().join("file");
        std::fs::write(&file, "x").unwrap();
        assert!(empty_folder(file.to_str().unwrap(), "input").is_err());
        let fresh = temp.path().join("a").join("b");
        assert_eq!(empty_folder(fresh.to_str().unwrap(), "skills").unwrap(), fresh);
        assert!(fresh.is_dir());
    }

    #[test]
    fn written_files_stay_inside_their_folder_and_go_away_on_failure() {
        let temp = TempFolder::new("aiws-transfer-test-").unwrap();
        let root = temp.path().join("input");
        std::fs::create_dir(&root).unwrap();
        let mut written = Written::default();
        written.file(&root, "a/b/prompt.md", false, "input/a/b/prompt.md").unwrap().write_all(b"x").unwrap();
        // A file is never written twice or through what is already there.
        assert!(written.file(&root, "a/b/prompt.md", false, "input/a/b/prompt.md").is_err());
        assert!(written.file(&root, "a/b/prompt.md/c", false, "input/a/b/prompt.md/c").is_err());
        assert!(written.file(&root, "../x", false, "input/../x").is_err());
        written.remove();
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_on_the_way_is_refused() {
        let temp = TempFolder::new("aiws-transfer-test-").unwrap();
        let (root, elsewhere) = (temp.path().join("input"), temp.path().join("elsewhere"));
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, root.join("a")).unwrap();
        let error = Written::default().file(&root, "a/escape", false, "input/a/escape").unwrap_err();
        assert_eq!(error.0, "The run input has an entry outside its folders: input/a/escape");
        assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 0);
    }
}

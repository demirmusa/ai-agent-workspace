//! Every command this binary does not own goes to the TypeScript CLI with the same arguments, standard streams and
//! exit code. A native run puts this binary first on `PATH` (`withNativeBinaryFirst` in
//! `src/shared/core/native-binary.ts`) and the container images link it as `aiws`, so `aiws` is this binary for agents
//! and workers, and every other command still works.
//!
//! The binary sits in `native/bin` of the package (`nativeBinary.directory` of the contract); the TypeScript CLI is
//! the package's `bin.aiws`, run with `node` from `PATH`.

use aiws_contract::{CLI_ENTRY, NATIVE_COMMANDS, native_binary};
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Command;

/// The package this binary belongs to: the binary sits in its `native/bin`.
pub fn package_folder() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|error| format!("Cannot locate the aiws binary: {error}"))?;
    // A symbolic link (/usr/local/bin/aiws in the images) leads to the package's copy.
    #[cfg(not(windows))]
    let exe = exe.canonicalize().unwrap_or(exe);
    let levels = native_binary::DIRECTORY.split('/').count();
    Ok(exe.ancestors().nth(levels + 1).map(PathBuf::from).unwrap_or_default())
}

/// The TypeScript CLI of the package this binary belongs to.
pub fn typescript_cli() -> Result<PathBuf, String> {
    let entry = CLI_ENTRY.split('/').fold(package_folder()?, |path, part| path.join(part));
    if entry.is_file() {
        Ok(entry)
    } else {
        // The worker image holds the binary alone: only its own commands run there.
        Err(format!(
            "The TypeScript CLI that runs this command was not found at {} (the aiws binary forwards the commands it does not own to it). This aiws runs only: {}.",
            entry.display(),
            NATIVE_COMMANDS.iter().map(|command| format!("aiws {command}")).collect::<Vec<_>>().join(", ")
        ))
    }
}

/// Runs the TypeScript CLI with these arguments and ends this process the way it ended.
pub fn to_typescript(args: Vec<OsString>) -> Result<std::convert::Infallible, String> {
    let entry = typescript_cli()?;
    let mut command = Command::new("node");
    // The CLI never hands a command back to a binary that forwarded it (a binary and a CLI of different builds).
    command.arg(&entry).args(args).env(native_binary::FORWARDED_ENV, "1");
    let not_started = |error: std::io::Error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "Node.js (node) was not found on PATH; the TypeScript CLI needs it for this command.".to_owned()
        } else {
            format!("Cannot start node {}: {error}", entry.display())
        }
    };
    #[cfg(unix)]
    {
        // The CLI replaces this process: signals, the exit code and the terminal are its own.
        use std::os::unix::process::CommandExt as _;
        Err(not_started(command.exec()))
    }
    #[cfg(not(unix))]
    {
        // Windows has no exec: this process waits and ends with the CLI's exit code. A console delivers Ctrl+C to
        // both processes, so both stop.
        let status = command.status().map_err(not_started)?;
        std::process::exit(status.code().unwrap_or(1))
    }
}

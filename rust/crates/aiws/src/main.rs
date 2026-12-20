//! The native `aiws` command. It takes the same command lines as the TypeScript CLI (`aiws control ask …`), so the
//! Kubernetes Job, the agent prompts and the images keep their commands when one moves here.
//!
//! The commands it implements are listed in `nativeCommands` of the shared contract
//! (`src/shared/contract/native-contract.json`) and printed by the hidden `aiws __native-commands`. Every other
//! command line goes to the TypeScript CLI (`forward.rs`), so `aiws` can be this binary on an agent's `PATH`.

mod diff;
mod dispatch;
mod forward;
mod history;

use aiws_client::{Client, control_url, process_vars};
use aiws_contract::{NATIVE_COMMANDS, VERSION};
use aiws_ui::Ui;
use aiws_worker::{Ask, Complete, Context, Error, Organize, Reply, Request, Runs, Session, Transfer};
use clap::error::ErrorKind;
use clap::{Parser, Subcommand};
use std::ffi::OsString;
use std::io::IsTerminal as _;
use std::process::ExitCode;

/// The command tree of the native commands. Its global options are those the TypeScript CLI takes before a command
/// (`cli` of the contract; a test keeps them equal), so the same command lines parse.
#[derive(Parser)]
#[command(
    name = "aiws",
    bin_name = "aiws",
    about = "AI Agent Workspace: the commands workers and agents run inside a task run.",
    disable_version_flag = true,
    disable_help_subcommand = true,
    args_override_self = true
)]
struct Cli {
    /// target repository directory (not used by these commands)
    #[arg(short = 'C', long, global = true, hide = true, value_name = "path", allow_hyphen_values = true)]
    cwd: Option<String>,
    /// show diagnostic details (not used by these commands)
    #[arg(short = 'v', long, global = true, hide = true)]
    verbose: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Local-first Kanban, agent runs and the desktop backend.
    Control {
        /// control server URL (default: AIWS_CONTROL_URL, the running local service, then http://127.0.0.1:4317)
        #[arg(long, global = true, value_name = "url", allow_hyphen_values = true)]
        url: Option<String>,
        /// machine-readable JSON (these commands always print JSON)
        #[arg(long, global = true, hide = true)]
        json: bool,
        #[command(subcommand)]
        command: Control,
    },
}

/// The `aiws control` commands this binary owns.
#[derive(Subcommand)]
enum Control {
    Ask(Ask),
    Reply(Reply),
    Session(Session),
    Ui(Ui),
    Complete(Complete),
    Request(Request),
    Organize(Organize),
    #[command(subcommand)]
    Transfer(Transfer),
    /// Offline controller inspections, with input on stdin.
    #[command(subcommand)]
    Inspect(Inspect),
    #[command(subcommand)]
    Runs(Runs),
}

#[derive(Subcommand)]
enum Inspect {
    /// Parse NUL-delimited raw and numeric Git changes, untracked paths and conflicts.
    #[command(name = aiws_contract::inspection::DIFF_COMMAND)]
    Diff,
    /// Count lines in Git numstat output without collecting changed paths.
    #[command(name = aiws_contract::inspection::TOTALS_COMMAND)]
    Totals,
    /// Summarize verified session files from a JSON Lines manifest.
    #[command(name = aiws_contract::inspection::HISTORY_COMMAND)]
    History,
}

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    // Matching needs text; an argument that is not valid Unicode cannot be a command word.
    let text: Vec<String> = args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
    if let Some(command) = dispatch::native_command(&text, NATIVE_COMMANDS) {
        let line = dispatch::clap_args(&text, command);
        return run(Cli::try_parse_from(std::iter::once("aiws".to_owned()).chain(line)));
    }
    match text.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["__native-commands"] => {
            for command in NATIVE_COMMANDS {
                println!("{command}");
            }
            ExitCode::SUCCESS
        }
        ["--version"] | ["-V"] => {
            println!("{VERSION}");
            ExitCode::SUCCESS
        }
        _ => match forward::to_typescript(args) {
            Ok(never) => match never {},
            Err(message) => fail(&Error(message)),
        },
    }
}

fn run(parsed: Result<Cli, clap::Error>) -> ExitCode {
    let cli = match parsed {
        Ok(cli) => cli,
        Err(error) => {
            // Like the TypeScript CLI: help is not a failure, every other parse error exits with 1.
            let _ = error.print();
            return match error.kind() {
                ErrorKind::DisplayHelp => ExitCode::SUCCESS,
                _ => ExitCode::FAILURE,
            };
        }
    };
    let Command::Control { url, command, .. } = cli.command;
    // The UI has its own controller and ZIP packing is offline. Neither needs the local service
    // lock or the process lookup (tasklist on Windows) used to construct a worker client.
    let mut stdout = std::io::stdout();
    let mut context = std::cell::LazyCell::new(|| Context {
        client: Client::new(control_url(url.as_deref(), &process_vars), &process_vars),
        vars: &process_vars,
        out: &mut stdout,
    });
    let result = match command {
        Control::Ask(ask) => ask.run(&mut context),
        Control::Reply(reply) => reply.run(&mut context),
        Control::Session(session) => session.run(&mut context),
        Control::Complete(complete) => complete.run(&mut context),
        Control::Request(request) => request.run(&mut context),
        Control::Organize(organize) => organize.run(&mut context),
        Control::Transfer(Transfer::Download(download)) => download.run(&mut context),
        Control::Transfer(Transfer::Upload(upload)) => upload.run(&mut context),
        Control::Transfer(Transfer::Pack) => aiws_worker::pack_zip(),
        Control::Transfer(Transfer::Unpack(command)) => command.run(),
        Control::Inspect(Inspect::History) => history::run().map_err(|error| Error(error.to_string())),
        Control::Inspect(mode @ (Inspect::Diff | Inspect::Totals)) => {
            diff::run(matches!(mode, Inspect::Totals)).map_err(|error| Error(error.to_string()))
        }
        Control::Runs(runs) => runs.run(&mut context),
        Control::Ui(ui) => ui.run(forward::package_folder()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => fail(&error),
    }
}

/// The error line of the TypeScript CLI: a red `✗` on a terminal, then the message.
fn fail(error: &Error) -> ExitCode {
    let mark = if std::io::stderr().is_terminal() && std::env::var_os("NO_COLOR").is_none() {
        "\x1b[31m✗\x1b[39m"
    } else {
        "✗"
    };
    eprintln!("{mark} {error}");
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn the_command_tree_is_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn every_native_command_is_in_the_tree_and_every_command_is_native() {
        // Every command of the tree with its path, and whether it is a leaf.
        fn walk(command: &clap::Command, prefix: &str, paths: &mut Vec<(String, bool)>) {
            for child in command.get_subcommands() {
                let path = if prefix.is_empty() {
                    child.get_name().to_owned()
                } else {
                    format!("{prefix} {}", child.get_name())
                };
                paths.push((path.clone(), !child.has_subcommands()));
                walk(child, &path, paths);
            }
        }
        let mut paths = Vec::new();
        walk(&Cli::command(), "", &mut paths);
        let owner = |path: &str| {
            NATIVE_COMMANDS.iter().filter(|native| path == **native || path.starts_with(&format!("{native} "))).count()
        };
        // A native command is a whole command or group (`control transfer`), and each leaf lies in exactly one.
        for native in NATIVE_COMMANDS {
            assert!(paths.iter().any(|(path, _)| path == native), "{native} is not in the tree");
        }
        for (path, leaf) in &paths {
            assert!(!leaf || owner(path) == 1, "{path} is not one native command");
        }
        let order = paths.iter().filter(|(path, _)| NATIVE_COMMANDS.contains(&path.as_str())).map(|(path, _)| path);
        assert_eq!(order.collect::<Vec<_>>(), NATIVE_COMMANDS);
    }

    #[test]
    fn the_options_before_a_command_are_those_of_the_contract() {
        let options = |command: &clap::Command| {
            let mut names = Vec::new();
            for arg in command.get_arguments().filter(|arg| arg.is_global_set()) {
                let kind = if arg.get_num_args().is_some_and(|range| range.takes_values()) { "value" } else { "flag" };
                names.extend(arg.get_short().map(|short| (format!("-{short}"), kind)));
                names.extend(arg.get_long().map(|long| (format!("--{long}"), kind)));
            }
            names.sort();
            names
        };
        let expected = |table: &[(&str, &'static str)]| {
            let mut names = table.iter().map(|(name, kind)| ((*name).to_owned(), *kind)).collect::<Vec<_>>();
            names.sort();
            names
        };
        let mut root = Cli::command();
        root.build();
        assert_eq!(options(&root), expected(aiws_contract::cli::ROOT_OPTIONS));
        let control = root.find_subcommand("control").unwrap();
        let own = options(control).into_iter().filter(|option| !options(&root).contains(option)).collect::<Vec<_>>();
        assert_eq!(own, expected(aiws_contract::cli::CONTROL_OPTIONS));
    }
}

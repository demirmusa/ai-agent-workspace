//! The native `aiws` command. It takes the same command lines as the TypeScript CLI (`aiws control transfer
//! download …`), so the Kubernetes Job, the agent prompts and the images keep their commands when one moves here.
//!
//! The commands it implements are listed in `nativeCommands` of the shared contract
//! (`src/shared/contract/native-contract.json`) and printed by the hidden `aiws __native-commands`. Every other
//! command of the tree is planned: it answers that the TypeScript CLI runs it.

use aiws_contract::{NATIVE_COMMANDS, VERSION};
use clap::error::ErrorKind;
use clap::{CommandFactory, Parser, Subcommand};
use std::process::ExitCode;

#[derive(Parser)]
#[command(
    name = "aiws",
    bin_name = "aiws",
    about = "AI Agent Workspace: the commands workers and agents run inside a task run.",
    disable_version_flag = true,
    disable_help_subcommand = true
)]
struct Cli {
    /// Output the version number
    #[arg(short = 'V', long)]
    version: bool,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Local-first Kanban, agent runs and the desktop backend.
    Control {
        #[command(subcommand)]
        command: Option<Control>,
    },
    /// The command paths this binary implements, one per line (nativeCommands of the shared contract).
    #[command(name = "__native-commands", hide = true)]
    NativeCommands,
}

/// The `aiws control` commands that move to this binary; none is implemented yet.
#[derive(Subcommand)]
enum Control {
    /// Ask the operator from a running agent and wait for its answer.
    Ask,
    /// Leave the final answer of the current run.
    Reply,
    /// Record the provider session of the current run on its task.
    Session,
    /// Explicitly complete the current task run.
    Complete,
    /// Move a run's workspace to a remote worker and its result back.
    Transfer {
        #[command(subcommand)]
        command: Option<Transfer>,
    },
    /// Start the web UI alone, forwarding the API to a running control service.
    Ui,
}

#[derive(Subcommand)]
enum Transfer {
    /// Download the run's source, input and skills into empty folders.
    Download,
    /// Upload the task branch's new commits as the run's result.
    Upload,
}

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) => {
            // Like the TypeScript CLI: help and version are not failures, every other parse error exits with 1.
            let _ = error.print();
            return match error.kind() {
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion => ExitCode::SUCCESS,
                _ => ExitCode::FAILURE,
            };
        }
    };
    if cli.version {
        println!("{VERSION}");
        return ExitCode::SUCCESS;
    }
    match cli.command {
        None => help(&[]),
        Some(Command::NativeCommands) => {
            for command in NATIVE_COMMANDS {
                println!("{command}");
            }
            ExitCode::SUCCESS
        }
        Some(Command::Control { command: None }) => help(&["control"]),
        Some(Command::Control { command: Some(command) }) => match command {
            Control::Ask => planned("control ask"),
            Control::Reply => planned("control reply"),
            Control::Session => planned("control session"),
            Control::Complete => planned("control complete"),
            Control::Transfer { command: None } => help(&["control", "transfer"]),
            Control::Transfer { command: Some(Transfer::Download) } => planned("control transfer download"),
            Control::Transfer { command: Some(Transfer::Upload) } => planned("control transfer upload"),
            Control::Ui => planned("control ui"),
        },
    }
}

/// A command group given without a command: its help on standard error and exit code 1, as the TypeScript CLI does.
fn help(path: &[&str]) -> ExitCode {
    let mut command = Cli::command();
    command.build();
    let mut command = &mut command;
    for name in path {
        command = command.find_subcommand_mut(name).expect("the path names a command of the tree");
    }
    eprint!("{}", command.render_help());
    ExitCode::FAILURE
}

fn planned(path: &str) -> ExitCode {
    eprintln!("✗ aiws {path} is not in the native binary yet; the TypeScript CLI runs it.");
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_tree_is_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn every_native_command_is_in_the_tree() {
        for path in NATIVE_COMMANDS {
            let mut command = Cli::command();
            for name in path.split(' ') {
                command = command.find_subcommand(name).unwrap_or_else(|| panic!("{path} is not a command")).clone();
            }
        }
    }
}

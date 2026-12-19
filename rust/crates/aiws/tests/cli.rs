//! Runs the built `aiws` binary the way workers and the TypeScript CLI do.

use serde_json::Value;
use std::process::{Command, Output};

const PACKAGE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/package.json"));
const CONTRACT: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/shared/contract/native-contract.json"));

fn aiws(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_aiws")).args(args).output().expect("aiws starts")
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).expect("UTF-8 output")
}

#[test]
fn version_prints_the_package_version_like_the_typescript_cli() {
    let package: Value = serde_json::from_str(PACKAGE).expect("package.json is JSON");
    let version = package["version"].as_str().expect("package.json has a version");
    for flag in ["--version", "-V"] {
        let output = aiws(&[flag]);
        assert!(output.status.success());
        assert_eq!(text(&output.stdout), format!("{version}\n"));
    }
}

#[test]
fn native_commands_prints_the_contract_list() {
    let contract: Value = serde_json::from_str(CONTRACT).expect("the contract is JSON");
    let listed = contract["nativeCommands"].as_array().expect("nativeCommands is an array");
    let output = aiws(&["__native-commands"]);
    assert!(output.status.success());
    let printed = text(&output.stdout);
    assert_eq!(
        printed.lines().collect::<Vec<_>>(),
        listed.iter().map(|item| item.as_str().unwrap()).collect::<Vec<_>>()
    );
}

#[test]
fn no_command_prints_help_and_fails() {
    for args in [&[][..], &["control"], &["control", "transfer"]] {
        let output = aiws(args);
        assert_eq!(output.status.code(), Some(1), "{args:?}");
        assert!(text(&output.stderr).contains("Usage: aiws"), "{args:?}");
        assert!(output.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn an_unknown_command_fails_with_exit_code_one() {
    let output = aiws(&["control", "nosuch"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(text(&output.stderr).contains("nosuch"));
}

#[test]
fn a_planned_command_says_the_typescript_cli_runs_it() {
    let output = aiws(&["control", "transfer", "download"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(text(&output.stderr).contains("aiws control transfer download is not in the native binary yet"));
}

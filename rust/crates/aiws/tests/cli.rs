//! Runs the built `aiws` binary the way workers and the TypeScript CLI do. The commands' requests and replies are
//! checked against the real control service by `src/cli/tests/native-worker-commands.test.ts`.

use serde_json::Value;
use std::process::{Command, Output};

const PACKAGE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/package.json"));
const CONTRACT: &str =
    include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/shared/contract/native-contract.json"));

fn aiws(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_aiws"))
        .args(args)
        .env_remove("AIWS_RUN_ID")
        .env_remove("AIWS_CONTROL_TOKEN")
        .env_remove("AIWS_CONTROL_TOKEN_FILE")
        .output()
        .expect("aiws starts")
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
fn a_native_command_prints_its_help_and_rejects_a_bad_command_line_with_exit_code_one() {
    let help = aiws(&["-v", "control", "--url", "http://127.0.0.1:9", "ask", "--help"]);
    assert_eq!(help.status.code(), Some(0));
    assert!(text(&help.stdout).contains("Usage: aiws control ask [OPTIONS] <TEXT>"), "{}", text(&help.stdout));
    let missing = aiws(&["control", "reply"]);
    assert_eq!(missing.status.code(), Some(1));
    assert!(text(&missing.stderr).contains("<TEXT>"));
    let unknown = aiws(&["control", "session", "--nosuch"]);
    assert_eq!(unknown.status.code(), Some(1));
    assert!(text(&unknown.stderr).contains("--nosuch"));
}

#[test]
fn a_command_without_its_run_says_how_to_name_it() {
    let output = aiws(&["control", "reply", "Done."]);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(text(&output.stderr), "✗ Use --run or AIWS_RUN_ID.\n");
    let output = aiws(&["control", "ask", "Which branch?", "--run", "run_a", "--timeout", "-1"]);
    assert_eq!(text(&output.stderr), "✗ --timeout must be positive.\n");
}

#[test]
fn any_other_command_goes_to_the_typescript_cli_of_its_package() {
    // The test binary is not inside a package, so there is no CLI to hand the command to.
    for args in [&[][..], &["control", "tasks", "list"], &["--help"], &["control", "--help", "ask"]] {
        let output = aiws(args);
        assert_eq!(output.status.code(), Some(1), "{args:?}");
        let error = text(&output.stderr);
        assert!(error.starts_with("✗ The TypeScript CLI that runs this command was not found at "), "{error}");
        assert!(error.contains("dist"), "{error}");
        assert!(error.contains("This aiws runs only: aiws control ask, "), "{error}");
    }
}

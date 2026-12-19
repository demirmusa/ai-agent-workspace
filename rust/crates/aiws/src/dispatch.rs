//! Which commands this binary runs itself: a command line whose command words, after the options `aiws` and
//! `aiws control` take before a command, are one of `nativeCommands`. The TypeScript CLI decides the same way
//! (`isNativeCommand` in `src/shared/core/native-binary.ts`); the shared vectors in
//! `src/shared/contract/vectors/native-commands.json` keep the two equal.

use aiws_contract::cli;

/// One command word or option the scan stopped at.
struct Scan {
    /// The command words in order, with their positions.
    words: Vec<(usize, String)>,
    /// The position of a `--` met before the words ended.
    dashes: Option<usize>,
}

/// The options in force before the next command word: `aiws`'s own, plus `aiws control`'s after `control`.
fn option_kind(words: &[(usize, String)], name: &str) -> Option<&'static str> {
    let find = |table: &[(&'static str, &'static str)]| {
        table.iter().find(|(option, _)| *option == name).map(|(_, kind)| *kind)
    };
    find(cli::ROOT_OPTIONS).or_else(|| match words.first() {
        Some((_, first)) if first == "control" => find(cli::CONTROL_OPTIONS),
        _ => None,
    })
}

/// Reads command words until an argument that is neither a word nor a known option before a command.
fn scan(args: &[String], depth: usize) -> Scan {
    let mut scan = Scan { words: Vec::new(), dashes: None };
    let mut index = 0;
    while scan.words.len() < depth {
        let Some(arg) = args.get(index) else { break };
        if scan.dashes.is_none() && arg == "--" {
            scan.dashes = Some(index);
            index += 1;
            continue;
        }
        if scan.dashes.is_some() || !arg.starts_with('-') || arg == "-" {
            scan.words.push((index, arg.clone()));
            index += 1;
            continue;
        }
        let Some(next) = skip_option(&scan.words, args, index) else { break };
        index = next;
    }
    scan
}

/// The position after the option at `index` and its value, or None when it is not one of the known options.
fn skip_option(words: &[(usize, String)], args: &[String], index: usize) -> Option<usize> {
    let arg = &args[index];
    let takes_value = |kind: &str| kind == "value";
    if arg.starts_with("--") {
        let (name, inline) = arg.split_once('=').map_or((arg.as_str(), false), |(name, _)| (name, true));
        let kind = option_kind(words, name)?;
        return match (takes_value(kind), inline) {
            (false, true) => None,
            (true, false) => (index + 1 < args.len()).then_some(index + 2),
            _ => Some(index + 1),
        };
    }
    // A group of short options, such as -vC <dir>; a short option with a value takes the rest of the group or the next
    // argument.
    let letters = &arg[1..];
    for (offset, letter) in letters.char_indices() {
        let kind = option_kind(words, &format!("-{letter}"))?;
        if takes_value(kind) {
            let rest = offset + letter.len_utf8() < letters.len();
            return if rest { Some(index + 1) } else { (index + 1 < args.len()).then_some(index + 2) };
        }
    }
    Some(index + 1)
}

/// The native command this command line names, if any.
pub fn native_command<'a>(args: &[String], commands: &[&'a str]) -> Option<&'a str> {
    let depth = commands.iter().map(|command| command.split(' ').count()).max().unwrap_or(0);
    let words = scan(args, depth).words;
    commands.iter().copied().find(|command| {
        let path = command.split(' ').collect::<Vec<_>>();
        path.len() <= words.len() && path.iter().zip(&words).all(|(word, (_, given))| word == given)
    })
}

/// The command line clap reads for a native command: a `--` before the command words moves right after them, so the
/// arguments after it stay operands, as the TypeScript CLI treats them.
pub fn clap_args(args: &[String], command: &str) -> Vec<String> {
    let length = command.split(' ').count();
    let scan = scan(args, length);
    let Some(dashes) = scan.dashes else { return args.to_vec() };
    let last = scan.words[length - 1].0;
    let mut moved = args.to_vec();
    moved.insert(last + 1, "--".to_owned());
    moved.remove(dashes);
    moved
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const VECTORS: &str =
        include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/shared/contract/vectors/native-commands.json"));

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_owned()).collect()
    }

    #[test]
    fn finds_the_command_as_the_shared_vectors_say() {
        let vectors: Value = serde_json::from_str(VECTORS).expect("the vectors are JSON");
        let commands =
            vectors["commands"].as_array().unwrap().iter().map(|command| command.as_str().unwrap()).collect::<Vec<_>>();
        for case in vectors["cases"].as_array().unwrap() {
            let args =
                case["args"].as_array().unwrap().iter().map(|arg| arg.as_str().unwrap().to_owned()).collect::<Vec<_>>();
            assert_eq!(native_command(&args, &commands), case["command"].as_str(), "{args:?}");
        }
    }

    #[test]
    fn moves_a_leading_double_dash_after_the_command_words() {
        let moved = clap_args(&strings(&["--", "control", "ask", "x", "--run", "r"]), "control ask");
        assert_eq!(moved, strings(&["control", "ask", "--", "x", "--run", "r"]));
        let moved = clap_args(&strings(&["-v", "control", "--", "ask", "x"]), "control ask");
        assert_eq!(moved, strings(&["-v", "control", "ask", "--", "x"]));
        let unchanged = strings(&["control", "--url", "u", "ask", "--", "x"]);
        assert_eq!(clap_args(&unchanged, "control ask"), unchanged);
    }
}

//! The constants the Rust binary shares with the TypeScript code: transfer limits, header and variable names, ports,
//! timeouts and the UI server's tables, plus the package version and the TypeScript CLI's entry.
//!
//! They are generated at build time from `src/shared/contract/native-contract.json` (the only owner of these values;
//! TypeScript reads the same file) and `src/package.json`. See `build.rs` for how JSON maps to Rust items, for
//! example `transfer.runInputLimits.files` → [`transfer::run_input_limits::FILES`].

include!(concat!(env!("OUT_DIR"), "/contract.rs"));

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value};

    const CONTRACT: &str =
        include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/shared/contract/native-contract.json"));
    const PACKAGE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/package.json"));

    /// The contract file without its `$` notes.
    fn without_notes(value: Value) -> Value {
        match value {
            Value::Object(object) => Value::Object(
                object
                    .into_iter()
                    .filter(|(key, _)| !key.starts_with('$'))
                    .map(|(key, value)| (key, without_notes(value)))
                    .collect(),
            ),
            other => other,
        }
    }

    /// The contract rebuilt from the generated constants alone.
    fn rebuilt() -> Value {
        let mut root = Map::new();
        for (pointer, value) in super::generated_values() {
            let mut parts = pointer.trim_start_matches('/').split('/').collect::<Vec<_>>();
            let last = parts.pop().expect("a pointer names a key");
            let mut object = &mut root;
            for part in parts {
                object = object
                    .entry(part)
                    .or_insert_with(|| Value::Object(Map::new()))
                    .as_object_mut()
                    .expect("groups are objects");
            }
            assert!(object.insert(last.to_owned(), value).is_none(), "{pointer} was generated twice");
        }
        Value::Object(root)
    }

    #[test]
    fn constants_hold_exactly_the_contract_file() {
        let file = without_notes(serde_json::from_str(CONTRACT).expect("the contract is JSON"));
        assert_eq!(rebuilt(), file);
    }

    #[test]
    fn version_is_the_package_version() {
        let package: Value = serde_json::from_str(PACKAGE).expect("package.json is JSON");
        assert_eq!(Some(super::VERSION), package["version"].as_str());
        assert_eq!(Some(super::CLI_ENTRY), package["bin"]["aiws"].as_str());
    }

    #[test]
    fn names_follow_the_json_keys() {
        let file: Value = serde_json::from_str(CONTRACT).expect("the contract is JSON");
        assert_eq!(file["transfer"]["runInputLimits"]["files"], super::transfer::run_input_limits::FILES);
        assert_eq!(file["client"]["header"], super::client::HEADER);
        let (name, value) = super::http::SECURITY_HEADERS[0];
        assert_eq!(file["http"]["securityHeaders"][name], value);
    }
}

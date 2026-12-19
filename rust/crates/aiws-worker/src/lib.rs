//! The commands agents and workers run inside a task run with a run token: `control ask`, `reply` and `session`.
//! `complete` and `transfer download/upload` (with the run input ZIP reader and the git invocations they need) follow;
//! each command moves here from `src/cli/commands/control/*.ts` and is then listed in `nativeCommands` of the contract.
//!
//! Every command prints the API's reply as indented JSON on standard output, as the TypeScript CLI does, and returns
//! an [`Error`] whose message `aiws` prints after `✗`.

mod ask;
mod run;

pub use aiws_client::Error;
pub use ask::Ask;
pub use run::{Reply, Session};

use aiws_client::{Client, Vars};
use serde_json::Value;
use std::io::Write;

/// What a command works with: the control API, the environment and standard output.
pub struct Context<'a> {
    pub client: Client<'a>,
    pub vars: Vars<'a>,
    pub out: &'a mut dyn Write,
}

impl Context<'_> {
    /// Prints a value as `JSON.stringify(value, null, 2)` does, with a line end.
    fn print(&mut self, value: &Value) -> Result<(), Error> {
        let text = serde_json::to_string_pretty(value).map_err(|error| Error(error.to_string()))?;
        self.write(&format!("{text}\n"))
    }

    fn write(&mut self, text: &str) -> Result<(), Error> {
        self.out.write_all(text.as_bytes()).and_then(|()| self.out.flush()).map_err(|error| Error(error.to_string()))
    }

    /// The run the command acts on: `--run`, else `AIWS_RUN_ID`; an empty value counts as none.
    fn run_id(&self, given: Option<&str>, missing: &str) -> Result<String, Error> {
        given
            .map(str::to_owned)
            .or_else(|| (self.vars)(aiws_contract::runs::RUN_ID_ENV))
            .filter(|run| !run.is_empty())
            .ok_or_else(|| Error::from(missing))
    }
}

/// A JSON value as JavaScript's `String(value)` writes it into a message or a path (`undefined` for a missing one).
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { js_string(Some(item)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(other) => other.to_string(),
    }
}

/// Whether JavaScript counts the value as true.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|number| number != 0.0 && !number.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn values_read_as_javascript_reads_them() {
        assert_eq!(js_string(None), "undefined");
        assert_eq!(js_string(Some(&json!("q_1"))), "q_1");
        assert_eq!(js_string(Some(&json!(42))), "42");
        assert_eq!(js_string(Some(&json!(null))), "null");
        assert_eq!(js_string(Some(&json!(["a", 1, null]))), "a,1,");
        assert_eq!(js_string(Some(&json!({"a": 1}))), "[object Object]");
        assert!(!truthy(Some(&json!(""))) && !truthy(Some(&json!(0))) && !truthy(None) && !truthy(Some(&json!(null))));
        assert!(truthy(Some(&json!("answered"))) && truthy(Some(&json!(1))) && truthy(Some(&json!({}))));
    }
}

//! `aiws control reply` and `aiws control session`: what an agent records on its own run.

use crate::{Context, Error};
use aiws_client::{Method, segment};
use serde_json::{Map, Value, json};

const MISSING_RUN: &str = "Use --run or AIWS_RUN_ID.";

/// The variables agent CLIs put their session ID in, in the order they are read: Claude Code, then Codex.
const SESSION_VARIABLES: [&str; 3] = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID"];

/// Leave the final answer of the current run; a linked GitHub issue receives it as a comment when the run ends.
#[derive(clap::Args, Debug)]
pub struct Reply {
    /// The final answer for the requester
    pub text: String,
    /// run ID (default: AIWS_RUN_ID)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub run: Option<String>,
}

impl Reply {
    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        let run = context.run_id(self.run.as_deref(), MISSING_RUN)?;
        let path = format!("/api/runs/{}/reply", segment(&run));
        let reply = context.client.request(Method::Post, &path, Some(&json!({ "text": self.text })))?;
        context.print(&reply)
    }
}

/// Record the provider session of the current run on its task, so follow-ups and merge recovery resume it. Detects
/// Claude Code and Codex sessions automatically.
#[derive(clap::Args, Debug)]
pub struct Session {
    /// The provider session ID (default: the one Claude Code or Codex puts in the environment)
    #[arg(value_name = "sessionId")]
    pub session_id: Option<String>,
    /// run ID (default: AIWS_RUN_ID)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub run: Option<String>,
    /// model ID the agent is running with
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub model: Option<String>,
}

impl Session {
    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        let run = context.run_id(self.run.as_deref(), MISSING_RUN)?;
        // The first one that is set counts, even when it is empty.
        let detected = self.session_id.or_else(|| SESSION_VARIABLES.iter().find_map(|name| (context.vars)(name)));
        let Some(session) = detected.filter(|session| !session.is_empty()) else {
            return Err(
                "No provider session ID was detected. Pass it as an argument: aiws control session <sessionId>.".into(),
            );
        };
        let mut body = Map::new();
        body.insert("sessionId".into(), Value::String(session));
        if let Some(model) = self.model.filter(|model| !model.is_empty()) {
            body.insert("model".into(), Value::String(model));
        }
        let path = format!("/api/runs/{}/session", segment(&run));
        let reply = context.client.request(Method::Post, &path, Some(&Value::Object(body)))?;
        context.print(&reply)
    }
}

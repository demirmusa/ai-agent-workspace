//! `aiws control complete` and `aiws control runs complete`: the end of a run, with its summary and final answer.
//! Both build the same completion; `control complete` acts on the agent's own run and, in a workspace a remote worker
//! downloaded, uploads the result first.

use crate::transfer::upload_before_completion;
use crate::{Context, Error};
use aiws_client::{Method, segment};
use serde_json::{Map, Value};

/// Explicitly complete the current task run. In a workspace a remote worker downloaded, its result is uploaded first.
#[derive(clap::Args, Debug)]
pub struct Complete {
    /// run ID (default: AIWS_RUN_ID)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub run: Option<String>,
    #[command(flatten)]
    pub completion: Completion,
    /// the run's workspace folder (default: the current folder)
    #[arg(long, value_name = "dir", allow_hyphen_values = true)]
    pub workspace: Option<String>,
}

/// What a completion says about the work.
#[derive(clap::Args, Debug)]
pub struct Completion {
    #[arg(long, value_name = "text", allow_hyphen_values = true)]
    pub summary: Option<String>,
    /// final answer for the requester; posted to a linked GitHub issue
    #[arg(long, value_name = "text", allow_hyphen_values = true)]
    pub reply: Option<String>,
    /// mark the work failed
    #[arg(long)]
    pub failed: bool,
}

impl Completion {
    /// `{success, summary?, reply?}`; an empty summary or reply is left out.
    fn body(self) -> Value {
        let mut body = Map::new();
        body.insert("success".into(), Value::Bool(!self.failed));
        for (key, value) in [("summary", self.summary), ("reply", self.reply)] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                body.insert(key.into(), Value::String(value));
            }
        }
        Value::Object(body)
    }

    fn send(self, context: &mut Context, run: &str) -> Result<(), Error> {
        let path = format!("/api/runs/{}/complete", segment(run));
        let reply = context.client.request(Method::Post, &path, Some(&self.body()))?;
        context.print(&reply)
    }
}

impl Complete {
    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        let run = context.run_id(self.run.as_deref(), "Use --run or AIWS_RUN_ID.")?;
        upload_before_completion(context, &run, self.workspace.as_deref())?;
        self.completion.send(context, &run)
    }
}

/// Observe and control a particular agent run.
#[derive(clap::Subcommand, Debug)]
pub enum Runs {
    Complete(RunsComplete),
}

impl Runs {
    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        match self {
            Self::Complete(complete) => complete.completion.send(context, &complete.id),
        }
    }
}

/// Complete a run explicitly.
#[derive(clap::Args, Debug)]
pub struct RunsComplete {
    /// run ID
    pub id: String,
    #[command(flatten)]
    pub completion: Completion,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_body_leaves_out_what_is_empty() {
        let completion = |summary: Option<&str>, reply: Option<&str>, failed| {
            Completion { summary: summary.map(str::to_owned), reply: reply.map(str::to_owned), failed }.body()
        };
        assert_eq!(completion(None, None, false), json!({ "success": true }));
        assert_eq!(completion(Some(""), Some("Bitti"), true), json!({ "success": false, "reply": "Bitti" }));
        assert_eq!(
            completion(Some("Done"), Some("ok"), false).to_string(),
            r#"{"success":true,"summary":"Done","reply":"ok"}"#
        );
    }
}

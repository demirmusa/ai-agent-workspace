//! `aiws control request` and `aiws control organize`: the two task changes a worker's token allows (`RUN_TOKEN_ROUTES`
//! and `ORGANIZER_TOKEN_ROUTES` in `src/control-server/run-tokens.ts`). Each sends only the fields its token may change;
//! the operator's `aiws control tasks update` (TypeScript) changes every other field.

use crate::{Context, Error, js_number};
use aiws_client::{Method, segment};
use serde_json::{Map, Value};

/// Ask for follow-up actions of the current run's task, such as deploy; a workflow with a matching stage runs them.
#[derive(clap::Args, Debug)]
pub struct Request {
    /// the actions to request, such as deploy, as separate or comma-separated words (they replace the task's requested actions)
    #[arg(required = true, value_name = "action")]
    pub actions: Vec<String>,
    /// run ID (default: AIWS_RUN_ID)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub run: Option<String>,
}

impl Request {
    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        let run = context.run_id(self.run.as_deref(), "Use --run or AIWS_RUN_ID.")?;
        // As `tasks update --requested-actions` reads them: comma-separated lists are accepted too.
        let actions = self
            .actions
            .iter()
            .flat_map(|action| action.split(','))
            .map(str::trim)
            .filter(|action| !action.is_empty())
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if actions.is_empty() {
            return Err("Name at least one action, such as deploy.".into());
        }
        let details = context.client.request(Method::Get, &format!("/api/runs/{}", segment(&run)), None)?;
        let task =
            details.get("taskId").and_then(Value::as_str).ok_or_else(|| Error(format!("Run {run} has no task.")))?;
        let mut body = Map::new();
        body.insert("requestedActions".into(), Value::from(actions));
        let path = format!("/api/tasks/{}", segment(task));
        let reply = context.client.request(Method::Patch, &path, Some(&Value::Object(body)))?;
        context.print(&reply)
    }
}

/// The statuses the organizer may give a backlog task.
#[derive(clap::ValueEnum, Clone, Copy, Debug)]
pub enum OrganizeStatus {
    Backlog,
    Ready,
}

/// Order a backlog task for the task queue organizer: its prerequisites, priority and whether it is ready.
#[derive(clap::Args, Debug)]
pub struct Organize {
    /// task ID
    pub task: String,
    /// comma-separated prerequisite task IDs; replaces the whole list (empty clears it)
    #[arg(long = "depends-on", value_name = "ids", allow_hyphen_values = true)]
    pub depends_on: Option<String>,
    /// High=3, Medium=2, Low=1; higher values run first
    #[arg(long, value_name = "number", allow_hyphen_values = true)]
    pub priority: Option<String>,
    /// backlog or ready
    #[arg(long, value_enum)]
    pub status: Option<OrganizeStatus>,
}

impl Organize {
    /// The fields of the change: only those given.
    fn body(&self) -> Result<Value, Error> {
        let mut body = Map::new();
        if let Some(ids) = &self.depends_on {
            let ids = ids.split(',').map(str::trim).filter(|id| !id.is_empty()).map(Value::from).collect::<Vec<_>>();
            body.insert("dependsOn".into(), Value::Array(ids));
        }
        if let Some(priority) = &self.priority {
            let number = js_number(priority);
            if !number.is_finite() || number.fract() != 0.0 || priority.trim().is_empty() {
                return Err("--priority must be a whole number, such as 3.".into());
            }
            body.insert("priority".into(), Value::from(number as i64));
        }
        if let Some(status) = self.status {
            let status = match status {
                OrganizeStatus::Backlog => "backlog",
                OrganizeStatus::Ready => "ready",
            };
            body.insert("status".into(), Value::from(status));
        }
        if body.is_empty() {
            return Err("Give --depends-on, --priority or --status.".into());
        }
        Ok(Value::Object(body))
    }

    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        let body = self.body()?;
        let reply =
            context.client.request(Method::Patch, &format!("/api/tasks/{}", segment(&self.task)), Some(&body))?;
        context.print(&reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn organize(
        depends_on: Option<&str>,
        priority: Option<&str>,
        status: Option<OrganizeStatus>,
    ) -> Result<Value, Error> {
        Organize {
            task: "t".into(),
            depends_on: depends_on.map(str::to_owned),
            priority: priority.map(str::to_owned),
            status,
        }
        .body()
    }

    #[test]
    fn organize_sends_only_the_fields_given() {
        assert_eq!(
            organize(Some("a, b,,c"), Some("3"), Some(OrganizeStatus::Ready)),
            Ok(json!({ "dependsOn": ["a", "b", "c"], "priority": 3, "status": "ready" }))
        );
        assert_eq!(organize(Some(""), None, None), Ok(json!({ "dependsOn": [] })));
        assert_eq!(organize(None, None, Some(OrganizeStatus::Backlog)), Ok(json!({ "status": "backlog" })));
        assert_eq!(organize(None, None, None), Err(Error::from("Give --depends-on, --priority or --status.")));
        for bad in ["", "high", "2.5", "Infinity"] {
            assert!(organize(None, Some(bad), None).is_err(), "{bad}");
        }
    }
}

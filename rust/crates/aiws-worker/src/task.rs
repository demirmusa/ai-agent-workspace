//! The task queue organizer can only change fields allowed by ORGANIZER_TOKEN_ROUTES.

use crate::{Context, Error, js_number};
use aiws_client::{Method, segment};
use serde_json::{Map, Value};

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

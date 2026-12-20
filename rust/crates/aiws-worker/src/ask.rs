//! `aiws control ask`: a question from inside a run, optionally with images, and the wait for its answer.

use crate::{Context, Error, js_number, js_string, truthy};
use aiws_client::{Body, Method, error_code, segment};
use aiws_contract::{attachments, runs};
use base64::{engine::general_purpose::STANDARD, write::EncoderWriter};
use serde_json::{Value, json};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// How often the answer and the run are looked at while waiting.
const POLL: Duration = Duration::from_secs(1);

/// Ask the operator from a running agent and wait for its answer.
#[derive(clap::Args, Debug)]
pub struct Ask {
    /// The question
    pub text: String,
    /// mark this request as an explicit permission/approval decision
    #[arg(long)]
    pub approval: bool,
    /// attach a PNG, JPEG, GIF or WebP image (repeatable); it is shown in the UI and on the GitHub issue
    #[arg(long = "image", value_name = "path", allow_hyphen_values = true)]
    pub images: Vec<PathBuf>,
    /// run ID (default: AIWS_RUN_ID)
    #[arg(long, value_name = "id", allow_hyphen_values = true)]
    pub run: Option<String>,
    /// return the question immediately
    #[arg(long = "no-wait")]
    pub no_wait: bool,
    /// maximum answer wait
    #[arg(long, value_name = "seconds", default_value = "86400", allow_hyphen_values = true)]
    pub timeout: String,
}

impl Ask {
    pub fn run(self, context: &mut Context) -> Result<(), Error> {
        let run = context.run_id(self.run.as_deref(), "Use --run or AIWS_RUN_ID when asking a question.")?;
        let timeout = js_number(&self.timeout);
        if !timeout.is_finite() || timeout <= 0.0 {
            return Err("--timeout must be positive.".into());
        }
        if self.images.len() as u64 > attachments::MAX_QUESTION_IMAGES {
            return Err(format!(
                "At most {} images can be attached to one question.",
                attachments::MAX_QUESTION_IMAGES
            )
            .into());
        }
        let images = self.images.iter().map(|path| upload_image(context, path)).collect::<Result<Vec<_>, _>>()?;
        // Images on consecutive lines form one paragraph, which the UI shows as a gallery.
        let text = if images.is_empty() { self.text } else { format!("{}\n\n{}", self.text, images.join("\n")) };
        let kind = if self.approval { "approval" } else { "question" };
        let path = format!("/api/runs/{}/questions", segment(&run));
        let mut value = context.client.request(Method::Post, &path, Some(&json!({ "text": text, "kind": kind })))?;
        let question = match value.get_mut("question").filter(|question| !question.is_null()) {
            Some(question) => question.take(),
            None => value,
        };
        if self.no_wait {
            return context.print(&question);
        }
        let id = js_string(question.get("id"));
        let end = Instant::now() + Duration::from_secs_f64(timeout.min(1e12));
        let poll = format!("/api/questions/{}?{}=1", segment(&id), runs::QUESTION_POLL_QUERY);
        while Instant::now() < end {
            let current = context.client.request(Method::Get, &poll, None)?;
            if let Some(answer) = current.get("answer").filter(|answer| !answer.is_null()) {
                return context.write(&format!("{}\n", js_string(Some(answer))));
            }
            if truthy(current.get("status")) && current.get("status") != Some(&json!("pending")) {
                return Err(format!(
                    "Question {id} was dismissed: the operator replied in the terminal or with a new instruction."
                )
                .into());
            }
            // Older controllers ignore the poll query. Only they need a second request for the run.
            let state;
            let run_status = match current.get("runStatus") {
                Some(status) => status.as_str(),
                None => {
                    state = context.client.request(Method::Get, &format!("/api/runs/{}", segment(&run)), None)?;
                    state.get("status").and_then(Value::as_str)
                }
            };
            if run_status.is_some_and(|status| runs::ENDED_STATUSES.contains(&status)) {
                return Err(format!("Run {run} ended before the question was answered.").into());
            }
            std::thread::sleep(POLL.min(end.saturating_duration_since(Instant::now())));
        }
        Err(format!("Answer timed out; question {id} remains available in the UI.").into())
    }
}

/// Uploads one local image to the control server and returns it as Markdown for the question text.
fn upload_image(context: &Context, path: &Path) -> Result<String, Error> {
    let shown = path.display();
    let file = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let unreadable = |error: std::io::Error| {
        Error(format!(
            "Cannot read image {shown} ({}).",
            error_code(&error).map_or_else(|| error.to_string(), str::to_owned)
        ))
    };
    if file.is_dir() {
        return Err(unreadable(std::io::ErrorKind::IsADirectory.into()));
    }
    let input = std::fs::File::open(&file).map_err(unreadable)?;
    let size = input.metadata().map_err(unreadable)?.len();
    let too_large = || Error(format!("Image {shown} exceeds {} MiB.", attachments::MAX_IMAGE_BYTES / 1024 / 1024));
    if size > attachments::MAX_IMAGE_BYTES {
        return Err(too_large());
    }
    let name = file.file_name().map(|name| name.to_string_lossy()).unwrap_or_default();
    // Encode directly into one retryable request buffer. Bound the read even if the file grows after metadata().
    let header = format!(r#"{{"name":{},"data":""#, json!(name));
    let mut body = Vec::with_capacity(header.len() + (size as usize).div_ceil(3) * 4 + 2);
    body.extend_from_slice(header.as_bytes());
    let mut encoded = EncoderWriter::new(&mut body, &STANDARD);
    let read = std::io::copy(&mut input.take(attachments::MAX_IMAGE_BYTES + 1), &mut encoded).map_err(unreadable)?;
    if read > attachments::MAX_IMAGE_BYTES {
        return Err(too_large());
    }
    encoded.finish().map_err(unreadable)?;
    drop(encoded);
    body.extend_from_slice(br#""}"#);
    let reply = context.client.open(Method::Post, "/api/attachments", Body::Json(&body))?;
    let image = context.client.value(reply)?;
    // The server recognises the type by content and names the attachment after it.
    let id = js_string(image.get("id"));
    if !attachments::QUESTION_IMAGE_EXTENSIONS.iter().any(|extension| id.ends_with(&format!(".{extension}"))) {
        return Err(format!("{shown} is not a PNG, JPEG, GIF or WebP image.").into());
    }
    Ok(format!("![{}]({})", name.replace(['[', ']'], ""), js_string(image.get("url"))))
}

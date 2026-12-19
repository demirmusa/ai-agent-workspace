//! `aiws control ask`: a question from inside a run, optionally with images, and the wait for its answer.

use crate::{Context, Error, js_string, truthy};
use aiws_client::{Method, error_code, segment};
use aiws_contract::{attachments, runs};
use base64::Engine as _;
use serde_json::{Value, json};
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
        while Instant::now() < end {
            let current = context.client.request(Method::Get, &format!("/api/questions/{}", segment(&id)), None)?;
            if let Some(answer) = current.get("answer").filter(|answer| !answer.is_null()) {
                return context.write(&format!("{}\n", js_string(Some(answer))));
            }
            if truthy(current.get("status")) && current.get("status") != Some(&json!("pending")) {
                return Err(format!(
                    "Question {id} was dismissed: the operator replied in the terminal or with a new instruction."
                )
                .into());
            }
            let state = context.client.request(Method::Get, &format!("/api/runs/{}", segment(&run)), None)?;
            if state.get("status").and_then(Value::as_str).is_some_and(|status| runs::ENDED_STATUSES.contains(&status))
            {
                return Err(format!("Run {run} ended before the question was answered.").into());
            }
            std::thread::sleep(POLL);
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
    let data = std::fs::read(&file).map_err(unreadable)?;
    if data.len() as u64 > attachments::MAX_IMAGE_BYTES {
        return Err(format!("Image {shown} exceeds {} MiB.", attachments::MAX_IMAGE_BYTES / 1024 / 1024).into());
    }
    let name = file.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let body = json!({ "data": base64::engine::general_purpose::STANDARD.encode(&data), "name": name });
    let image = context.client.request(Method::Post, "/api/attachments", Some(&body))?;
    // The server recognises the type by content and names the attachment after it.
    let id = js_string(image.get("id"));
    if !attachments::QUESTION_IMAGE_EXTENSIONS.iter().any(|extension| id.ends_with(&format!(".{extension}"))) {
        return Err(format!("{shown} is not a PNG, JPEG, GIF or WebP image.").into());
    }
    Ok(format!("![{}]({})", name.replace(['[', ']'], ""), js_string(image.get("url"))))
}

/// A number as JavaScript's `Number(text)` reads it (NaN when it is none).
fn js_number(text: &str) -> f64 {
    let text = text.trim();
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return u64::from_str_radix(digits, radix).map_or(f64::NAN, |value| value as f64);
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    // Rust also reads `inf` and `NaN`, which JavaScript does not.
    if !unsigned.starts_with(|char: char| char.is_ascii_digit() || char == '.') {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::js_number;

    #[test]
    fn timeouts_read_as_javascript_numbers() {
        for (text, expected) in
            [("86400", 86400.0), (" 5 ", 5.0), ("1e3", 1000.0), ("0x10", 16.0), ("+2.5", 2.5), (".5", 0.5), ("", 0.0)]
        {
            assert_eq!(js_number(text), expected, "{text}");
        }
        for text in ["abc", "inf", "NaN", "1_000", "5s", "0xg"] {
            assert!(js_number(text).is_nan(), "{text}");
        }
        assert_eq!(js_number("-Infinity"), f64::NEG_INFINITY);
    }
}

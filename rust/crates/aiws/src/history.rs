//! One bounded tail read per changed file. Only lifecycle, title and time candidates
//! go back to the controller. Reading source metadata and deciding scope stay there.
use aiws_contract::inspection::HISTORY_BYTES;
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use std::fs::File;
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;

#[derive(Deserialize)]
struct Source {
    path: PathBuf,
    id: String,
    indexed: bool,
    size: u64,
    #[cfg(unix)]
    device: f64,
    #[cfg(unix)]
    inode: f64,
    #[cfg(windows)]
    created: f64,
}

#[derive(Default, Serialize)]
struct Summary<'a> {
    status: Option<&'static str>,
    timestamps: Vec<String>,
    custom: Vec<String>,
    generated: Vec<String>,
    // The controller's single public text filter decides whether a user row
    // newer than the last definitive status really started a turn.
    users: Vec<&'a RawValue>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Row<'a> {
    #[serde(rename = "type")]
    kind: Value,
    timestamp: Value,
    session_id: Value,
    custom_title: Value,
    ai_title: Value,
    #[serde(rename = "is_error")]
    is_error: Value,
    is_meta: Value,
    is_sidechain: Value,
    subtype: Value,
    #[serde(borrow)]
    message: Option<&'a RawValue>,
    #[serde(borrow)]
    payload: Option<&'a RawValue>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Message<'a> {
    stop_reason: Value,
    #[serde(borrow)]
    content: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Event {
    #[serde(rename = "type")]
    kind: String,
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}

fn event_status(row: &Row<'_>) -> Option<&'static str> {
    match row.kind.as_str()? {
        "turn.completed" => Some("completed"),
        "turn.started" => Some("running"),
        "turn.failed" => Some("failed"),
        "event_msg" if row.payload?.get().starts_with('{') => {
            match serde_json::from_str::<Event>(row.payload?.get()).ok()?.kind.as_str() {
                "task_complete" => Some("completed"),
                "task_started" => Some("running"),
                "error" => Some("failed"),
                "turn_aborted" => Some("interrupted"),
                _ => None,
            }
        }
        _ => None,
    }
}

fn message_status<'a>(row: &Row<'a>, users: &mut Vec<&'a RawValue>) -> Option<&'static str> {
    match row.kind.as_str()? {
        "result" => Some(if truthy(&row.is_error) { "failed" } else { "completed" }),
        "system" if row.subtype == "turn_duration" => Some("completed"),
        "user" | "assistant" if row.message?.get().starts_with('{') => {
            let message: Message = serde_json::from_str(row.message?.get()).ok()?;
            if row.kind == "user" {
                if !truthy(&row.is_meta)
                    && !truthy(&row.is_sidechain)
                    && let Some(content) = message.content
                {
                    users.push(content);
                }
            } else if matches!(message.stop_reason.as_str(), Some("end_turn" | "stop_sequence" | "max_tokens")) {
                return Some("completed");
            }
            None
        }
        _ => None,
    }
}

fn summarize<'a>(source: &Source, text: &'a str) -> Summary<'a> {
    let mut summary = Summary::default();
    // Newest first, including the final row without a newline. Skip a potentially
    // partial first row exactly when the tail starts in the middle of a file.
    let tail = if source.size > HISTORY_BYTES { text.split_once('\n').map_or("", |(_, tail)| tail) } else { text };
    for line in tail.rsplit('\n') {
        if !line.trim_start().starts_with('{') {
            continue;
        }
        let Ok(row) = serde_json::from_str::<Row>(line) else { continue };
        if summary.status.is_none() {
            summary.status = if source.indexed { event_status(&row) } else { message_status(&row, &mut summary.users) };
        }
        if !source.indexed && row.session_id == source.id {
            if row.kind == "custom-title"
                && let Value::String(name) = row.custom_title
            {
                summary.custom.push(name);
            } else if row.kind == "ai-title"
                && let Value::String(name) = row.ai_title
            {
                summary.generated.push(name);
            }
        }
        if let Value::String(time) = row.timestamp
            && summary.timestamps.last() != Some(&time)
        {
            summary.timestamps.push(time);
        }
    }
    summary
}

fn read(source: &Source, buffer: &mut Vec<u8>) -> io::Result<()> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let mut file = options.open(&source.path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() < source.size || !source.matches(&metadata) {
        return Err(io::Error::other("Session source changed"));
    }
    let length = source.size.min(HISTORY_BYTES);
    file.seek(SeekFrom::Start(source.size - length))?;
    buffer.resize(length as usize, 0);
    file.read_exact(buffer)
}

impl Source {
    // The service checked scope and identity before starting this batch. Refuse
    // a file replaced during startup without rejecting appends to an active log.
    fn matches(&self, metadata: &std::fs::Metadata) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            metadata.dev() as f64 == self.device && metadata.ino() as f64 == self.inode
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // Reject junctions and symbolic links. The stable Windows MetadataExt
            // exposes creation time but not the file index.
            metadata.file_attributes() & 0x400 == 0
                && metadata.created().is_ok_and(|time| {
                    time.duration_since(std::time::UNIX_EPOCH)
                        .is_ok_and(|elapsed| (elapsed.as_secs_f64() * 1000.0 - self.created).abs() < 0.01)
                })
        }
    }
}

pub fn run() -> io::Result<()> {
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    let mut buffer = Vec::new();
    for line in io::stdin().lock().lines() {
        let source: Source = serde_json::from_str(&line?)?;
        if read(&source, &mut buffer).is_ok() {
            let text = String::from_utf8_lossy(&buffer);
            serde_json::to_writer(&mut stdout, &summarize(&source, &text))?;
        } else {
            stdout.write_all(b"null")?;
        }
        writeln!(stdout)?;
    }
    stdout.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(indexed: bool) -> Source {
        serde_json::from_value(serde_json::json!({"path":"x", "id":"session", "indexed": indexed, "size":1,
            "device":0, "inode":0, "created":0}))
        .unwrap()
    }

    #[test]
    fn lifecycle_ignores_non_object_and_cut_rows() {
        let mut source = source(true);
        let text = "{\"type\":\"turn.started\"}\n[\"turn.failed\"]\n{";
        assert_eq!(summarize(&source, text).status, Some("running"));
        source.size = HISTORY_BYTES + 1;
        assert_eq!(summarize(&source, text).status, None);
        let rows =
            "\n{\"type\":\"turn.completed\"}\r\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"turn_aborted\"}}";
        assert_eq!(summarize(&source, rows).status, Some("interrupted"));
    }

    #[test]
    fn returns_only_matching_titles_and_newer_user_candidates() {
        let rows = r#"{"type":"user","message":{"content":"irrelevant"}}
{"type":"result","is_error":true,"timestamp":"valid"}
{"type":"user","isSidechain":true,"message":{"content":"private"}}
{"type":"user","message":{"content":"hello"}}
{"type":"custom-title","sessionId":"other","customTitle":"foreign"}
{"type":"ai-title","sessionId":"session","aiTitle":"generated"}
{"type":"custom-title","sessionId":"session","customTitle":"chosen","timestamp":"invalid"}"#;
        let result = summarize(&source(false), rows);
        assert_eq!(result.status, Some("failed"));
        assert_eq!(result.timestamps, ["invalid", "valid"]);
        assert_eq!(result.custom, ["chosen"]);
        assert_eq!(result.generated, ["generated"]);
        assert_eq!(result.users.len(), 1);
        assert_eq!(result.users[0].get(), "\"hello\"");
    }
}

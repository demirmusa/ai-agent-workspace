//! Requests to the control API, as `controlFetch`/`controlRequest` of the TypeScript CLI make them.

use crate::endpoint::{Vars, control_token, replaced_token};
use crate::{Error, error_code};
use aiws_contract::client;
use serde_json::Value;
use std::path::Path;
use std::time::Duration;
use ureq::http::{Request, Uri};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

/// A reply whose body is read as a stream.
pub type Reply = ureq::http::Response<ureq::Body>;

/// What a request sends.
pub enum Body<'b> {
    Empty,
    /// JSON text.
    Json(&'b [u8]),
    /// A file, streamed from disk with its length as the content length.
    File {
        path: &'b Path,
        content_type: &'b str,
    },
}

/// The methods the worker commands use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
    Patch,
}

impl Method {
    fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Patch => "PATCH",
        }
    }
}

/// The control API of one service, reached with the credential of the environment.
pub struct Client<'a> {
    base: String,
    vars: Vars<'a>,
    agent: ureq::Agent,
}

impl<'a> Client<'a> {
    /// A client of `base` (the resolved control URL). Each request takes at most `requestTimeoutMs`, reading the
    /// reply included.
    pub fn new(base: String, vars: Vars<'a>) -> Self {
        Self::with_timeout(base, vars, Duration::from_millis(client::REQUEST_TIMEOUT_MS))
    }

    pub fn with_timeout(base: String, vars: Vars<'a>, timeout: Duration) -> Self {
        let agent = ureq::Agent::config_builder()
            // Error replies carry the API's message; they are read, not turned into transport errors.
            .http_status_as_error(false)
            .timeout_global(Some(timeout))
            // Like Node's fetch: no proxy from the environment, no compressed replies asked for.
            .proxy(None)
            .accept_encoding("")
            .tls_config(tls_config())
            .build()
            .new_agent();
        Self { base, vars, agent }
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    /// A client of the same service with another time limit per request (a transfer's `--timeout`).
    pub fn with_time_limit(&self, timeout: Duration) -> Client<'a> {
        Self::with_timeout(self.base.clone(), self.vars, timeout)
    }

    /// One JSON request: the reply's JSON (null when empty), or its text when it is not JSON. A reply other than 2xx
    /// becomes the API's message.
    pub fn request(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value, Error> {
        let body = body.map(|value| serde_json::to_vec(value).map_err(|error| Error(error.to_string()))).transpose()?;
        let reply = self.open(method, path, body.as_deref().map_or(Body::Empty, Body::Json))?;
        self.value(reply)
    }

    /// A reply [`Client::open`] returned, read whole: its JSON (null when empty), or its text when it is not JSON.
    pub fn value(&self, mut reply: Reply) -> Result<Value, Error> {
        Ok(parse(&self.text(&mut reply)?))
    }

    /// One request whose reply is read as a stream: the 2xx reply, or the API's message. A token read from
    /// `AIWS_CONTROL_TOKEN_FILE` that is refused is tried once more with the token the file gets next; a file body is
    /// then sent again from its start.
    pub fn open(&self, method: Method, path: &str, body: Body) -> Result<Reply, Error> {
        let url = self.url(path)?;
        let mut token = control_token(self.vars)?;
        let mut refreshed = false;
        loop {
            let mut reply = self.send(method, &url, token.as_deref(), &body)?;
            let status = reply.status().as_u16();
            if (200..300).contains(&status) {
                return Ok(reply);
            }
            // One refresh per request: a service that refuses the next token too is not asked again.
            if status == 401
                && !refreshed
                && let Some(next) = token.as_deref().and_then(|previous| replaced_token(previous, self.vars))
            {
                refreshed = true;
                token = Some(next);
                continue;
            }
            return Err(api_error(status, &self.text(&mut reply)?));
        }
    }

    /// The absolute URL of an API path: it replaces the path of the base URL, as `new URL(path, base)` does.
    fn url(&self, path: &str) -> Result<String, Error> {
        let uri: Uri = self.base.parse().map_err(|_| Error::from("Invalid URL"))?;
        match (uri.scheme_str(), uri.authority()) {
            (Some(scheme), Some(authority)) => Ok(format!("{scheme}://{authority}{path}")),
            _ => Err("Invalid URL".into()),
        }
    }

    fn send(&self, method: Method, url: &str, token: Option<&str>, body: &Body) -> Result<Reply, Error> {
        let mut request = Request::builder().method(method.as_str()).uri(url).header(client::HEADER, "cli");
        if let Some(token) = token {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let invalid = |error: ureq::http::Error| Error(error.to_string());
        let result = match body {
            Body::Empty => self.agent.run(request.body(()).map_err(invalid)?),
            Body::Json(text) => {
                let request = request.header("content-type", "application/json").body(*text);
                self.agent.run(request.map_err(invalid)?)
            }
            Body::File { path, content_type } => {
                // Opened for each attempt, so a repeated request sends the whole file; its length is the content length.
                let file = std::fs::File::open(path)
                    .map_err(|error| Error(format!("Cannot read {}: {error}", path.display())))?;
                // The service answers a refused upload (too large, wrong token) before the body is sent, so its answer
                // is read instead of a connection it closed while the file was still going out.
                let request = request.header("content-type", *content_type).header("expect", "100-continue");
                self.agent.run(request.body(file).map_err(invalid)?)
            }
        };
        result.map_err(|error| self.unreachable(&error))
    }

    /// The whole reply as text.
    fn text(&self, reply: &mut Reply) -> Result<String, Error> {
        let bytes =
            reply.body_mut().with_config().limit(u64::MAX).read_to_vec().map_err(|error| self.unreachable(&error))?;
        Ok(String::from_utf8(bytes).unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()))
    }

    /// A reply body that broke off while it was read (`Reply::into_body().into_reader()`): the connection closed
    /// before its declared length, or the request's time limit ran out.
    pub fn broken_off(&self, error: &std::io::Error) -> Error {
        let reason = match error.kind() {
            std::io::ErrorKind::TimedOut => "timed out".to_owned(),
            _ => error_code(error).map_or_else(|| error.to_string(), str::to_owned),
        };
        Error(format!("The connection to the AIWS control server at {} broke off ({reason}).", self.base))
    }

    fn unreachable(&self, error: &ureq::Error) -> Error {
        let reason = match error {
            ureq::Error::BadUri(_) | ureq::Error::Http(_) => return "Invalid URL".into(),
            ureq::Error::Timeout(_) => "timed out".to_owned(),
            ureq::Error::HostNotFound => "ENOTFOUND".to_owned(),
            ureq::Error::Io(io) if io.kind() == std::io::ErrorKind::TimedOut => "timed out".to_owned(),
            ureq::Error::Io(io) if host_not_found(io) => "ENOTFOUND".to_owned(),
            ureq::Error::Io(io) => error_code(io).map_or_else(|| io.to_string(), str::to_owned),
            other => other.to_string(),
        };
        Error(format!(
            "Cannot reach the AIWS control server at {} ({reason}). Open the desktop app or run \"aiws control serve\", or set its address with --url or AIWS_CONTROL_URL.",
            self.base
        ))
    }
}

/// Whether the name of the service's host did not resolve (Node.js: `ENOTFOUND`). The resolver's error has no kind of
/// its own: Windows reports WSAHOST_NOT_FOUND or WSANO_DATA, getaddrinfo elsewhere a lookup failure.
fn host_not_found(error: &std::io::Error) -> bool {
    if cfg!(windows) {
        matches!(error.raw_os_error(), Some(11001 | 11004))
    } else {
        error.raw_os_error().is_none() && error.to_string().starts_with("failed to lookup address information")
    }
}

/// The reply as JSON, its text when it is not JSON, null when it is empty.
fn parse(text: &str) -> Value {
    if text.is_empty() {
        return Value::Null;
    }
    serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned()))
}

/// The API's `{error}` message, else the status and the start of the body.
fn api_error(status: u16, text: &str) -> Error {
    if let Some(message) = parse(text).get("error").and_then(Value::as_str) {
        return Error(message.to_owned());
    }
    let limit = usize::try_from(client::MAX_ERROR_TEXT).unwrap_or(usize::MAX);
    Error(format!("Control API {status}: {}", text.chars().take(limit).collect::<String>()))
}

/// TLS with the operating system's trust store: SChannel on Windows, rustls with ring elsewhere.
#[cfg(windows)]
fn tls_config() -> TlsConfig {
    TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build()
}

/// rustls 0.23.48 deprecated its ring provider because it lacks post-quantum key exchange, which only the aws-lc
/// provider has; aws-lc stays out (it needs a C compiler and CMake, see AGENTS.md "Rust").
#[cfg(not(windows))]
#[allow(deprecated)]
fn tls_config() -> TlsConfig {
    TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::PlatformVerifier)
        .unversioned_rustls_crypto_provider(std::sync::Arc::new(rustls::crypto::ring::default_provider()))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A request as the stand-in server saw it.
    #[derive(Debug)]
    struct Seen {
        line: String,
        headers: Vec<(String, String)>,
        body: String,
    }

    /// Serves one canned reply per connection, in order, and reports each request.
    fn serve(replies: Vec<(u16, &'static str)>) -> (String, mpsc::Receiver<Seen>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (sender, receiver) = mpsc::channel();
        std::thread::spawn(move || {
            for (status, body) in replies {
                let (stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let mut headers = Vec::new();
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    let header = header.trim_end();
                    if header.is_empty() {
                        break;
                    }
                    let (name, value) = header.split_once(':').unwrap();
                    headers.push((name.to_ascii_lowercase(), value.trim().to_owned()));
                }
                let length = headers
                    .iter()
                    .find(|(name, _)| name == "content-length")
                    .map_or(0, |(_, value)| value.parse().unwrap());
                // Leave to send the body, as the service gives it to an upload it accepts.
                if headers.iter().any(|(name, value)| name == "expect" && value == "100-continue") {
                    write!(&stream, "HTTP/1.1 100 Continue\r\n\r\n").unwrap();
                }
                let mut content = vec![0; length];
                reader.read_exact(&mut content).unwrap();
                sender
                    .send(Seen { line: line.trim_end().to_owned(), headers, body: String::from_utf8(content).unwrap() })
                    .unwrap();
                let mut stream = stream;
                write!(
                    stream,
                    "HTTP/1.1 {status} X\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        (base, receiver)
    }

    fn no_vars(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn sends_json_with_the_client_header_and_the_bearer_token() {
        let (base, seen) = serve(vec![(200, r#"{"id":"q_1","ü":"ğ"}"#)]);
        let vars = |name: &str| (name == "AIWS_CONTROL_TOKEN").then(|| "secret".to_owned());
        let client = Client::new(format!("{base}/ignored/prefix"), &vars);
        let reply =
            client.request(Method::Post, "/api/runs/run_a/questions", Some(&serde_json::json!({"text": "Hi ü"})));
        assert_eq!(reply, Ok(serde_json::json!({"id": "q_1", "ü": "ğ"})));
        let request = seen.recv().unwrap();
        assert_eq!(request.line, "POST /api/runs/run_a/questions HTTP/1.1");
        let header = |name: &str| request.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone());
        assert_eq!(header("x-aiws-client").as_deref(), Some("cli"));
        assert_eq!(header("authorization").as_deref(), Some("Bearer secret"));
        assert_eq!(header("content-type").as_deref(), Some("application/json"));
        assert_eq!(request.body, r#"{"text":"Hi ü"}"#);
    }

    #[test]
    fn sends_the_file_to_a_server_that_never_gives_leave() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                if line.trim_end().is_empty() {
                    break;
                }
            }
            let mut content = vec![0; length];
            reader.read_exact(&mut content).unwrap();
            write!(&stream, "HTTP/1.1 200 OK\r\nconnection: close\r\ncontent-length: 2\r\n\r\n{{}}").unwrap();
            content
        });
        let upload = std::env::temp_dir().join(format!("aiws-client-leave-{}", std::process::id()));
        std::fs::write(&upload, "bundle bytes").unwrap();
        let body = Body::File { path: &upload, content_type: "application/x-git-bundle" };
        let no_vars = |_: &str| None;
        let started = std::time::Instant::now();
        let reply = Client::new(base, &no_vars).open(Method::Post, "/upload", body).unwrap();
        assert_eq!(reply.status().as_u16(), 200);
        assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
        assert_eq!(server.join().unwrap(), b"bundle bytes");
        let _ = std::fs::remove_file(upload);
    }

    #[test]
    fn streams_a_file_and_replaces_a_refused_token_from_the_file_once_per_request() {
        let folder = std::env::temp_dir().join(format!("aiws-client-once-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(&folder).unwrap();
        let (file, upload) = (folder.join("token"), folder.join("result.bundle"));
        std::fs::write(&file, "aiws_run_old").unwrap();
        std::fs::write(&upload, "bundle bytes").unwrap();
        let path = file.to_str().unwrap().to_owned();
        let vars = move |name: &str| (name == "AIWS_CONTROL_TOKEN_FILE").then(|| path.clone());
        let refused = r#"{"error":"Unauthorized"}"#;
        let (base, seen) = serve(vec![(401, refused), (401, refused), (200, "{}")]);
        let writer = std::thread::spawn({
            let file = file.clone();
            move || {
                std::thread::sleep(Duration::from_millis(200));
                std::fs::write(&file, "aiws_run_new").unwrap();
                std::thread::sleep(Duration::from_millis(1500));
                std::fs::write(&file, "aiws_run_newer").unwrap();
            }
        });
        let body = Body::File { path: &upload, content_type: "application/x-git-bundle" };
        let result = Client::new(base, &vars).open(Method::Post, "/api/runs/run_a/workspace/result", body);
        assert_eq!(result.err(), Some(Error::from("Unauthorized")));
        for token in ["aiws_run_old", "aiws_run_new"] {
            let request = seen.recv().unwrap();
            let header =
                |name: &str| request.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.clone());
            assert_eq!(header("authorization"), Some(format!("Bearer {token}")));
            assert_eq!(header("content-type").as_deref(), Some("application/x-git-bundle"));
            assert_eq!(header("content-length").as_deref(), Some("12"));
            assert_eq!(header("expect").as_deref(), Some("100-continue"));
            assert_eq!(request.body, "bundle bytes");
        }
        writer.join().unwrap();
        // The third token was not tried.
        assert!(seen.recv_timeout(Duration::from_millis(1200)).is_err());
        let _ = std::fs::remove_dir_all(folder);
    }

    #[test]
    fn maps_api_errors_and_plain_replies() {
        let long = Box::leak("x".repeat(3000).into_boxed_str());
        let (base, _seen) =
            serve(vec![(409, r#"{"error":"Task already running"}"#), (502, long), (200, "plain"), (200, "")]);
        let client = Client::new(base, &no_vars);
        assert_eq!(client.request(Method::Get, "/a", None), Err(Error::from("Task already running")));
        assert_eq!(
            client.request(Method::Get, "/a", None),
            Err(Error(format!("Control API 502: {}", "x".repeat(2000))))
        );
        assert_eq!(client.request(Method::Get, "/a", None), Ok(Value::String("plain".into())));
        assert_eq!(client.request(Method::Get, "/a", None), Ok(Value::Null));
    }

    #[test]
    fn names_the_address_it_cannot_reach() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");
        let error = Client::new(base.clone(), &no_vars).request(Method::Get, "/api/state", None).unwrap_err();
        assert_eq!(
            error.0,
            format!(
                "Cannot reach the AIWS control server at {base} (ECONNREFUSED). Open the desktop app or run \"aiws control serve\", or set its address with --url or AIWS_CONTROL_URL."
            )
        );
        let unknown =
            Client::new("http://no-such-host.invalid".into(), &no_vars).request(Method::Get, "/", None).unwrap_err();
        assert!(
            unknown.0.starts_with("Cannot reach the AIWS control server at http://no-such-host.invalid (ENOTFOUND)."),
            "{unknown}"
        );
        let error = Client::new("not a url".into(), &no_vars).request(Method::Get, "/api/state", None).unwrap_err();
        assert_eq!(error.0, "Invalid URL");
    }

    #[test]
    fn a_slow_reply_times_out() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hold = std::thread::spawn(move || {
            let connection = listener.accept();
            std::thread::sleep(Duration::from_millis(500));
            drop(connection);
        });
        let client = Client::with_timeout(base.clone(), &no_vars, Duration::from_millis(100));
        let error = client.request(Method::Get, "/api/state", None).unwrap_err();
        assert!(
            error.0.starts_with(&format!("Cannot reach the AIWS control server at {base} (timed out).")),
            "{error}"
        );
        hold.join().unwrap();
    }
}

//! The separate UI server (`aiws control ui`): serves the control UI's files and forwards everything of the control
//! service (its API, WebSockets, sign-in pages and plugin files) to the controller, so the browser talks to one origin
//! and tokens, cookies and streams work as with the combined service. It keeps no state and opens no data directory;
//! it can be started, stopped and scaled while the controller keeps running.
//!
//! One thread handles connections (a tokio current-thread runtime with hyper). A blocking task handles static files
//! so a slow filesystem or first gzip can never hold up API, health, event or WebSocket traffic.

mod assets;
mod proxy;
mod request;

use aiws_client::Error;
use aiws_contract::{control_endpoint, http, static_assets, ui_server};
use bytes::Bytes;
use clap::Args;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Empty, Full};
use hyper::body::Incoming;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderName, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The listen address, port and controller of `aiws control ui`, when the options do not name them.
const HOST_ENV: &str = "AIWS_UI_HOST";
const PORT_ENV: &str = "AIWS_UI_PORT";
const CONTROLLER_ENV: &str = "AIWS_UI_CONTROLLER_URL";
/// How long the browser may take to send a request's head, as Node.js's `headersTimeout`.
const HEADERS_TIMEOUT: Duration = Duration::from_secs(60);

/// Start the web UI alone: it serves the UI and forwards the API to a running control service (aiws control serve
/// --no-ui).
#[derive(Args)]
pub struct Ui {
    /// control service the UI forwards to (default: AIWS_UI_CONTROLLER_URL, else http://127.0.0.1:4317)
    #[arg(long, value_name = "url")]
    controller: Option<String>,
    /// listen address (default: AIWS_UI_HOST, else 127.0.0.1)
    #[arg(long, value_name = "host")]
    host: Option<String>,
    /// listen port (default: AIWS_UI_PORT, else 4318)
    #[arg(long, value_name = "port")]
    port: Option<String>,
    /// how long a new connection to the controller may take
    #[arg(long, hide = true, value_name = "ms")]
    connect_timeout_ms: Option<u64>,
    /// how long a confirmed credential check holds
    #[arg(long, hide = true, value_name = "ms")]
    credential_check_ms: Option<u64>,
    /// the package whose UI is served (default: the package this binary belongs to)
    #[arg(long, hide = true, value_name = "path")]
    root: Option<PathBuf>,
}

/// The body of every reply: the UI's files and errors in memory, the controller's replies streamed.
type Body = BoxBody<Bytes, hyper::Error>;

/// A request answered with an error: its status and the message of the `{error}` reply.
#[derive(Debug)]
pub(crate) struct Failure(pub StatusCode, pub String);

fn empty() -> Body {
    Empty::new().map_err(|never| match never {}).boxed()
}

fn full(bytes: Bytes) -> Body {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

/// A JSON reply that is never cached.
fn json(status: StatusCode, value: &serde_json::Value, extra: &[(HeaderName, HeaderValue)]) -> Response<Body> {
    let mut response = Response::new(full(Bytes::from(value.to_string())));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    for (name, value) in extra {
        headers.insert(name.clone(), value.clone());
    }
    response
}

fn json_error(failure: &Failure, extra: &[(HeaderName, HeaderValue)]) -> Response<Body> {
    json(failure.0, &serde_json::json!({ "error": failure.1 }), extra)
}

/// A request the server drops without an answer (a WebSocket it does not forward).
#[derive(Debug)]
struct Dropped;

impl std::fmt::Display for Dropped {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("request dropped")
    }
}

impl std::error::Error for Dropped {}

impl Ui {
    /// Runs the server until Ctrl+C or SIGTERM. `package` is the package this binary belongs to, whose `control-ui`,
    /// `dist/ui-bundle` and `node_modules` it serves.
    pub fn run(self, package: Result<PathBuf, String>) -> Result<(), Error> {
        let var = |name: &str| std::env::var(name).ok();
        let host = self.host.or_else(|| var(HOST_ENV)).unwrap_or_else(|| "127.0.0.1".to_owned());
        let port = self.port.or_else(|| var(PORT_ENV)).unwrap_or_else(|| control_endpoint::DEFAULT_UI_PORT.to_string());
        let port = parse_port(&port).ok_or_else(|| Error::from("Invalid UI server port."))?;
        let secret =
            var(http::proxy_secret::ENV).map(|secret| secret.trim().to_owned()).filter(|secret| !secret.is_empty());
        if let Some(secret) = &secret
            && secret.chars().count() < http::proxy_secret::MIN_LENGTH as usize
        {
            return Err(Error(format!(
                "{} must be at least {} characters long.",
                http::proxy_secret::ENV,
                http::proxy_secret::MIN_LENGTH
            )));
        }
        let trusted = request::TrustedProxies::parse(&var(http::TRUSTED_PROXIES_ENV).unwrap_or_default())?;
        let controller =
            self.controller.or_else(|| var(CONTROLLER_ENV)).unwrap_or_else(aiws_client::default_control_url);
        let connect_timeout = self.connect_timeout_ms.map_or(proxy::CONNECT_TIMEOUT, Duration::from_millis);
        let proxy = proxy::Proxy::new(&controller, secret, connect_timeout)?;
        let network = !http::LOOPBACK_HOSTS.contains(&host.as_str());
        let check = self.credential_check_ms.unwrap_or(ui_server::CREDENTIAL_CHECK_MS);
        let credential = (network && proxy.is_local()).then(|| CredentialCheck::new(Duration::from_millis(check)));
        let warnings = warnings(network, &proxy);
        let package = self.root.map_or(package, Ok)?;
        let ui = package.join("control-ui");
        if !ui.is_dir() {
            return Err(Error(format!(
                "The control UI was not found at {}; the aiws binary serves the UI of the package it belongs to.",
                ui.display()
            )));
        }
        let bundle = var(static_assets::BUNDLE_ENV).as_deref() != Some("off");
        let server = Arc::new(Server {
            guard: request::HostGuard::new(&host, &var(http::ALLOWED_HOSTS_ENV).unwrap_or_default()),
            trusted,
            assets: Arc::new(tokio::sync::Mutex::new(assets::Assets::new(&package, bundle))),
            proxy,
            credential,
        });
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()
            .map_err(|error| Error(error.to_string()))?;
        runtime.block_on(server.serve(&host, port, &warnings))
    }
}

/// A port as `Number(text)` reads it: a whole number from 0 to 65535 (an empty value is 0).
fn parse_port(text: &str) -> Option<u16> {
    let text = text.trim();
    if text.is_empty() {
        return Some(0);
    }
    text.parse().ok()
}

/// What the operator should fix at start, such as a missing proxy secret.
fn warnings(network: bool, proxy: &proxy::Proxy) -> Vec<String> {
    if !network || proxy.has_secret() {
        return Vec::new();
    }
    let env = http::proxy_secret::ENV;
    let mut warnings = vec![format!(
        "Without {env} the controller sees every browser of this UI server as one client: wrong access keys from one browser lock out the others. Give the UI server and the controller the same {env} (at least {} characters).",
        http::proxy_secret::MIN_LENGTH
    )];
    if proxy.is_local() {
        warnings.push(format!(
            "The controller at {} listens on loopback and accepts only its own host names; without {env} it refuses (403 Unexpected Host header) the name people open this UI at unless that name is in the controller's {}.",
            proxy.origin(),
            http::ALLOWED_HOSTS_ENV
        ));
    }
    warnings
}

/// A UI listening beyond loopback in front of a controller on this computer's loopback would hand the network whatever
/// the controller grants a local request: without a control token or sign-in that is everything. So the controller must
/// require a credential. It is asked at start and, since it may be restarted without one, again before forwarding once
/// the last confirmed answer is older than `credentialCheckMs` (one question at a time; a refusal is asked again next
/// time).
struct CredentialCheck {
    every: Duration,
    confirmed: tokio::sync::Mutex<Option<Instant>>,
}

impl CredentialCheck {
    fn new(every: Duration) -> Self {
        Self { every, confirmed: tokio::sync::Mutex::new(None) }
    }

    async fn check(&self, proxy: &proxy::Proxy) -> Result<(), Failure> {
        let mut confirmed = self.confirmed.lock().await;
        if confirmed.is_some_and(|at| at.elapsed() < self.every) {
            return Ok(());
        }
        proxy.require_credential().await?;
        *confirmed = Some(Instant::now());
        Ok(())
    }
}

struct Server {
    guard: request::HostGuard,
    trusted: request::TrustedProxies,
    assets: Arc<tokio::sync::Mutex<assets::Assets>>,
    proxy: proxy::Proxy,
    credential: Option<CredentialCheck>,
}

impl Server {
    async fn serve(self: Arc<Self>, host: &str, port: u16, warnings: &[String]) -> Result<(), Error> {
        if let Some(credential) = &self.credential {
            credential.check(&self.proxy).await.map_err(|failure| Error(failure.1))?;
        }
        let listener =
            tokio::net::TcpListener::bind((host, port)).await.map_err(|error| listen_error(&error, host, port))?;
        let port = listener.local_addr().map_err(|error| Error(error.to_string()))?.port();
        let shown = if host == "0.0.0.0" {
            "127.0.0.1".to_owned()
        } else if host.contains(':') {
            format!("[{host}]")
        } else {
            host.to_owned()
        };
        for warning in warnings {
            eprintln!("Warning: {warning}");
        }
        println!("AI Agent Workspace UI: http://{shown}:{port} (controller: {})", self.proxy.origin());
        let shutdown = shutdown();
        tokio::pin!(shutdown);
        loop {
            let accepted = tokio::select! {
                accepted = listener.accept() => accepted,
                () = &mut shutdown => return Ok(()),
            };
            let Ok((stream, peer)) = accepted else {
                // Out of file descriptors or a connection reset before it was accepted: try again shortly.
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            };
            let server = Arc::clone(&self);
            tokio::spawn(async move {
                let service = service_fn(move |request| Arc::clone(&server).handle(peer.ip(), request));
                let connection = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(HEADERS_TIMEOUT)
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades();
                let _ = connection.await;
            });
        }
    }

    async fn handle(self: Arc<Self>, peer: IpAddr, request: Request<Incoming>) -> Result<Response<Body>, Dropped> {
        let authority = request.uri().authority().map(|authority| authority.as_str().to_owned());
        let allowed = self.guard.allows(&request::request_host(authority.as_deref(), request.headers()));
        let path = request::request_path(request.uri().path());
        let client = || request::client_address(&peer.to_string(), request.headers(), &self.trusted);
        if request::is_upgrade(request.headers()) {
            // Only the API has WebSockets (the voice relay); the controller judges the rest of the request itself.
            if !allowed || !path.is_some_and(|path| path.starts_with("/api/")) {
                return Err(Dropped);
            }
            if let Some(credential) = &self.credential {
                credential.check(&self.proxy).await.map_err(|_| Dropped)?;
            }
            let client = client();
            return Ok(self.proxy.upgrade(request, &client).await);
        }
        if !allowed {
            return Ok(json_error(&Failure(StatusCode::FORBIDDEN, "Unexpected Host header.".into()), &[]));
        }
        let Some(path) = path else {
            return Ok(json_error(&Failure(StatusCode::BAD_REQUEST, "Invalid request path.".into()), &[]));
        };
        // The controller's replies carry its own security headers.
        if request::is_service_path(&path) {
            if let Some(credential) = &self.credential
                && let Err(failure) = credential.check(&self.proxy).await
            {
                return Ok(json_error(&failure, &[]));
            }
            let client = client();
            return Ok(self.proxy.forward(request, &client).await);
        }
        let mut response = if path == ui_server::HEALTH_PATH {
            let health = serde_json::json!({ "ok": true, "service": "aiws-ui", "controller": self.proxy.origin() });
            json(StatusCode::OK, &health, &[])
        } else {
            let versioned = request
                .uri()
                .query()
                .is_some_and(|query| query.split('&').any(|pair| pair.split('=').next() == Some("v")));
            // Wait asynchronously for the one asset reader. A burst of cold requests shares its cache and
            // cannot occupy the blocking pool (also needed by DNS) or inflate many large assets at once.
            let (parts, _) = request.into_parts();
            let assets = Arc::clone(&self.assets).lock_owned().await;
            match tokio::task::spawn_blocking(move || assets.serve(&parts.method, &parts.headers, &path, versioned))
                .await
            {
                Ok(Ok(response)) => response.map(full),
                Ok(Err(failure)) => json_error(&failure, &[]),
                Err(_) => return Err(Dropped),
            }
        };
        for (name, value) in http::SECURITY_HEADERS {
            response.headers_mut().insert(*name, HeaderValue::from_static(value));
        }
        Ok(response)
    }
}

/// A listen failure as Node.js words it (`listen EADDRINUSE: address already in use 127.0.0.1:4318`).
fn listen_error(error: &std::io::Error, host: &str, port: u16) -> Error {
    let text = match error.kind() {
        std::io::ErrorKind::AddrInUse => "EADDRINUSE: address already in use",
        std::io::ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL: address not available",
        std::io::ErrorKind::PermissionDenied => "EACCES: permission denied",
        _ => return Error(format!("listen {host}:{port}: {error}")),
    };
    Error(format!("listen {text} {host}:{port}"))
}

/// Resolves on Ctrl+C, or SIGTERM where there are signals: the server then stops, ending its event streams and
/// WebSockets with the process.
async fn shutdown() {
    #[cfg(unix)]
    {
        let terminate = async {
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(mut signal) => {
                    signal.recv().await;
                }
                Err(_) => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            () = terminate => {}
        }
    }
    #[cfg(not(unix))]
    {
        if tokio::signal::ctrl_c().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ports_read_like_number() {
        assert_eq!(parse_port("4318"), Some(4318));
        assert_eq!(parse_port(" 0 "), Some(0));
        assert_eq!(parse_port(""), Some(0));
        assert_eq!(parse_port("65536"), None);
        assert_eq!(parse_port("-1"), None);
        assert_eq!(parse_port("x"), None);
    }

    #[test]
    fn listen_errors_read_like_node() {
        let error = std::io::Error::from(std::io::ErrorKind::AddrInUse);
        assert_eq!(
            listen_error(&error, "127.0.0.1", 4318).0,
            "listen EADDRINUSE: address already in use 127.0.0.1:4318"
        );
    }

    #[test]
    fn a_missing_ui_folder_is_named() {
        let folder = std::env::temp_dir().join(format!("aiws-ui-empty-{}", std::process::id()));
        let ui = Ui {
            controller: None,
            host: None,
            port: Some("0".into()),
            connect_timeout_ms: None,
            credential_check_ms: None,
            root: Some(folder.clone()),
        };
        let error = ui.run(Err("unused".into())).unwrap_err();
        assert!(error.0.starts_with("The control UI was not found at "), "{error}");
    }
}

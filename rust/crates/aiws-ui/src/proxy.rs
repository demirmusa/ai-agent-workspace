//! Forwards the control service's paths to the controller, so the browser sees one origin: the UI's files and the
//! service's API, sign-in pages, plugin files and WebSockets at the same address. Bodies and replies are streamed as
//! they come (uploads, downloads, the event stream). The Host header, cookies and the Authorization header pass
//! unchanged, so the service's own Host, Origin, session and CSRF checks judge the browser's request. Forwarding headers
//! the client sent are dropped and `X-Forwarded-For` names the client this server resolved, with the shared proxy
//! secret that lets the service believe it.

use crate::{Body, Failure, empty, json_error};
use aiws_contract::{http, ui_server};
use http_body_util::BodyExt as _;
use hyper::body::Incoming;
use hyper::header::{CONNECTION, HeaderMap, HeaderName, HeaderValue, UPGRADE};
use hyper::{Request, Response, StatusCode, Uri};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use std::error::Error as _;
use std::time::Duration;

#[cfg(windows)]
type Connector = hyper_tls::HttpsConnector<HttpConnector>;
#[cfg(not(windows))]
type Connector = hyper_rustls::HttpsConnector<HttpConnector>;

/// The controller: its origin and a client that keeps connections to it open.
pub struct Proxy {
    /// `scheme://authority`, as people see it in messages (the origin of the URL).
    origin: String,
    /// The host name without IPv6 brackets.
    host: String,
    secret: Option<HeaderValue>,
    connect_timeout: Duration,
    client: Client<Connector, Body>,
}

impl Proxy {
    /// `url` must be an http or https origin without path or credentials.
    pub fn new(url: &str, secret: Option<String>, connect_timeout: Duration) -> Result<Self, String> {
        let uri: Uri = url.parse().map_err(|_| format!("The controller URL is not valid: {url}"))?;
        let not_an_origin = || {
            format!(
                "The controller URL must be an http or https origin without path or credentials, such as {}, not {url}",
                aiws_client::default_control_url()
            )
        };
        let (Some(scheme), Some(authority)) = (uri.scheme_str(), uri.authority()) else { return Err(not_an_origin()) };
        let scheme = scheme.to_ascii_lowercase();
        if !matches!(scheme.as_str(), "http" | "https")
            || authority.as_str().contains('@')
            || authority.host().is_empty()
            || uri.path() != "/"
            || uri.query().is_some()
        {
            return Err(not_an_origin());
        }
        let host = authority.host().to_ascii_lowercase();
        let default_port = if scheme == "https" { 443 } else { 80 };
        let origin = match authority.port_u16() {
            Some(port) if port != default_port => format!("{scheme}://{host}:{port}"),
            _ => format!("{scheme}://{host}"),
        };
        let secret = secret.map(|secret| HeaderValue::from_str(&secret)).transpose();
        let secret = secret.map_err(|_| format!("{} must be text without line breaks.", http::proxy_secret::ENV))?;
        let mut connector = HttpConnector::new();
        // Only connecting is timed: an open connection may stay quiet as long as it likes (the event stream, the voice
        // WebSocket, a long API call).
        connector.set_connect_timeout(Some(connect_timeout));
        connector.enforce_http(false);
        // Keep a small warm pool after a burst. The pool's idle timeout needs a timer; neither limit
        // applies to active requests such as event streams.
        let client = Client::builder(TokioExecutor::new())
            .pool_timer(TokioTimer::new())
            .pool_max_idle_per_host(8)
            .build(tls(connector));
        let host = host.trim_start_matches('[').trim_end_matches(']').to_owned();
        Ok(Self { origin, host, secret, connect_timeout, client })
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn has_secret(&self) -> bool {
        self.secret.is_some()
    }

    /// Whether the controller listens on this computer's loopback.
    pub fn is_local(&self) -> bool {
        http::LOOPBACK_HOSTS.contains(&self.host.as_str())
    }

    /// The request as the controller gets it: the browser's headers without the hop-by-hop ones, the forwarding
    /// headers and a proxy secret it sent, plus the client this server resolved and the real secret.
    fn upstream(
        &self,
        parts: &hyper::http::request::Parts,
        client: &str,
        body: Body,
    ) -> Result<Request<Body>, Failure> {
        let target = parts.uri.path_and_query().map_or("/", |path| path.as_str());
        let uri: Uri = format!("{}{target}", self.origin).parse().map_err(|_| bad_target())?;
        let mut headers = passed(&parts.headers);
        for name in http::FORWARDING_HEADERS {
            headers.remove(*name);
        }
        headers.remove(http::proxy_secret::HEADER);
        let client = HeaderValue::from_str(client).map_err(|_| bad_target())?;
        headers.insert(HeaderName::from_static("x-forwarded-for"), client);
        if let Some(secret) = &self.secret {
            headers.insert(HeaderName::from_static(http::proxy_secret::HEADER), secret.clone());
        }
        let mut request =
            Request::builder().method(parts.method.clone()).uri(uri).body(body).map_err(|_| bad_target())?;
        *request.headers_mut() = headers;
        Ok(request)
    }

    /// Forwards one HTTP request and streams the reply back; a controller that cannot be reached is a 502 with a clear
    /// message. When the browser goes away, the reply it was waiting for is dropped, which ends the request upstream
    /// (an event stream ends only so).
    pub async fn forward(&self, request: Request<Incoming>, client: &str) -> Response<Body> {
        let (parts, body) = request.into_parts();
        let upstream = match self.upstream(&parts, client, body.boxed()) {
            Ok(upstream) => upstream,
            Err(failure) => return json_error(&failure, &[]),
        };
        match self.client.request(upstream).await {
            Ok(reply) => {
                let (parts, body) = reply.into_parts();
                let mut response = Response::new(body.boxed());
                *response.status_mut() = parts.status;
                *response.headers_mut() = passed(&parts.headers);
                response
            }
            Err(error) => json_error(&Failure(StatusCode::BAD_GATEWAY, self.unreachable(&error)), &[]),
        }
    }

    /// Forwards a WebSocket upgrade (the voice relay). The controller's 101 joins the two connections; any other answer
    /// (401, 429 with Retry-After) is passed to the browser as it is, and the connection ends with it.
    pub async fn upgrade(&self, mut request: Request<Incoming>, client: &str) -> Response<Body> {
        let browser = hyper::upgrade::on(&mut request);
        let (parts, _) = request.into_parts();
        let close = [(CONNECTION, HeaderValue::from_static("close"))];
        let mut upstream = match self.upstream(&parts, client, empty()) {
            Ok(upstream) => upstream,
            Err(failure) => return json_error(&failure, &close),
        };
        let protocol = parts.headers.get(UPGRADE).cloned().unwrap_or(HeaderValue::from_static("websocket"));
        upstream.headers_mut().insert(CONNECTION, HeaderValue::from_static("Upgrade"));
        upstream.headers_mut().insert(UPGRADE, protocol);
        let mut reply = match self.client.request(upstream).await {
            Ok(reply) => reply,
            Err(error) => return json_error(&Failure(StatusCode::BAD_GATEWAY, self.unreachable(&error)), &close),
        };
        if reply.status() == StatusCode::SWITCHING_PROTOCOLS {
            let controller = hyper::upgrade::on(&mut reply);
            tokio::spawn(async move {
                if let (Ok(browser), Ok(controller)) = (browser.await, controller.await) {
                    let (mut browser, mut controller) = (TokioIo::new(browser), TokioIo::new(controller));
                    let _ = tokio::io::copy_bidirectional(&mut browser, &mut controller).await;
                }
            });
            // The controller's 101 with its own headers (Connection, Upgrade and the WebSocket accept key belong to
            // the joined connection).
            let mut response = Response::new(empty());
            *response.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
            *response.headers_mut() = reply.headers().clone();
            return response;
        }
        let (parts, body) = reply.into_parts();
        let mut response = Response::new(body.boxed());
        *response.status_mut() = parts.status;
        *response.headers_mut() = passed(&parts.headers);
        response.headers_mut().insert(CONNECTION, HeaderValue::from_static("close"));
        response
    }

    /// Asks the controller whether it requires a credential (`/api/auth/config`): a UI listening beyond loopback in
    /// front of a controller on this computer's loopback would otherwise hand the network whatever the controller
    /// grants a local request.
    pub async fn require_credential(&self) -> Result<(), Failure> {
        let uri: Uri = format!("{}/api/auth/config", self.origin).parse().map_err(|_| bad_target())?;
        let request = Request::get(uri).body(empty()).map_err(|_| bad_target())?;
        let unreachable = |reason: String| {
            Failure(
                StatusCode::BAD_GATEWAY,
                format!(
                    "The UI server listens beyond loopback, so it checks that the controller at {} requires a credential, but cannot reach it ({reason}). Start the controller first.",
                    self.origin
                ),
            )
        };
        let reply = self.client.request(request).await.map_err(|error| unreachable(self.reason(&error)))?;
        let body = reply.into_body().collect().await.map_err(|error| unreachable(error.to_string()))?.to_bytes();
        let config: serde_json::Value =
            serde_json::from_slice(&body).map_err(|_| unreachable("its reply is not JSON".to_owned()))?;
        match config.get("mode").and_then(serde_json::Value::as_str) {
            Some("token" | "sign-in") => Ok(()),
            _ => Err(Failure(
                StatusCode::SERVICE_UNAVAILABLE,
                format!(
                    "The controller at {} accepts requests from this computer without a credential, and a UI server listening beyond loopback would pass the network's requests to it. Give the controller AIWS_CONTROL_TOKEN or sign-in (AIWS_AUTH_*), or let the UI server listen on loopback.",
                    self.origin
                ),
            )),
        }
    }

    fn unreachable(&self, error: &hyper_util::client::legacy::Error) -> String {
        format!(
            "The UI server cannot reach the controller at {} ({}). Start it (aiws control serve) or check the controller URL of the UI server.",
            self.origin,
            self.reason(error)
        )
    }

    /// Why the controller could not be reached, as Node.js names it: an error code (`ECONNREFUSED`, `ENOTFOUND`), or
    /// that no connection was made within the connect timeout.
    fn reason(&self, error: &hyper_util::client::legacy::Error) -> String {
        let mut source: Option<&(dyn std::error::Error + 'static)> = error.source();
        let mut last = None;
        while let Some(current) = source {
            if current.to_string() == "dns error" {
                return "ENOTFOUND".to_owned();
            }
            if let Some(io) = current.downcast_ref::<std::io::Error>() {
                if io.kind() == std::io::ErrorKind::TimedOut {
                    return format!("no connection within {} s", self.connect_timeout.as_secs_f64());
                }
                if let Some(code) = aiws_client::error_code(io) {
                    return code.to_owned();
                }
            }
            last = Some(current);
            source = current.source();
        }
        last.map_or_else(|| error.to_string(), ToString::to_string)
    }
}

fn bad_target() -> Failure {
    Failure(StatusCode::BAD_REQUEST, "Invalid request path.".into())
}

/// The headers of a message without the hop-by-hop ones and those its Connection header names.
fn passed(headers: &HeaderMap) -> HeaderMap {
    let named: Vec<String> = crate::request::tokens(headers.get_all(CONNECTION)).collect();
    let mut result = HeaderMap::with_capacity(headers.len());
    for (name, value) in headers {
        let lower = name.as_str();
        if !http::HOP_BY_HOP_HEADERS.contains(&lower) && !named.iter().any(|named| named == lower) {
            result.append(name.clone(), value.clone());
        }
    }
    result
}

/// TLS from the operating system: SChannel on Windows, rustls with ring and the platform's verifier elsewhere (see
/// `aiws-client` and AGENTS.md "Rust").
#[cfg(windows)]
fn tls(connector: HttpConnector) -> Connector {
    hyper_tls::HttpsConnector::new_with_connector(connector)
}

#[cfg(not(windows))]
#[allow(deprecated)]
fn tls(connector: HttpConnector) -> Connector {
    use rustls_platform_verifier::BuilderVerifierExt as _;
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("the ring provider supports the default TLS versions")
        .with_platform_verifier()
        .expect("the platform's certificate verifier")
        .with_no_client_auth();
    hyper_rustls::HttpsConnectorBuilder::new()
        .with_tls_config(config)
        .https_or_http()
        .enable_http1()
        .wrap_connector(connector)
}

/// How long a new connection to the controller may take by default.
pub const CONNECT_TIMEOUT: Duration = Duration::from_millis(ui_server::CONTROLLER_CONNECT_TIMEOUT_MS);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_controller_url_is_an_origin() {
        let proxy = |url: &str| Proxy::new(url, None, CONNECT_TIMEOUT).map(|proxy| proxy.origin().to_owned());
        assert_eq!(proxy("http://127.0.0.1:4317").unwrap(), "http://127.0.0.1:4317");
        assert_eq!(proxy("HTTP://Controller:80/").unwrap(), "http://controller");
        assert_eq!(proxy("https://[::1]:443").unwrap(), "https://[::1]");
        assert!(Proxy::new("http://[::1]:1", None, CONNECT_TIMEOUT).unwrap().is_local());
        assert_eq!(proxy("not a url").unwrap_err(), "The controller URL is not valid: not a url");
        for url in ["ftp://controller", "http://controller/api", "http://user:pass@controller", "http://c/?x"] {
            assert!(proxy(url).unwrap_err().starts_with("The controller URL must be an http or https origin"), "{url}");
        }
    }

    #[test]
    fn hop_by_hop_headers_and_those_connection_names_are_dropped() {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("connection", "keep-alive, X-Private"),
            ("keep-alive", "timeout=5"),
            ("x-private", "1"),
            ("set-cookie", "a=1"),
            ("set-cookie", "b=2"),
            ("transfer-encoding", "chunked"),
        ] {
            headers.append(HeaderName::from_static(name), HeaderValue::from_static(value));
        }
        let kept = passed(&headers);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept.get_all("set-cookie").iter().count(), 2);
    }
}

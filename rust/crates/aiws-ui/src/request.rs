//! What a request is and who sent it: its path, the Host guard on loopback, the client behind trusted proxies and the
//! service paths forwarded to the controller.
//!
//! The control service (TypeScript, `src/control-server/http/request.ts` and `static-assets.ts`) decides the same way
//! as the receiving side of the proxy; the shared vectors in `src/shared/contract/vectors` (`request-path.json`,
//! `host-guard.json`, `request-client.json`, `service-paths.json`) run against both.

use aiws_contract::{http, static_assets};
use hyper::HeaderMap;
use hyper::header::{CONNECTION, HOST, HeaderValue, UPGRADE};
use std::net::IpAddr;
use std::sync::LazyLock;

/// Whether the request asks to switch protocols (a WebSocket): an `Upgrade` header named by `Connection`.
pub fn is_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(UPGRADE) && tokens(headers.get_all(CONNECTION)).any(|token| token == "upgrade")
}

/// The lower-case, comma-separated tokens of a header such as `Connection`.
pub fn tokens<'a>(values: impl IntoIterator<Item = &'a HeaderValue>) -> impl Iterator<Item = String> {
    values
        .into_iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(|token| token.trim().to_ascii_lowercase())
        .filter(|token| !token.is_empty())
}

/// The host name the request is addressed to, as a URL parser reads it: the authority of an absolute request target,
/// else the `Host` header (`localhost` without one), lower case, without port and IPv6 brackets.
pub fn request_host(authority: Option<&str>, headers: &HeaderMap) -> String {
    let value = authority
        .map(str::to_owned)
        .unwrap_or_else(|| headers.get(HOST).and_then(|host| host.to_str().ok()).unwrap_or("localhost").to_owned());
    let host = value.rsplit_once('@').map_or(value.as_str(), |(_, host)| host);
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split_once(']').map_or(rest, |(inside, _)| inside),
        None => host.split_once(':').map_or(host, |(name, _)| name),
    };
    name.to_ascii_lowercase()
}

/// Requests a browser makes on behalf of another site: a server listening on loopback answers only to its own names,
/// since DNS rebinding points a foreign name at 127.0.0.1. Beyond loopback every name is accepted.
pub struct HostGuard {
    allowed: Option<Vec<String>>,
}

impl HostGuard {
    /// `listen_host` is the listen address; `extra` the names of `AIWS_CONTROL_ALLOWED_HOSTS` (comma-separated).
    pub fn new(listen_host: &str, extra: &str) -> Self {
        let loopback = http::LOOPBACK_HOSTS.contains(&listen_host);
        let allowed = loopback.then(|| {
            let mut names: Vec<String> = http::LOOPBACK_HOSTS.iter().map(|name| (*name).to_owned()).collect();
            names.push(listen_host.to_owned());
            names.extend(extra.split(',').map(str::trim).filter(|name| !name.is_empty()).map(str::to_owned));
            names
        });
        Self { allowed }
    }

    pub fn allows(&self, host: &str) -> bool {
        self.allowed.as_ref().is_none_or(|names| names.iter().any(|name| name == host))
    }
}

/// The path of a request target as a URL parser normalises it (backslashes as slashes, `.` and `..` segments, also
/// percent-encoded, resolved), then percent-decoded. None when the decoding fails: the request is malformed.
pub fn request_path(target: &str) -> Option<String> {
    let raw = target.split(['?', '#']).next().unwrap_or_default();
    let mut segments: Vec<&str> = Vec::new();
    let parts: Vec<&str> = raw.split(['/', '\\']).skip(1).collect();
    for (index, segment) in parts.iter().enumerate() {
        let last = index + 1 == parts.len();
        let lower = segment.to_ascii_lowercase();
        match lower.as_str() {
            "." | "%2e" => {
                if last {
                    segments.push("");
                }
            }
            ".." | ".%2e" | "%2e." | "%2e%2e" => {
                segments.pop();
                if last {
                    segments.push("");
                }
            }
            _ => segments.push(segment),
        }
    }
    let path = format!("/{}", segments.join("/"));
    percent_decode(&path)
}

/// `decodeURIComponent`: every `%XX` becomes its byte; the result must be UTF-8.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
            decoded.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

static PLUGIN_ASSET: LazyLock<regex_lite::Regex> =
    LazyLock::new(|| regex_lite::Regex::new(static_assets::PLUGIN_ASSET_PATTERN).expect("the plugin asset pattern"));

/// Paths the control service answers itself: its API (WebSockets included), its sign-in pages and the files of
/// installed plugins. The UI server forwards exactly these.
pub fn is_service_path(path: &str) -> bool {
    static_assets::SERVICE_PATH_PREFIXES.iter().any(|prefix| path.starts_with(prefix)) || PLUGIN_ASSET.is_match(path)
}

/// The reverse proxies in front of this server (`AIWS_CONTROL_TRUSTED_PROXIES`: addresses and CIDR ranges), whose
/// `X-Forwarded-For` names the client.
#[derive(Debug, Default)]
pub struct TrustedProxies {
    ranges: Vec<(IpAddr, u8)>,
}

impl TrustedProxies {
    pub fn parse(value: &str) -> Result<Self, String> {
        let mut ranges = Vec::new();
        for entry in value.split([',', ' ', '\t', '\n', '\r']).filter(|entry| !entry.is_empty()) {
            let refused = || {
                format!("{} has an entry that is not an IP address or a CIDR range: {entry}", http::TRUSTED_PROXIES_ENV)
            };
            let mut parts = entry.split('/');
            let address: IpAddr = parts.next().unwrap_or_default().parse().map_err(|_| refused())?;
            let width = if address.is_ipv4() { 32 } else { 128 };
            let bits = match parts.next() {
                None => width,
                Some(bits) if !bits.is_empty() && bits.bytes().all(|byte| byte.is_ascii_digit()) => {
                    bits.parse::<u8>().ok().filter(|bits| *bits <= width).ok_or_else(refused)?
                }
                Some(_) => return Err(refused()),
            };
            if parts.next().is_some() {
                return Err(refused());
            }
            ranges.push((address, bits));
        }
        Ok(Self { ranges })
    }

    fn contains(&self, address: &str) -> bool {
        let Ok(address) = address.parse::<IpAddr>() else { return false };
        self.ranges.iter().any(|(network, bits)| match (network, address) {
            (IpAddr::V4(network), IpAddr::V4(address)) => prefix_matches(&network.octets(), &address.octets(), *bits),
            (IpAddr::V6(network), IpAddr::V6(address)) => prefix_matches(&network.octets(), &address.octets(), *bits),
            _ => false,
        })
    }
}

fn prefix_matches(network: &[u8], address: &[u8], bits: u8) -> bool {
    let bits = usize::from(bits);
    let (whole, rest) = (bits / 8, bits % 8);
    if network[..whole] != address[..whole] {
        return false;
    }
    rest == 0 || {
        let mask = 0xffu8 << (8 - rest);
        network[whole] & mask == address[whole] & mask
    }
}

/// An address as a socket or an `X-Forwarded-For` hop gives it, without brackets, port or the IPv4-mapped IPv6 prefix.
pub fn plain_address(value: &str) -> String {
    let mut address = value.trim();
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if let Some(inside) = address.strip_prefix('[').and_then(|rest| {
        let (inside, after) = rest.split_once(']')?;
        (!inside.is_empty() && (after.is_empty() || after.strip_prefix(':').is_some_and(digits))).then_some(inside)
    }) {
        address = inside;
    } else if let Some((host, port)) = address.rsplit_once(':')
        && !host.is_empty()
        && host.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')
        && digits(port)
    {
        address = host;
    }
    let lower = address.to_ascii_lowercase();
    if let Some(v4) = lower.strip_prefix("::ffff:")
        && v4.split('.').count() == 4
        && v4.split('.').all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        address = &address[7..];
    }
    address.chars().take(100).collect()
}

/// The client of a request: behind a trusted proxy the right-most `X-Forwarded-For` hop that is not a trusted proxy
/// itself (a client cannot forge that hop: its proxy appends it); otherwise the socket's peer.
pub fn client_address(peer: &str, headers: &HeaderMap, trusted: &TrustedProxies) -> String {
    let peer = Some(plain_address(peer)).filter(|peer| !peer.is_empty()).unwrap_or_else(|| "unknown".to_owned());
    if trusted.contains(&peer) {
        let forwarded = headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .collect::<Vec<_>>()
            .join(", ");
        let hops: Vec<String> = forwarded.split(',').map(plain_address).filter(|hop| !hop.is_empty()).collect();
        for (index, hop) in hops.iter().enumerate().rev() {
            if index == 0 || !trusted.contains(hop) {
                return hop.clone();
            }
        }
    }
    peer
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn vectors(name: &str) -> Value {
        let path = format!("{}/../../../src/shared/contract/vectors/{name}", env!("CARGO_MANIFEST_DIR"));
        serde_json::from_str(&std::fs::read_to_string(&path).expect("the vectors exist")).expect("the vectors are JSON")
    }

    fn headers(value: &Value) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in value.as_object().into_iter().flatten() {
            let values = value.as_array().cloned().unwrap_or_else(|| vec![value.clone()]);
            for value in values {
                map.append(
                    hyper::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                    HeaderValue::from_str(value.as_str().unwrap()).unwrap(),
                );
            }
        }
        map
    }

    #[test]
    fn request_paths_follow_the_shared_vectors() {
        for case in vectors("request-path.json")["cases"].as_array().unwrap() {
            let target = case["target"].as_str().unwrap();
            assert_eq!(request_path(target).as_deref(), case["path"].as_str(), "{target}");
        }
    }

    #[test]
    fn the_host_guard_follows_the_shared_vectors() {
        for case in vectors("host-guard.json")["cases"].as_array().unwrap() {
            let guard = HostGuard::new(case["listen"].as_str().unwrap(), case["allowedHosts"].as_str().unwrap_or(""));
            let mut map = HeaderMap::new();
            if let Some(host) = case["host"].as_str() {
                map.insert(HOST, HeaderValue::from_str(host).unwrap());
            }
            let allowed = guard.allows(&request_host(case["authority"].as_str(), &map));
            assert_eq!(allowed, case["allowed"].as_bool().unwrap(), "{case}");
        }
    }

    #[test]
    fn clients_follow_the_shared_vectors() {
        let file = vectors("request-client.json");
        for case in file["cases"].as_array().unwrap() {
            let trusted = TrustedProxies::parse(case["trustedProxies"].as_str().unwrap_or("")).unwrap();
            let address = client_address(case["peer"].as_str().unwrap(), &headers(&case["headers"]), &trusted);
            assert_eq!(address, case["address"].as_str().unwrap(), "{case}");
        }
        for entry in file["invalidTrustedProxies"].as_array().unwrap() {
            let entry = entry.as_str().unwrap();
            assert_eq!(
                TrustedProxies::parse(entry).unwrap_err(),
                format!("AIWS_CONTROL_TRUSTED_PROXIES has an entry that is not an IP address or a CIDR range: {entry}")
            );
        }
    }

    #[test]
    fn service_paths_follow_the_shared_vectors() {
        let file = vectors("service-paths.json");
        for path in file["service"].as_array().unwrap() {
            assert!(is_service_path(path.as_str().unwrap()), "{path}");
        }
        for path in file["ui"].as_array().unwrap() {
            assert!(!is_service_path(path.as_str().unwrap()), "{path}");
        }
    }

    #[test]
    fn upgrades_need_both_headers() {
        let mut map = HeaderMap::new();
        map.insert(UPGRADE, HeaderValue::from_static("websocket"));
        assert!(!is_upgrade(&map));
        map.insert(CONNECTION, HeaderValue::from_static("keep-alive, Upgrade"));
        assert!(is_upgrade(&map));
    }
}

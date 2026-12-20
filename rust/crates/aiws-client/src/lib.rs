//! How `aiws` reaches the control service: the control URL (flag, `AIWS_CONTROL_URL`, the local `service.lock`, the
//! default), the credential (`AIWS_CONTROL_TOKEN`, or the file `AIWS_CONTROL_TOKEN_FILE` names, read again after a
//! refusal), the HTTP client and the mapping of API errors to messages.
//!
//! The TypeScript CLI keeps its own copy for the operator commands (`src/shared/core/control-endpoint.ts` and
//! `src/cli/commands/control/client.ts`) until they move; the names, limits and timeouts of both come from the contract.

mod endpoint;
mod http;

pub use endpoint::{
    Vars, control_token, control_url, default_control_url, process_vars, replaced_token, service_data_dir,
};
pub use http::{Body, Client, Method, Reply};

/// A failed command: the message `aiws` prints after `✗`, as the TypeScript CLI words it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Self(message)
    }
}

impl From<&str> for Error {
    fn from(message: &str) -> Self {
        Self(message.to_owned())
    }
}

/// A value typed by the user as one path segment, encoded like JavaScript's `encodeURIComponent`.
pub fn segment(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// The code Node.js gives an I/O error (`ENOENT`, `EACCES`, …), which the TypeScript CLI quotes in its messages.
pub fn error_code(error: &std::io::Error) -> Option<&'static str> {
    use std::io::ErrorKind;
    Some(match error.kind() {
        ErrorKind::NotFound => "ENOENT",
        ErrorKind::PermissionDenied => "EACCES",
        ErrorKind::IsADirectory => "EISDIR",
        ErrorKind::NotADirectory => "ENOTDIR",
        ErrorKind::ConnectionRefused => "ECONNREFUSED",
        ErrorKind::ConnectionReset => "ECONNRESET",
        ErrorKind::ConnectionAborted => "ECONNABORTED",
        ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL",
        ErrorKind::HostUnreachable => "EHOSTUNREACH",
        ErrorKind::NetworkUnreachable => "ENETUNREACH",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segments_are_encoded_like_encode_uri_component() {
        assert_eq!(segment("run_a-1.b"), "run_a-1.b");
        assert_eq!(segment("a/b c?d#e%"), "a%2Fb%20c%3Fd%23e%25");
        assert_eq!(segment("!~*'()"), "!~*'()");
        assert_eq!(segment("ğü"), "%C4%9F%C3%BC");
    }
}

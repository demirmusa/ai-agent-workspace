//! Starts the built binary's UI server (`aiws control ui`, tokio and hyper) and makes two requests: one for a UI file
//! and one for the API, which it forwards to an https controller and so starts a TLS handshake with the platform's TLS
//! (SChannel on Windows). A binary whose Windows imports are linked wrongly (see rust/.cargo/config.toml) crashes before
//! main or on its first socket or TLS call, so this catches it on the Windows GNU host. The server in front of the real
//! service is tested by src/control-server/tests/control-ui-server.test.ts.

use aiws_contract::{http, static_assets};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

/// The running server, stopped when the test ends, passed or not.
struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn get(port: u16, path: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("the UI server accepts a connection");
    stream.set_read_timeout(Some(Duration::from_secs(30))).expect("a read timeout");
    write!(stream, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n").expect("request sent");
    let mut reply = String::new();
    stream.read_to_string(&mut reply).expect("the UI server answers");
    reply
}

#[test]
fn the_ui_server_serves_a_file_and_starts_a_tls_handshake_with_an_https_controller() {
    let package = std::env::temp_dir().join(format!("aiws-ui-test-{}", std::process::id()));
    std::fs::create_dir_all(package.join("control-ui")).expect("package folder");
    std::fs::write(package.join("control-ui").join("index.html"), "<!doctype html><title>AIWS test</title>\n")
        .expect("page written");
    // The controller reads the first byte the UI server sends and closes the connection.
    let controller = TcpListener::bind("127.0.0.1:0").expect("controller listens");
    let controller_url = format!("https://127.0.0.1:{}", controller.local_addr().expect("controller address").port());
    let first_byte = std::thread::spawn(move || {
        let (mut stream, _) = controller.accept().expect("the UI server connects to the controller");
        let mut byte = [0u8; 1];
        stream.read_exact(&mut byte).expect("the UI server sends");
        byte[0]
    });

    let mut child = Command::new(env!("CARGO_BIN_EXE_aiws"))
        .args(["control", "ui", "--host", "127.0.0.1", "--port", "0", "--controller", &controller_url, "--root"])
        .arg(&package)
        .env(static_assets::BUNDLE_ENV, "off")
        .env_remove(http::proxy_secret::ENV)
        .env_remove(http::ALLOWED_HOSTS_ENV)
        .env_remove(http::TRUSTED_PROXIES_ENV)
        .stdout(Stdio::piped())
        .spawn()
        .expect("aiws starts");
    let stdout = child.stdout.take().expect("piped stdout");
    let _running = Running(child);
    let mut line = String::new();
    BufReader::new(stdout).read_line(&mut line).expect("the UI server prints its address");
    let port = line
        .split("http://127.0.0.1:")
        .nth(1)
        .and_then(|rest| rest.split(' ').next())
        .and_then(|port| port.parse().ok());
    let port: u16 = port.unwrap_or_else(|| panic!("no address in {line:?}"));

    let page = get(port, "/");
    assert!(page.starts_with("HTTP/1.1 200 "), "{page}");
    assert!(page.ends_with("<title>AIWS test</title>\n"), "{page}");
    // The handshake fails (the controller closes), so the browser gets a 502; the controller saw a TLS record.
    let api = get(port, "/api/state");
    assert!(api.starts_with("HTTP/1.1 502 "), "{api}");
    const TLS_HANDSHAKE_RECORD: u8 = 0x16;
    assert_eq!(first_byte.join().expect("controller thread"), TLS_HANDSHAKE_RECORD);
    let _ = std::fs::remove_dir_all(&package);
}

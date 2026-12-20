//! The UI's files: the control UI folder, its production bundle, the vendor libraries and Monaco, served with
//! validators so a reload costs only 304 replies. The tables (content types, vendor files, prefixes, limits) come from
//! the contract; the combined TypeScript service serves the same files by the same rules
//! (`src/control-server/http/static-assets.ts`, `ui-bundle.ts`).
//!
//! The page at `/` is the built one (`dist/ui-bundle/index.html`, with its `?v=` stamps) while the bundle's manifest
//! still holds for every file it hashes, else the source page, served unstamped: its URLs then carry no `?v=`, and an
//! unstamped URL is always `no-cache` with validators, so the browser revalidates every file and never keeps a stale
//! copy (see `ui-bundle.ts` for the rule).

use crate::Failure;
use aiws_contract::static_assets as contract;
use base64::Engine as _;
use bytes::Bytes;
use hyper::header::{
    ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, ETAG, HeaderMap, IF_MODIFIED_SINCE,
    IF_NONE_MATCH, LAST_MODIFIED, VARY,
};
use hyper::{Method, Response, StatusCode};
use sha2::Digest as _;
use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

const NOT_FOUND: &str = "UI asset not found. Build/install the control center assets.";
const INVALID: &str = "Invalid asset path.";
static GZIP: LazyLock<regex_lite::Regex> =
    LazyLock::new(|| regex_lite::Regex::new(&format!("(?i){}", contract::GZIP_PATTERN)).expect("the gzip pattern"));

/// The UI files of one package.
pub struct Assets {
    /// The control UI folder (`control-ui` of the package).
    root: PathBuf,
    /// Where vendor libraries are looked up: the package and its parent folders, as Node.js looks up `node_modules`.
    package: PathBuf,
    bundle: Option<Bundle>,
    compressed: RefCell<Compressed>,
}

/// A file's size and modification time, which tell whether a cached answer about it still holds.
type Stamp = (u64, SystemTime);

fn stamp(metadata: &std::fs::Metadata) -> Stamp {
    (metadata.len(), metadata.modified().unwrap_or(UNIX_EPOCH))
}

impl Assets {
    /// `package` is the package folder; `bundle` whether its production bundle (`dist/ui-bundle`) may be served.
    pub fn new(package: &Path, bundle: bool) -> Self {
        let root = package.join("control-ui");
        let bundle = bundle.then(|| Bundle::new(package.join("dist").join("ui-bundle")));
        Self { root, package: package.to_owned(), bundle, compressed: RefCell::default() }
    }

    /// A file of a vendor package, found in the first `node_modules` folder up from the package that has it.
    fn module_file(&self, relative: &str) -> PathBuf {
        self.package
            .ancestors()
            .map(|folder| join(&folder.join("node_modules"), relative))
            .find(|file| file.exists())
            .unwrap_or_else(|| join(&self.package.join("node_modules"), relative))
    }

    /// The file served for a page URL (a decoded request path).
    fn file(&self, path: &str) -> Result<PathBuf, Failure> {
        if let Some((_, relative)) = contract::VENDOR.iter().find(|(url, _)| *url == path) {
            return Ok(self.module_file(relative));
        }
        if let Some(rest) = path.strip_prefix(contract::monaco::PREFIX) {
            let root = self.module_file(contract::monaco::ROOT);
            return inside(&root, rest).ok_or(Failure(StatusCode::FORBIDDEN, INVALID.into()));
        }
        if let Some(bundle) = &self.bundle
            && path.starts_with(contract::BUNDLE_PREFIX)
        {
            return bundle.file(path);
        }
        let relative = if path == "/" { contract::BUNDLE_PAGE } else { &path[1..] };
        inside(&self.root, relative).ok_or(Failure(StatusCode::FORBIDDEN, INVALID.into()))
    }

    /// Answers a GET or HEAD for a UI file. Files are revalidated (`no-cache`), so edited UI files show on the next
    /// load; a URL with a `?v=` stamp (`versioned`) is cached for good, except the page, which follows the files.
    pub fn serve(
        &self,
        method: &Method,
        headers: &HeaderMap,
        path: &str,
        versioned: bool,
    ) -> Result<Response<Bytes>, Failure> {
        if method != Method::GET && method != Method::HEAD {
            return Err(Failure(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed.".into()));
        }
        let page = path == "/" || path.strip_prefix('/') == Some(contract::BUNDLE_PAGE);
        let built = if page { self.bundle.as_ref().and_then(|bundle| bundle.page(self)) } else { None };
        let file = match built {
            Some(built) => built,
            None => self.file(if page { "/" } else { path })?,
        };
        let metadata = std::fs::metadata(&file).ok().filter(std::fs::Metadata::is_file);
        let metadata = metadata.ok_or_else(|| Failure(StatusCode::NOT_FOUND, NOT_FOUND.into()))?;
        // The page is read for its validator; another file only when it is sent.
        let page_body = if page { Some(read(&file)?) } else { None };
        let size = page_body.as_ref().map_or(metadata.len(), |body| body.len() as u64);
        let extension = file.extension().map(|extension| format!(".{}", extension.to_string_lossy().to_lowercase()));
        let extension = extension.unwrap_or_default();
        let compressible = contract::COMPRESSIBLE.contains(&extension.as_str());
        let mut accepts = headers.get_all(ACCEPT_ENCODING).iter().filter_map(|value| value.to_str().ok());
        let compress =
            compressible && size >= contract::cache_limits::COMPRESS_MIN && accepts.any(|value| GZIP.is_match(value));
        let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
        let millis = modified.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        // The page follows the files it names, so only its content validates it.
        let version = if let Some(body) = &page_body {
            let digest = sha1_smol::Sha1::from(body).digest().bytes();
            let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest);
            format!("p{}", &encoded[..16])
        } else {
            format!("{}-{}", base36(u128::from(metadata.len())), base36(millis))
        };
        let tag = format!("W/\"{version}{}\"", if compress { "-gz" } else { "" });
        let content_type = contract::CONTENT_TYPES
            .iter()
            .chain(contract::IMAGE_CONTENT_TYPES)
            .find(|(known, _)| *known == extension)
            .map_or("application/octet-stream", |(_, value)| value);
        let cache = if versioned && !page { "public, max-age=31536000, immutable" } else { "no-cache" };
        let mut response =
            Response::builder().header(CONTENT_TYPE, content_type).header(CACHE_CONTROL, cache).header(ETAG, &tag);
        if !page {
            response = response.header(LAST_MODIFIED, httpdate::fmt_http_date(modified));
        }
        if compressible {
            response = response.header(VARY, "Accept-Encoding");
        }
        let fresh = fresh(headers, &tag, (!page).then_some(millis));
        if fresh {
            return Ok(response.status(StatusCode::NOT_MODIFIED).body(Bytes::new()).expect("a valid response"));
        }
        // The representation length of a plain HEAD is already in metadata. A gzip HEAD needs the
        // compressed length, which the cache also knows after the first request for this version.
        if method == Method::HEAD && !compress {
            return Ok(response.header(CONTENT_LENGTH, size).body(Bytes::new()).expect("a valid response"));
        }
        let load = || page_body.map_or_else(|| read(&file), Ok);
        let body = if compress {
            response = response.header(CONTENT_ENCODING, "gzip");
            self.compressed.borrow_mut().get(&file, &tag, load)?
        } else {
            load()?
        };
        let response = response.header(CONTENT_LENGTH, body.len()).status(StatusCode::OK);
        let body = if method == Method::HEAD { Bytes::new() } else { body };
        Ok(response.body(body).expect("a valid response"))
    }
}

fn read(file: &Path) -> Result<Bytes, Failure> {
    std::fs::read(file).map(Bytes::from).map_err(|_| Failure(StatusCode::NOT_FOUND, NOT_FOUND.into()))
}

/// `root` joined with a relative URL path; None when the path leaves `root` (or, on Windows, names a drive or a
/// stream).
fn inside(root: &Path, relative: &str) -> Option<PathBuf> {
    let separators: &[char] = if cfg!(windows) { &['/', '\\'] } else { &['/'] };
    let mut parts: Vec<&str> = Vec::new();
    for part in relative.split(separators) {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            _ if cfg!(windows) && part.contains(':') => return None,
            _ => parts.push(part),
        }
    }
    Some(parts.iter().fold(root.to_owned(), |path, part| path.join(part)))
}

/// A `/`-separated relative path under `folder`.
fn join(folder: &Path, relative: &str) -> PathBuf {
    relative.split('/').fold(folder.to_owned(), |path, part| path.join(part))
}

/// True when the browser's copy is current: a matching ETag, or (without one) a Last-Modified that is not older.
fn fresh(headers: &HeaderMap, tag: &str, modified_ms: Option<u128>) -> bool {
    let joined =
        |name| headers.get_all(name).iter().filter_map(|value| value.to_str().ok()).collect::<Vec<_>>().join(", ");
    let matches = joined(IF_NONE_MATCH);
    if !matches.is_empty() {
        return matches.split(',').map(str::trim).any(|value| value == tag || value == "*");
    }
    let (Some(modified), Ok(since)) = (modified_ms, httpdate::parse_http_date(&joined(IF_MODIFIED_SINCE))) else {
        return false;
    };
    let since = since.duration_since(UNIX_EPOCH).map(|since| since.as_millis()).unwrap_or_default();
    modified / 1000 * 1000 <= since
}

fn base36(mut value: u128) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = Vec::new();
    loop {
        digits.push(DIGITS[(value % 36) as usize]);
        value /= 36;
        if value == 0 {
            break;
        }
    }
    digits.iter().rev().map(|digit| char::from(*digit)).collect()
}

/// Compressed copies of the files served most recently, so a file is compressed once per version. The plain files are
/// read from disk for each reply (the system's file cache keeps them), so only these copies use memory, within the
/// contract's `cacheLimits`.
#[derive(Default)]
struct Compressed {
    entries: HashMap<PathBuf, (String, Bytes, u64)>,
    bytes: u64,
    clock: u64,
}

impl Compressed {
    fn get(&mut self, file: &Path, tag: &str, load: impl FnOnce() -> Result<Bytes, Failure>) -> Result<Bytes, Failure> {
        self.clock += 1;
        if let Some((cached, gzip, used)) = self.entries.get_mut(file)
            && cached == tag
        {
            *used = self.clock;
            return Ok(gzip.clone());
        }
        let body = load()?;
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let gzip =
            Bytes::from(encoder.write_all(&body).and_then(|()| encoder.finish()).expect("compressing in memory"));
        if let Some((_, old, _)) = self.entries.remove(file) {
            self.bytes -= old.len() as u64;
        }
        if body.len() as u64 > contract::cache_limits::FILE_BYTES {
            return Ok(gzip);
        }
        self.entries.insert(file.to_owned(), (tag.to_owned(), gzip.clone(), self.clock));
        self.bytes += gzip.len() as u64;
        while self.entries.len() as u64 > contract::cache_limits::ENTRIES || self.bytes > contract::cache_limits::BYTES
        {
            let oldest = self.entries.iter().min_by_key(|(_, (_, _, used))| *used).map(|(key, _)| key.clone());
            let Some(oldest) = oldest else { break };
            if let Some((_, old, _)) = self.entries.remove(&oldest) {
                self.bytes -= old.len() as u64;
            }
        }
        Ok(gzip)
    }
}

/// The production bundle in `dist/ui-bundle`: its manifest, read again when it changes, and the content hashes of the
/// files it was built from, read again when their size or modification time changes.
struct Bundle {
    directory: PathBuf,
    manifest: RefCell<Option<(Stamp, Option<std::sync::Arc<Manifest>>)>>,
    hashes: RefCell<HashMap<String, (Stamp, String)>>,
}

struct Manifest {
    /// The bundle URLs it lists.
    bundles: Vec<String>,
    /// Each source page URL with its content hash.
    hashes: Vec<(String, String)>,
}

impl Bundle {
    fn new(directory: PathBuf) -> Self {
        Self { directory, manifest: RefCell::default(), hashes: RefCell::default() }
    }

    fn read(&self) -> Option<std::sync::Arc<Manifest>> {
        let file = self.directory.join(contract::BUNDLE_MANIFEST);
        let metadata = std::fs::metadata(&file).ok().filter(std::fs::Metadata::is_file)?;
        let key = stamp(&metadata);
        let mut cached = self.manifest.borrow_mut();
        if cached.as_ref().is_none_or(|(stamp, _)| *stamp != key) {
            self.hashes.borrow_mut().clear();
            *cached = Some((key, parse_manifest(&file).map(std::sync::Arc::new)));
        }
        cached.as_ref().and_then(|(_, manifest)| manifest.clone())
    }

    /// The file for a `/bundle/` URL: a bundle the manifest lists, or its source map. The built page is served only
    /// at `/`, and only while it is current.
    fn file(&self, path: &str) -> Result<PathBuf, Failure> {
        let listed = self.read().is_some_and(|manifest| {
            manifest.bundles.iter().any(|url| path == url || path.strip_suffix(".map") == Some(url.as_str()))
        });
        if !listed {
            return Err(Failure(StatusCode::NOT_FOUND, "UI asset not found.".into()));
        }
        Ok(join(&self.directory, &path[contract::BUNDLE_PREFIX.len()..]))
    }

    /// The built page while every file the manifest hashes still has its hash, else None: serve the source page.
    fn page(&self, assets: &Assets) -> Option<PathBuf> {
        let manifest = self.read()?;
        let page = self.directory.join(contract::BUNDLE_PAGE);
        if !page.is_file() {
            return None;
        }
        let current =
            manifest.hashes.iter().all(|(url, hash)| self.hash(assets, url).as_deref() == Some(hash.as_str()));
        current.then_some(page)
    }

    /// The content hash of the file served for `url` (SHA-256, base64url without padding, as `assetHash`).
    fn hash(&self, assets: &Assets, url: &str) -> Option<String> {
        let file = assets.file(url).ok()?;
        let key = stamp(&std::fs::metadata(&file).ok()?);
        let mut hashes = self.hashes.borrow_mut();
        if let Some((stamp, hash)) = hashes.get(url)
            && *stamp == key
        {
            return Some(hash.clone());
        }
        let hash =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(std::fs::read(&file).ok()?));
        hashes.insert(url.to_owned(), (key, hash.clone()));
        Some(hash)
    }
}

fn parse_manifest(file: &Path) -> Option<Manifest> {
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    if value.get("version")?.as_u64()? != contract::BUNDLE_MANIFEST_VERSION {
        return None;
    }
    let bundles = value.get("bundles")?.as_array()?;
    let bundles = bundles.iter().map(|bundle| bundle.get("url")?.as_str().map(str::to_owned)).collect::<Option<_>>()?;
    let hashes = value.get("hashes")?.as_object()?;
    let hashes =
        hashes.iter().map(|(url, hash)| Some((url.clone(), hash.as_str()?.to_owned()))).collect::<Option<_>>()?;
    Some(Manifest { bundles, hashes })
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    fn folder(name: &str) -> PathBuf {
        let folder = std::env::temp_dir().join(format!("aiws-ui-assets-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir_all(folder.join("control-ui")).unwrap();
        folder
    }

    fn get(assets: &Assets, path: &str, headers: &[(&'static str, &str)]) -> Result<Response<Bytes>, Failure> {
        let mut map = HeaderMap::new();
        for (name, value) in headers {
            map.append(hyper::header::HeaderName::from_static(name), HeaderValue::from_str(value).unwrap());
        }
        assets.serve(&Method::GET, &map, path, false)
    }

    fn header<'a>(response: &'a Response<Bytes>, name: &str) -> &'a str {
        response.headers().get(name).map_or("", |value| value.to_str().unwrap())
    }

    #[test]
    fn paths_stay_inside_their_folder() {
        let root = Path::new("/ui");
        assert_eq!(inside(root, "app/main.js"), Some(root.join("app").join("main.js")));
        assert_eq!(inside(root, "app/../x.js"), Some(root.join("x.js")));
        assert_eq!(inside(root, "../secret"), None);
        assert_eq!(inside(root, "a/../../secret"), None);
        if cfg!(windows) {
            assert_eq!(inside(root, "C:/Windows/win.ini"), None);
            assert_eq!(inside(root, "a\\..\\..\\secret"), None);
        }
    }

    #[test]
    fn gzip_negotiation_matches_the_control_service() {
        let package = folder("negotiation");
        std::fs::write(package.join("control-ui").join("app.js"), "x".repeat(2000)).unwrap();
        let assets = Assets::new(&package, false);
        let cases: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../src/shared/contract/vectors/gzip.json"
        )))
        .unwrap();
        for case in cases.as_array().unwrap() {
            let headers = case["values"]
                .as_array()
                .unwrap()
                .iter()
                .map(|value| ("accept-encoding", value.as_str().unwrap()))
                .collect::<Vec<_>>();
            let response = get(&assets, "/app.js", &headers).unwrap();
            assert_eq!(header(&response, "content-encoding") == "gzip", case["gzip"].as_bool().unwrap(), "{case}");
        }
        let _ = std::fs::remove_dir_all(package);
    }

    #[test]
    fn gzip_reads_only_once_per_version() {
        let mut cache = Compressed::default();
        let path = Path::new("app.js");
        let first = cache.get(path, "v1", || Ok(Bytes::from_static(b"one"))).unwrap();
        let again = cache.get(path, "v1", || panic!("reread the file")).unwrap();
        assert_eq!(first.as_ptr(), again.as_ptr());
        let changed = cache.get(path, "v2", || Ok(Bytes::from_static(b"two"))).unwrap();
        assert_ne!(first, changed);
        assert_eq!(cache.bytes, changed.len() as u64);
    }

    #[test]
    fn stamps_and_validators_follow_the_typescript_server() {
        assert_eq!(base36(0), "0");
        assert_eq!((base36(35), base36(36), base36(2000)), ("z".into(), "10".into(), "1jk".into()));
        let package = folder("validators");
        std::fs::write(package.join("control-ui").join("app.js"), "x".repeat(2000)).unwrap();
        let assets = Assets::new(&package, true);
        let plain = get(&assets, "/app.js", &[]).unwrap();
        assert_eq!(plain.status(), 200);
        assert_eq!(header(&plain, "cache-control"), "no-cache");
        assert_eq!(header(&plain, "content-type"), "text/javascript; charset=utf-8");
        assert_eq!(header(&plain, "vary"), "Accept-Encoding");
        assert!(header(&plain, "etag").starts_with("W/\"1jk-"), "{}", header(&plain, "etag"));
        let tag = header(&plain, "etag").to_owned();
        assert_eq!(get(&assets, "/app.js", &[("if-none-match", &format!("W/\"x\", {tag}"))]).unwrap().status(), 304);
        let since = header(&plain, "last-modified").to_owned();
        assert_eq!(get(&assets, "/app.js", &[("if-modified-since", &since)]).unwrap().status(), 304);
        let gzip = get(&assets, "/app.js", &[("accept-encoding", "br, gzip")]).unwrap();
        assert_eq!(header(&gzip, "content-encoding"), "gzip");
        assert_eq!(header(&gzip, "etag"), format!("{}-gz\"", tag.trim_end_matches('"')));
        for (accept, reply) in [("identity", &plain), ("gzip", &gzip)] {
            let mut headers = HeaderMap::new();
            headers.insert(ACCEPT_ENCODING, HeaderValue::from_static(accept));
            let head = assets.serve(&Method::HEAD, &headers, "/app.js", false).unwrap();
            assert_eq!(head.headers(), reply.headers());
            assert!(head.body().is_empty());
        }
        let versioned = assets.serve(&Method::GET, &HeaderMap::new(), "/app.js", true).unwrap();
        assert_eq!(header(&versioned, "cache-control"), "public, max-age=31536000, immutable");
        let refused = assets.serve(&Method::POST, &HeaderMap::new(), "/app.js", false).unwrap_err();
        assert_eq!(refused.0, 405);
        assert_eq!(get(&assets, "/missing.js", &[]).unwrap_err().0, 404);
        assert_eq!(get(&assets, "/bundle/ui.js", &[]).unwrap_err().1, "UI asset not found.");
        let _ = std::fs::remove_dir_all(package);
    }

    #[test]
    fn the_built_page_is_served_while_its_manifest_holds() {
        let package = folder("bundle");
        let ui = package.join("control-ui");
        let bundle = package.join("dist").join("ui-bundle");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::write(ui.join("index.html"), "<script src=\"/a.js\"></script>").unwrap();
        std::fs::write(ui.join("a.js"), "a()").unwrap();
        std::fs::write(bundle.join("index.html"), "<script src=\"/bundle/ui.js?v=1\"></script>").unwrap();
        std::fs::write(bundle.join("ui.js"), "a()").unwrap();
        let hash = |text: &str| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sha2::Sha256::digest(text));
        let manifest = serde_json::json!({
            "version": contract::BUNDLE_MANIFEST_VERSION,
            "bundles": [{ "kind": "script", "url": "/bundle/ui.js", "sources": ["/a.js"] }],
            "hashes": { "/index.html": hash("<script src=\"/a.js\"></script>"), "/a.js": hash("a()") },
        });
        std::fs::write(bundle.join("manifest.json"), manifest.to_string()).unwrap();
        let assets = Assets::new(&package, true);
        let page = get(&assets, "/", &[]).unwrap();
        assert_eq!(page.body().as_ref(), b"<script src=\"/bundle/ui.js?v=1\"></script>");
        assert!(header(&page, "etag").starts_with("W/\"p"));
        assert_eq!(header(&page, "last-modified"), "");
        assert_eq!(get(&assets, "/bundle/ui.js", &[]).unwrap().status(), 200);
        assert_eq!(get(&assets, "/bundle/index.html", &[]).unwrap_err().0, 404);
        // An edited source file: the source page, unstamped.
        std::fs::write(ui.join("a.js"), "b()").unwrap();
        // Same-size writes may land in one filesystem clock tick. Change the file stamp explicitly.
        std::fs::File::options().write(true).open(ui.join("a.js")).unwrap().set_modified(UNIX_EPOCH).unwrap();
        assert_eq!(get(&assets, "/index.html", &[]).unwrap().body().as_ref(), b"<script src=\"/a.js\"></script>");
        // Without the bundle (AIWS_UI_BUNDLE=off) the source page too.
        std::fs::write(ui.join("a.js"), "a()").unwrap();
        assert_eq!(
            get(&Assets::new(&package, false), "/", &[]).unwrap().body().as_ref(),
            b"<script src=\"/a.js\"></script>"
        );
        let _ = std::fs::remove_dir_all(package);
    }
}

//! ZIP archives of run inputs and plugins. Stored or deflated entries, no ZIP64. Both use the same checks:
//!
//! * the entry count, then per entry of the central directory: encryption, symbolic links, the name (the caller's
//!   rule, built on [`archive_path`]), duplicates, the declared sizes against the limits, the local header and the
//!   compression method, all before the entry is inflated;
//! * the entry is then inflated straight into the caller's destination and stops at its declared size, so a ZIP bomb
//!   stops at the per-file limit; a size or CRC-32 that does not match marks it damaged.
//!
//! Workers read from a file and remove their outputs on failure. Plugin installation reads a bounded archive from
//! stdin and streams entries to the service, which applies plugin path policy before staging any files.

pub(crate) mod write;

use crate::Error;
use flate2::{Crc, Decompress, FlushDecompress, Status};
use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom, Write};

/// How much an archive may hold (`ArchiveLimits`).
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub files: u64,
    pub file_bytes: u64,
    pub total_bytes: u64,
}

/// The run input's limits (`transfer.runInputLimits` of the contract).
pub const RUN_INPUT_LIMITS: Limits = {
    use aiws_contract::transfer::run_input_limits as limits;
    Limits { files: limits::FILES, file_bytes: limits::FILE_BYTES, total_bytes: limits::TOTAL_BYTES }
};

const MIB: f64 = 1024.0 * 1024.0;
const END_OF_DIRECTORY: u32 = 0x0605_4b50;
const DIRECTORY_ENTRY: u32 = 0x0201_4b50;
const LOCAL_HEADER: u32 = 0x0403_4b50;
/// The end record is 22 bytes plus a comment of at most 65535.
const END_SEARCH: u64 = 65_557;

/// An entry the central directory declared, checked and ready to inflate.
#[derive(Debug, Clone)]
pub struct Entry {
    /// The path the caller's rule returned.
    pub path: String,
    pub executable: bool,
    size: u64,
    compressed: u64,
    method: u16,
    crc: u32,
    /// Where the entry's data starts, after its local header.
    data: u64,
}

/// A relative file path inside an archive or folder, written with forward slashes, or None when it could leave it:
/// absolute paths, empty, `.` and `..` segments, names Windows cannot create and characters it forbids (`archivePath`).
pub fn archive_path(value: &str) -> Option<String> {
    let path = value.replace('\\', "/");
    let path = path.strip_prefix("./").unwrap_or(&path);
    let forbidden = |char: char| matches!(char, '\0' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
    if path.is_empty()
        || path.starts_with('/')
        || path.contains(forbidden)
        || path.split('/').any(|part| part.is_empty() || part == ".." || part == "." || reserved_name(part))
    {
        return None;
    }
    Some(path.to_owned())
}

/// Names Windows cannot create (`CON`, `NUL`, `COM1`, … with or without an extension), and names ending in a dot or
/// a space: `/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$|[. ]$/i`.
fn reserved_name(part: &str) -> bool {
    if part.ends_with(['.', ' ']) {
        return true;
    }
    // `.` in a JavaScript pattern matches no line terminator.
    let extension =
        |rest: &str| rest.is_empty() || rest.starts_with('.') && !rest.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    let Some(stem) = part.get(..3) else { return false };
    let named = |names: [&str; 2]| names.iter().any(|name| stem.eq_ignore_ascii_case(name));
    (named(["con", "prn"]) || named(["aux", "nul"])) && extension(&part[3..])
        || named(["com", "lpt"]) && part.as_bytes().get(3).is_some_and(u8::is_ascii_digit) && extension(&part[4..])
}

/// Reads the ZIP archive `file` (`length` bytes) entry by entry. `rule` checks each entry's name and returns the path
/// to store it under (it fails with its own message); `each` gets every entry once its checks passed and inflates it
/// with [`extract`].
pub fn read<R: Read + Seek>(
    file: &mut R,
    length: u64,
    limits: Limits,
    mut rule: impl FnMut(&str) -> Result<String, Error>,
    mut each: impl FnMut(&mut R, &Entry) -> Result<(), Error>,
) -> Result<(), Error> {
    let damaged = |message: &str| Error::from(message);
    let end = find_end(file, length)?.ok_or_else(|| damaged("The file is not a ZIP archive."))?;
    let record = read_at(file, end, 22)?;
    let count = u16_at(&record, 10);
    let directory = u32_at(&record, 16);
    if count == 0xffff || directory == 0xffff_ffff {
        return Err("ZIP64 archives are not supported.".into());
    }
    if u64::from(count) > limits.files {
        return Err(Error(format!("An archive may contain at most {} files.", limits.files)));
    }
    let mut seen = HashSet::new();
    let (mut offset, mut total) = (u64::from(directory), 0u64);
    for _ in 0..count {
        if offset + 46 > length {
            return Err(damaged("The ZIP central directory is damaged."));
        }
        let header = read_at(file, offset, 46)?;
        if u32_at(&header, 0) != DIRECTORY_ENTRY {
            return Err(damaged("The ZIP central directory is damaged."));
        }
        let (flags, method) = (u16_at(&header, 8), u16_at(&header, 10));
        let (crc, compressed, size) = (u32_at(&header, 16), u32_at(&header, 20), u32_at(&header, 24));
        let (name_length, extra_length, comment_length) =
            (u16_at(&header, 28), u16_at(&header, 30), u16_at(&header, 32));
        let (attributes, local) = (u32_at(&header, 38), u32_at(&header, 42));
        // A name that runs past the end is cut there, as Buffer.subarray does.
        let name_end = (offset + 46 + u64::from(name_length)).min(length);
        let raw = read_at(file, offset + 46, usize::try_from(name_end.saturating_sub(offset + 46)).unwrap_or(0))?;
        let name = if flags & 0x800 != 0 {
            String::from_utf8_lossy(&raw).into_owned()
        } else {
            raw.iter().map(|byte| char::from(*byte)).collect()
        }
        .replace('\\', "/");
        offset += 46 + u64::from(name_length) + u64::from(extra_length) + u64::from(comment_length);
        if name.ends_with('/') || name.starts_with("__MACOSX/") {
            continue;
        }
        if flags & 1 != 0 {
            return Err("Encrypted ZIP entries are not supported.".into());
        }
        let mode = attributes >> 16;
        if mode & 0o170_000 == 0o120_000 {
            return Err(Error(format!("ZIP entry {name} is a symbolic link.")));
        }
        let path = rule(&name)?;
        if !seen.insert(path.clone()) {
            return Err(Error(format!("ZIP entry {path} appears twice.")));
        }
        if u64::from(size) > limits.file_bytes {
            return Err(Error(format!("{path} is larger than {} MiB.", limits.file_bytes as f64 / MIB)));
        }
        total += u64::from(size);
        if total > limits.total_bytes {
            return Err(Error(format!("An archive may hold at most {} MiB.", limits.total_bytes as f64 / MIB)));
        }
        let local = u64::from(local);
        let header = if local + 30 > length { None } else { Some(read_at(file, local, 30)?) };
        let Some(header) = header.filter(|header| u32_at(header, 0) == LOCAL_HEADER) else {
            return Err(damaged("A ZIP entry header is damaged."));
        };
        let data = local + 30 + u64::from(u16_at(&header, 26)) + u64::from(u16_at(&header, 28));
        if method != 0 && method != 8 {
            return Err(Error(format!("ZIP entry {path} uses an unsupported compression method.")));
        }
        let executable = mode & 0o111 != 0 && mode & 0o170_000 == 0o100_000;
        // Data that runs past the end is cut there (Buffer.subarray), and then does not match its size.
        let compressed = u64::from(compressed).min(length.saturating_sub(data));
        each(file, &Entry { path, executable, size: u64::from(size), compressed, method, crc, data })?;
    }
    Ok(())
}

/// Inflates (or copies) an entry into `out`. It stops at the declared size; data that is shorter, longer, not a
/// complete deflate stream or fails its CRC-32 is damaged. Errors of `out` are reported as they are.
pub fn extract<R: Read + Seek, W: Write>(file: &mut R, entry: &Entry, out: &mut W) -> Result<(), Error> {
    let damaged = || Error(format!("ZIP entry {} is damaged.", entry.path));
    let write_failed = |error: std::io::Error| Error(format!("Cannot write {}: {error}", entry.path));
    file.seek(SeekFrom::Start(entry.data)).map_err(|_| damaged())?;
    let mut input = file.take(entry.compressed);
    let mut crc = Crc::new();
    let mut written = 0u64;
    let mut buffer = vec![0u8; 64 * 1024];
    if entry.method == 0 {
        loop {
            let read = input.read(&mut buffer).map_err(|_| damaged())?;
            if read == 0 {
                break;
            }
            written += read as u64;
            if written > entry.size {
                return Err(damaged());
            }
            crc.update(&buffer[..read]);
            out.write_all(&buffer[..read]).map_err(write_failed)?;
        }
    } else {
        let mut inflater = Decompress::new(false);
        let mut output = vec![0u8; 64 * 1024];
        let (mut start, mut end, mut finished) = (0usize, 0usize, false);
        while !finished {
            if start == end {
                end = input.read(&mut buffer).map_err(|_| damaged())?;
                start = 0;
            }
            let (before_in, before_out) = (inflater.total_in(), inflater.total_out());
            let flush = if end == 0 { FlushDecompress::Finish } else { FlushDecompress::None };
            let status = inflater.decompress(&buffer[start..end], &mut output, flush).map_err(|_| damaged())?;
            let consumed = usize::try_from(inflater.total_in() - before_in).map_err(|_| damaged())?;
            let produced = usize::try_from(inflater.total_out() - before_out).map_err(|_| damaged())?;
            start += consumed;
            written += produced as u64;
            if written > entry.size {
                return Err(damaged());
            }
            crc.update(&output[..produced]);
            out.write_all(&output[..produced]).map_err(write_failed)?;
            finished = status == Status::StreamEnd;
            // The input ended before the stream did.
            if !finished && consumed == 0 && produced == 0 {
                return Err(damaged());
            }
        }
    }
    if written != entry.size || crc.sum() != entry.crc {
        return Err(damaged());
    }
    out.flush().map_err(write_failed)
}

/// Limits from the installer. The archive itself never exceeds the plugin request body limit.
#[derive(clap::Args, Debug)]
pub struct Unpack {
    length: u64,
    files: u64,
    file_bytes: u64,
    total_bytes: u64,
}

impl Unpack {
    pub fn run(self) -> Result<(), Error> {
        use std::cell::RefCell;
        use std::io::{self, BufWriter, Cursor};

        if self.length > aiws_contract::transfer::PLUGIN_ARCHIVE_BYTES {
            return Err("Plugin archive is too large.".into());
        }
        let mut archive = vec![0; self.length as usize];
        io::stdin().lock().read_exact(&mut archive).map_err(|error| Error(error.to_string()))?;
        use aiws_contract::transfer::plugin_limits as max;
        let limits = Limits {
            files: self.files.min(max::FILES),
            file_bytes: self.file_bytes.min(max::FILE_BYTES),
            total_bytes: self.total_bytes.min(max::TOTAL_BYTES),
        };
        let output = RefCell::new(BufWriter::new(io::stdout().lock()));
        let failed = |error: io::Error| Error(error.to_string());
        // Announce the original name before any later checks, so the installer's name policy reports the
        // first failure in archive order. Names and contents use little-endian u32 byte lengths.
        let result = read(
            &mut Cursor::new(archive),
            self.length,
            limits,
            |name| {
                let mut out = output.borrow_mut();
                out.write_all(&(name.len() as u32).to_le_bytes()).map_err(failed)?;
                out.write_all(name.as_bytes()).map_err(failed)?;
                archive_path(name).ok_or_else(|| Error(format!("ZIP entry {name} must stay inside the archive.")))
            },
            |file, entry| {
                let mut out = output.borrow_mut();
                out.write_all(&(entry.size as u32).to_le_bytes()).map_err(failed)?;
                out.write_all(&[u8::from(entry.executable)]).map_err(failed)?;
                extract(file, entry, &mut *out)
            },
        );
        output.into_inner().flush().map_err(failed)?;
        result
    }
}

/// The position of the end-of-central-directory record, searched backwards from the last possible position.
fn find_end<R: Read + Seek>(file: &mut R, length: u64) -> Result<Option<u64>, Error> {
    if length < 22 {
        return Ok(None);
    }
    let start = length.saturating_sub(END_SEARCH);
    let tail = read_at(file, start, usize::try_from(length - start).unwrap_or(0))?;
    Ok((0..=tail.len() - 22).rev().find(|&at| u32_at(&tail, at) == END_OF_DIRECTORY).map(|at| start + at as u64))
}

fn read_at<R: Read + Seek>(file: &mut R, offset: u64, length: usize) -> Result<Vec<u8>, Error> {
    let mut bytes = vec![0u8; length];
    file.seek(SeekFrom::Start(offset))
        .and_then(|_| file.read_exact(&mut bytes))
        .map_err(|_| Error::from("The ZIP central directory is damaged."))?;
    Ok(bytes)
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::Value;
    use std::io::Cursor;

    const PATHS: &str =
        include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/shared/contract/vectors/archive-paths.json"));
    const ARCHIVES: &str =
        include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../src/shared/contract/vectors/zip-archives.json"));

    #[test]
    fn archive_paths_follow_the_shared_vectors() {
        let vectors: Value = serde_json::from_str(PATHS).unwrap();
        for case in vectors["cases"].as_array().unwrap() {
            let value = case["value"].as_str().unwrap();
            assert_eq!(archive_path(value).as_deref(), case["path"].as_str(), "{value:?}");
        }
    }

    /// Reads a whole archive as `readZipEntries` does: every entry, with `archivePath` as the rule.
    fn read_all(bytes: &[u8], limits: Limits) -> Result<Vec<(String, Vec<u8>, bool)>, Error> {
        let mut file = Cursor::new(bytes);
        let rule = |name: &str| {
            archive_path(name).ok_or_else(|| Error(format!("ZIP entry {name} must stay inside the archive.")))
        };
        let mut files = Vec::new();
        read(&mut file, bytes.len() as u64, limits, rule, |file, entry| {
            let mut content = Vec::new();
            extract(file, entry, &mut content)?;
            files.push((entry.path.clone(), content, entry.executable));
            Ok(())
        })?;
        Ok(files)
    }

    #[test]
    fn archives_read_as_the_shared_vectors_say() {
        let vectors: Value = serde_json::from_str(ARCHIVES).unwrap();
        let base64 = base64::engine::general_purpose::STANDARD;
        for case in vectors["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let limit = |key: &str| case["limits"][key].as_u64().unwrap();
            let limits =
                Limits { files: limit("files"), file_bytes: limit("fileBytes"), total_bytes: limit("totalBytes") };
            let bytes = base64.decode(case["archive"].as_str().unwrap()).unwrap();
            let result = read_all(&bytes, limits);
            match case.get("error").and_then(Value::as_str) {
                Some(message) => assert_eq!(result.err(), Some(Error::from(message)), "{name}"),
                None => {
                    let files = result.unwrap_or_else(|error| panic!("{name}: {error}"));
                    let expected = case["files"].as_object().unwrap();
                    assert_eq!(files.len(), expected.len(), "{name}");
                    for (path, content, executable) in files {
                        let want = &expected[&path];
                        assert_eq!(base64.encode(&content), want["content"].as_str().unwrap(), "{name}: {path}");
                        assert_eq!(executable, want["executable"].as_bool().unwrap(), "{name}: {path}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_bomb_stops_at_its_declared_size_and_a_cut_stream_is_damaged() {
        let vectors: Value = serde_json::from_str(ARCHIVES).unwrap();
        let plain = vectors["cases"].as_array().unwrap().iter().find(|case| case["name"] == "files").unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(plain["archive"].as_str().unwrap()).unwrap();
        let mut file = Cursor::new(bytes.as_slice());
        let rule = |name: &str| Ok(name.to_owned());
        let mut listed = Vec::new();
        read(&mut file, bytes.len() as u64, RUN_INPUT_LIMITS, rule, |_, entry| {
            listed.push(entry.clone());
            Ok(())
        })
        .unwrap();
        let entry = listed.iter_mut().find(|entry| entry.method == 8 && entry.size > 1).unwrap();
        entry.size -= 1;
        assert!(extract(&mut file, entry, &mut Vec::new()).unwrap_err().0.ends_with("is damaged."));
        entry.size += 1;
        entry.compressed -= 1;
        assert!(extract(&mut file, entry, &mut Vec::new()).unwrap_err().0.ends_with("is damaged."));
    }
}

//! Writes the archives of run inputs and plugin folders. The service passes only its checked file list
//! (`shared/core/zip-archive.ts`), one JSON tuple per line. Version 2.0 ZIP with data descriptors lets
//! us stream each file in one pass to any output. Only central directory entries outlive their file.

use super::{DIRECTORY_ENTRY, END_OF_DIRECTORY, LOCAL_HEADER};
use flate2::{Compression, CrcReader, write::DeflateEncoder};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Component, Path};

// Archive path, source directory, file relative to that directory, checked length and owner execute bit.
type Source = (String, String, String, u32, bool);

fn small(value: usize) -> io::Result<u16> {
    u16::try_from(value).map_err(|_| io::Error::other("ZIP field is too long"))
}

fn size(value: u64) -> io::Result<u32> {
    u32::try_from(value).map_err(|_| io::Error::other("ZIP64 archives are not supported."))
}

/// Check the path again at the time of use, including the folders. Do not follow a link that replaced
/// an entry between the directory walk and packing. Reading also stops if a file has grown since then.
fn open(root: &str, relative: &str) -> io::Result<File> {
    let mut path = Path::new(root).to_owned();
    for part in Path::new(relative).components() {
        if !matches!(part, Component::Normal(_)) {
            return Err(io::Error::other("Invalid source path"));
        }
        path.push(part);
        if path.symlink_metadata()?.is_symlink() {
            return Err(io::Error::other(format!("Cannot pack a symbolic link: {relative}")));
        }
    }
    if !path.is_file() {
        return Err(io::Error::other(format!("Not a file: {relative}")));
    }
    File::open(path)
}

pub(crate) fn pack(list: impl Read, output: impl Write) -> io::Result<()> {
    let mut out = BufWriter::with_capacity(64 * 1024, output);
    let mut central = Vec::new();
    let mut count = 0usize;
    let mut offset = 0u64;
    for item in serde_json::Deserializer::from_reader(BufReader::new(list)).into_iter::<Source>() {
        let (name, root, relative, length, executable) = item?;
        let file = open(&root, &relative)?;
        let name_len = small(name.len())?;
        let mut local = [0u8; 30];
        local[..4].copy_from_slice(&LOCAL_HEADER.to_le_bytes());
        local[4] = 20;
        local[6..8].copy_from_slice(&0x0808u16.to_le_bytes()); // UTF-8, data descriptor
        local[8] = 8; // deflate
        local[26..28].copy_from_slice(&name_len.to_le_bytes());
        out.write_all(&local)?;
        out.write_all(name.as_bytes())?;

        let mut input = CrcReader::new(file.take(u64::from(length) + 1));
        let compressed = {
            let mut encoder = DeflateEncoder::new(&mut out, Compression::fast());
            if io::copy(&mut input, &mut encoder)? != u64::from(length) {
                return Err(io::Error::other(format!("File changed while packing: {name}")));
            }
            encoder.try_finish()?;
            size(encoder.total_out())?
        };
        let mut descriptor = [0u8; 16];
        descriptor[..4].copy_from_slice(&0x0807_4b50u32.to_le_bytes());
        descriptor[4..8].copy_from_slice(&input.crc().sum().to_le_bytes());
        descriptor[8..12].copy_from_slice(&compressed.to_le_bytes());
        descriptor[12..].copy_from_slice(&length.to_le_bytes());
        out.write_all(&descriptor)?;

        let mut entry = [0u8; 46];
        entry[..4].copy_from_slice(&DIRECTORY_ENTRY.to_le_bytes());
        entry[4..6].copy_from_slice(&0x0314u16.to_le_bytes()); // made on Unix
        entry[6..16].copy_from_slice(&local[4..14]);
        entry[16..28].copy_from_slice(&descriptor[4..]);
        entry[28..30].copy_from_slice(&name_len.to_le_bytes());
        let mode: u16 = if executable { 0o100755 } else { 0o100644 };
        entry[40..42].copy_from_slice(&mode.to_le_bytes());
        entry[42..].copy_from_slice(&size(offset)?.to_le_bytes());
        central.extend_from_slice(&entry);
        central.extend_from_slice(name.as_bytes());
        offset += (local.len() + name.len() + descriptor.len()) as u64 + u64::from(compressed);
        count += 1;
    }
    let count = small(count)?;
    let mut end = [0u8; 22];
    end[..4].copy_from_slice(&END_OF_DIRECTORY.to_le_bytes());
    end[8..10].copy_from_slice(&count.to_le_bytes());
    end[10..12].copy_from_slice(&count.to_le_bytes());
    end[12..16].copy_from_slice(&size(central.len() as u64)?.to_le_bytes());
    end[16..20].copy_from_slice(&size(offset)?.to_le_bytes());
    out.write_all(&central)?;
    out.write_all(&end)?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::{RUN_INPUT_LIMITS, extract, read};
    use crate::temp::TempFolder;
    use serde_json::json;
    use std::io::Cursor;

    #[test]
    fn streams_files_with_modes_and_detects_length_changes() {
        let folder = TempFolder::new("aiws-pack-").unwrap();
        let data = "Hello world".repeat(10_000);
        std::fs::write(folder.path().join("script"), &data).unwrap();
        let list = |name, length| json!([name, folder.path(), "script", length, true]).to_string();
        let mut output = Vec::new();
        let files = format!("{}\n{}", list("input/a", data.len()), list("skills/b", data.len()));
        pack(files.as_bytes(), &mut output).unwrap();
        assert!(output.len() < data.len());
        let mut names = Vec::new();
        read(
            &mut Cursor::new(&output),
            output.len() as u64,
            RUN_INPUT_LIMITS,
            |path| Ok(path.to_owned()),
            |file, entry| {
                let mut content = Vec::new();
                extract(file, entry, &mut content)?;
                assert_eq!(content, data.as_bytes());
                assert!(entry.executable);
                names.push(entry.path.clone());
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(names, ["input/a", "skills/b"]);
        for length in [data.len() - 1, data.len() + 1] {
            let error = pack(list("a", length).as_bytes(), io::sink()).unwrap_err();
            assert!(error.to_string().contains("changed while packing"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_replaced_parent() {
        let folder = TempFolder::new("aiws-pack-link-").unwrap();
        std::fs::write(folder.path().join("file"), "data").unwrap();
        std::os::unix::fs::symlink(folder.path(), folder.path().join("link")).unwrap();
        let list = json!(["data", folder.path(), "link/file", 4, false]).to_string();
        assert!(pack(list.as_bytes(), io::sink()).unwrap_err().to_string().contains("symbolic link"));
    }
}

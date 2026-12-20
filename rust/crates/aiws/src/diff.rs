//! Decode Git's NUL-delimited fields, never newline- or tab-split pathnames.
//! A blank field ends a section. Git cannot emit an empty path.
use aiws_contract::inspection::GIT_BYTES;
use indexmap::IndexMap;
use serde::Serialize;
use std::io::{self, BufRead, Write};

#[derive(Default, Serialize)]
struct Counts {
    additions: u64,
    deletions: u64,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Change {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binary: Option<bool>,
    #[serde(flatten)]
    counts: Counts,
}

#[derive(Serialize)]
struct File<'a> {
    path: &'a str,
    #[serde(flatten)]
    change: &'a Change,
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid or incomplete Git output")
}

struct Fields<R: BufRead>(io::Split<R>);

impl<R: BufRead> Fields<R> {
    fn field(&mut self) -> io::Result<Option<String>> {
        self.0.next().transpose().map(|field| {
            field.map(|bytes| {
                String::from_utf8(bytes).unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned())
            })
        })
    }

    fn path(&mut self) -> io::Result<String> {
        self.field()?.filter(|path| !path.is_empty()).ok_or_else(invalid)
    }

    fn name_status(&mut self, header: &str) -> io::Result<(String, Change)> {
        let code = header.rsplit(' ').next().and_then(|status| status.chars().next()).ok_or_else(invalid)?;
        let status = match code {
            'A' | 'C' => "added",
            'D' => "deleted",
            'R' => "renamed",
            'U' => "conflicted",
            _ => "modified",
        };
        let old = if matches!(code, 'R' | 'C') { Some(self.path()?) } else { None };
        let old_path = old.filter(|_| code == 'R');
        Ok((self.path()?, Change { status, old_path, ..Change::default() }))
    }

    // A rename emits a blank path following the two counts, then the old and new names.
    fn numstat(&mut self, field: &str) -> io::Result<(String, Counts, bool)> {
        let (add, rest) = field.split_once('\t').ok_or_else(invalid)?;
        let (remove, name) = rest.split_once('\t').ok_or_else(invalid)?;
        let path = if name.is_empty() {
            self.path()?;
            self.path()?
        } else {
            name.to_owned()
        };
        let binary = add == "-";
        let counts = if binary {
            Counts::default()
        } else {
            Counts { additions: add.parse().map_err(|_| invalid())?, deletions: remove.parse().map_err(|_| invalid())? }
        };
        Ok((path, counts, binary))
    }
}

fn inspect(input: impl BufRead, mut out: impl Write, totals_only: bool) -> io::Result<()> {
    // At most two previous command budgets for the combined raw+numstat pass,
    // plus one each for untracked paths and conflicts. Never return partial totals.
    let mut bounded = input.take(GIT_BYTES * 4 + 1);
    let mut fields = Fields((&mut bounded).split(0));
    let mut files = IndexMap::new();
    let mut total = Counts::default();
    while let Some(field) = fields.field()? {
        if field.is_empty() {
            break;
        }
        if field.starts_with(':') && !totals_only {
            let (path, change) = fields.name_status(&field)?;
            files.insert(path, change);
        } else {
            let (path, counts, binary) = fields.numstat(&field)?;
            if totals_only {
                total.additions += counts.additions;
                total.deletions += counts.deletions;
            } else if let Some(entry) = files.get_mut(&path) {
                entry.counts = counts;
                entry.binary = binary.then_some(true);
            }
        }
    }
    if !totals_only {
        while let Some(path) = fields.field()? {
            if path.is_empty() {
                break;
            }
            files.insert(path, Change { status: "untracked", ..Change::default() });
        }
        while let Some(path) = fields.field()? {
            if !path.is_empty() {
                files.entry(path).or_default().status = "conflicted";
            }
        }
    }
    if bounded.limit() == 0 {
        return Err(invalid());
    }
    for (path, change) in &files {
        total.additions += change.counts.additions;
        total.deletions += change.counts.deletions;
        serde_json::to_writer(&mut out, &File { path, change })?;
        writeln!(out)?;
    }
    serde_json::to_writer(&mut out, &total)?;
    writeln!(out)?;
    out.flush()
}

pub fn run(totals_only: bool) -> io::Result<()> {
    inspect(io::stdin().lock(), io::BufWriter::new(io::stdout().lock()), totals_only)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn result(input: &[u8], totals_only: bool) -> Vec<Value> {
        let mut output = Vec::new();
        inspect(input, &mut output, totals_only).unwrap();
        String::from_utf8(output).unwrap().lines().map(|row| serde_json::from_str(row).unwrap()).collect()
    }

    #[test]
    fn keeps_tabs_and_newlines_in_names_and_merges_conflicts() {
        let rows = result(
            b":a R100\0from\0to\nname\0:a M\0a\tb\0:a A\0bin\0\
                            3\t2\t\0from\0to\nname\0\
                            1\t0\ta\tb\0-\t-\tbin\0\0new\0\0a\tb\0",
            false,
        );
        assert_eq!(rows[0], json!({"path":"to\nname","status":"renamed","oldPath":"from","additions":3,"deletions":2}));
        assert_eq!(rows[1], json!({"path":"a\tb","status":"conflicted","additions":1,"deletions":0}));
        assert_eq!(rows[2]["binary"], true);
        assert_eq!(rows[3]["status"], "untracked");
        assert_eq!(rows[4], json!({"additions":4,"deletions":2}));
    }

    #[test]
    fn counts_renames_and_skips_binary_files_without_building_a_list() {
        let rows = result(b"5\t1\t\0from\0to\0-\t-\tbin\0", true);
        assert_eq!(rows, [json!({"additions":5,"deletions":1})]);
        assert!(inspect(&b":a R100\0from\0"[..], Vec::new(), false).is_err());
    }
}

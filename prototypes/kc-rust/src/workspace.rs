use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

use sha2::{Digest, Sha256};
use walkdir::WalkDir;

const EXCLUDE: [&str; 3] = [".git", ".kc-cli", "node_modules"];
const MAX_FILES: usize = 20_000;
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(PartialEq, Eq)]
struct Entry {
    kind: &'static str,
    size: u64,
    hash: String,
}

pub struct Snapshot {
    files: BTreeMap<String, Entry>,
    pub digest: String,
}

impl Snapshot {
    pub fn capture(root: &Path) -> io::Result<Self> {
        if !fs::symlink_metadata(root)?.is_dir() {
            return Err(io::Error::other("workspace root is no longer a directory"));
        }
        let mut files = BTreeMap::new();
        let entries = WalkDir::new(root)
            .min_depth(1)
            .into_iter()
            .filter_entry(|entry| {
                entry.depth() != 1
                    || !entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| EXCLUDE.contains(&name))
            });
        for entry in entries {
            let entry = entry?;
            let relative = entry.path().strip_prefix(root).map_err(io::Error::other)?;
            let relative = relative
                .to_str()
                .ok_or_else(|| io::Error::other("workspace path is not UTF-8"))?;
            if entry.file_type().is_dir() {
                continue;
            }
            if files.len() == MAX_FILES {
                return Err(io::Error::other(
                    "workspace exceeds the snapshot file limit",
                ));
            }
            let fingerprint = if entry.file_type().is_symlink() {
                let target = fs::read_link(entry.path())?;
                let target = target
                    .to_str()
                    .ok_or_else(|| io::Error::other("symlink target is not UTF-8"))?;
                Entry {
                    kind: "symlink",
                    size: target.encode_utf16().count() as u64,
                    hash: format!("link:{target}"),
                }
            } else if entry.file_type().is_file() {
                file_fingerprint(entry.path())?
            } else {
                return Err(io::Error::other(format!(
                    "unsupported workspace entry {relative}"
                )));
            };
            files.insert(relative.to_string(), fingerprint);
        }

        let mut hash = Sha256::new();
        hash.update("kc-workspace-v1\n");
        for name in EXCLUDE {
            hash.update(format!("x\0{name}\n"));
        }
        let mut ordered: Vec<_> = files.iter().collect();
        ordered.sort_unstable_by(|(left, _), (right, _)| {
            left.encode_utf16().cmp(right.encode_utf16())
        });
        for (path, entry) in ordered {
            hash.update(format!(
                "f\0{path}\0{}\0{}\0{}\n",
                entry.kind, entry.size, entry.hash
            ));
        }
        Ok(Self {
            files,
            digest: format!("sha256:{:x}", hash.finalize()),
        })
    }

    pub fn changes(&self, current: &Self) -> Vec<String> {
        let mut changed: Vec<_> = self
            .files
            .iter()
            .filter(|(path, before)| current.files.get(*path) != Some(*before))
            .map(|(path, _)| path.clone())
            .chain(
                current
                    .files
                    .keys()
                    .filter(|path| !self.files.contains_key(*path))
                    .cloned(),
            )
            .collect();
        changed.sort_unstable_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        changed
    }
}

fn file_fingerprint(path: &Path) -> io::Result<Entry> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
        return Err(io::Error::other(format!(
            "cannot snapshot {} as a bounded regular file",
            path.display()
        )));
    }
    let mut reader = (&file).take(MAX_FILE_BYTES + 1);
    let mut hash = Sha256::new();
    let size = io::copy(&mut reader, &mut hash)?;
    let after = file.metadata()?;
    if size != metadata.len() || after.len() != size || after.modified()? != metadata.modified()? {
        return Err(io::Error::other(format!(
            "{} changed while being read",
            path.display()
        )));
    }
    Ok(Entry {
        kind: "file",
        size,
        hash: format!("sha256:{:x}", hash.finalize()),
    })
}

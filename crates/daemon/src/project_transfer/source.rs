use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::process::Command;
use std::time::SystemTime;

#[derive(PartialEq, Eq)]
struct Snapshot {
    entry: Entry,
    modified: SystemTime,
    #[cfg(unix)]
    change: (i64, i64, u64),
}

#[cfg(unix)]
fn mode(meta: &fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o777
}

#[cfg(not(unix))]
fn mode(meta: &fs::Metadata) -> u32 {
    // Windows does not supply POSIX group/other permissions. Keep secrets private.
    match (meta.is_dir(), meta.permissions().readonly()) {
        (true, _) => 0o700,
        (_, true) => 0o400,
        _ => 0o600,
    }
}

fn snapshot(path: &Path, relative: String) -> Result<Snapshot> {
    let meta = checked!(fs::symlink_metadata(path));
    let kind = if is_link(&meta) {
        let link = checked!(fs::read_link(path));
        let Some(target) = link.to_str() else {
            return Err("Invalid symlink encoding".into());
        };
        #[cfg(windows)]
        let directory = std::os::windows::fs::FileTypeExt::is_symlink_dir(&meta.file_type());
        #[cfg(not(windows))]
        let directory = false;
        Kind::Link {
            target: target.replace(std::path::MAIN_SEPARATOR, "/"),
            directory,
        }
    } else if meta.is_dir() {
        Kind::Directory
    } else if meta.is_file() {
        Kind::File
    } else {
        return Err(format!(
            "Cannot transfer a socket, device or pipe: {relative}"
        ));
    };
    let size = if kind == Kind::File { meta.len() } else { 0 };
    Ok(Snapshot {
        entry: Entry {
            path: relative,
            mode: mode(&meta),
            size,
            kind,
        },
        modified: checked!(meta.modified()),
        #[cfg(unix)]
        change: {
            use std::os::unix::fs::MetadataExt;
            (meta.ctime(), meta.ctime_nsec(), meta.ino())
        },
    })
}

fn walk(root: &Path) -> Result<Vec<Snapshot>> {
    checked!(plain_directory(root));
    let mut entries = Vec::new();
    let mut pending = vec![String::new()];
    while let Some(parent) = pending.pop() {
        let directory = if parent.is_empty() {
            root.to_owned()
        } else {
            checked!(entry_path(root, &parent))
        };
        checked!(plain_directory(&directory));
        for item in checked!(fs::read_dir(directory)) {
            let item = checked!(item);
            let Ok(name) = item.file_name().into_string() else {
                return Err("Cannot transfer non-UTF-8 filenames".into());
            };
            if !name_ok(&name) {
                return Err(format!("Non-portable filename: {name}"));
            }
            let relative = if parent.is_empty() {
                name.clone()
            } else {
                format!("{parent}/{name}")
            };
            let file = checked!(snapshot(&item.path(), relative.clone()));
            if name == ".git" && file.entry.kind != Kind::Directory {
                return Err(format!(
                    "{relative} points outside its checkout. Linked Git worktrees and separate Git directories cannot be moved safely. Use a standalone checkout."
                ));
            }
            if matches!(
                relative.as_str(),
                ".git/worktrees" | ".git/objects/info/alternates" | ".git/commondir"
            ) {
                return Err("This repository shares Git data with other checkouts. Move a standalone checkout instead.".into());
            }
            if file.entry.kind == Kind::Directory {
                pending.push(relative);
            }
            entries.push(file);
        }
    }
    entries.sort_unstable_by(|a, b| a.entry.path.cmp(&b.entry.path));
    Ok(entries)
}

// Ask Git only about rebuildable candidates. An ignore rule alone isn't enough:
// a tracked file under an ignored folder must never disappear from the default copy.
fn rebuildable(root: &Path, path: &str) -> bool {
    if path.split('/').any(|part| part == ".git")
        || !matches!(
            path.rsplit('/').next(),
            Some("node_modules" | "target" | ".next" | ".turbo" | "__pycache__")
        )
    {
        return false;
    }
    let git = |args: &[&str]| {
        Command::new("git")
            .current_dir(root)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .args(["-c", "core.fsmonitor=false"])
            .args(args)
            .arg("--")
            .arg(path)
            .status()
    };
    matches!(git(&["check-ignore","-q"]), Ok(status) if status.success())
        && matches!(git(&["--literal-pathspecs","ls-files","--cached","--error-unmatch"]), Ok(status) if status.code() == Some(1))
}

// Windows has no executable mode bit. Recover it for tracked scripts from
// the Git index when copying a Windows checkout to a Unix machine.
#[cfg(windows)]
fn executable_files(root: &Path) -> HashSet<String> {
    let mut files = HashSet::new();
    if !root.join(".git").is_dir() {
        return files;
    }
    let Ok(output) = Command::new("git")
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["-c", "core.fsmonitor=false", "ls-files", "--stage", "-z"])
        .output()
    else {
        return files;
    };
    if output.status.success() {
        for record in output.stdout.split(|b| *b == 0) {
            if let Ok(row) = std::str::from_utf8(record)
                && row.starts_with("100755 ")
                && let Some((_, name)) = row.split_once('\t')
            {
                files.insert(name.to_owned());
            }
        }
    }
    files
}

pub(super) struct Source {
    #[cfg(windows)]
    executable: HashSet<String>,
    root: PathBuf,
    directory: TransferDir,
    entries: Vec<Snapshot>,
    pub total: Totals,
    pub mode: u32,
    pub folders: BTreeMap<String, Totals>,
    skipped: HashSet<String>,
    cursor: usize,
    offset: u64,
    hash: Sha256,
    done: bool,
    checked: bool,
    /// Held for as long as the source is, however the move ends.
    pub fetch_pause: Option<crate::fetch_pause::FetchPause>,
}

fn ancestors(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('/').filter_map(|(i, _)| path.get(..i))
}

impl Source {
    pub fn scan(root: PathBuf) -> Result<Self> {
        checked!(plain_directory(&root));
        if fs::symlink_metadata(root.join(".git")).is_err()
            && root
                .ancestors()
                .skip(1)
                .any(|dir| fs::symlink_metadata(dir.join(".git")).is_ok())
        {
            return Err("This project is inside a larger repository. Move the repository root to preserve Git history.".into());
        }
        let directory = checked!(TransferDir::open(&root));
        let entries = checked!(walk(&root));
        let mut total = Totals::default();
        let mut folders = BTreeMap::new();
        for file in &entries {
            let entry = &file.entry;
            let path = &entry.path;
            let parent = ancestors(path).find(|parent| folders.contains_key(*parent));
            if entry.kind == Kind::Directory {
                if parent.is_none() && rebuildable(&root, path) {
                    folders.insert(path.clone(), Totals::default());
                }
            } else {
                total.files += 1;
                total.bytes += entry.size;
                if let Some(folder) = parent.and_then(|p| folders.get_mut(p)) {
                    folder.files += 1;
                    folder.bytes += entry.size;
                }
            }
        }
        let mode = mode(&checked!(fs::symlink_metadata(&root)));
        let mut hash = Sha256::new();
        hash.update(mode.to_le_bytes());
        Ok(Self {
            #[cfg(windows)]
            executable: executable_files(&root),
            root,
            directory,
            entries,
            total,
            mode,
            folders,
            skipped: HashSet::new(),
            cursor: 0,
            offset: 0,
            hash,
            done: false,
            checked: false,
            fetch_pause: None,
        })
    }

    pub fn exclude(&mut self, skip: HashSet<String>) -> Result<()> {
        if self.cursor != 0
            || self.offset != 0
            || !skip.iter().all(|p| self.folders.contains_key(p))
        {
            return Err("Invalid exclusion list".into());
        }
        self.skipped = skip;
        Ok(())
    }

    pub(super) fn unchanged(&self) -> Result<()> {
        checked!(host_path(&self.root.to_string_lossy()));
        if self.entries != checked!(walk(&self.root))
            || self.mode != mode(&checked!(fs::symlink_metadata(&self.root)))
        {
            return Err(
                "The source project changed during transfer. Stop active writers and retry.".into(),
            );
        }
        Ok(())
    }

    pub fn read(&mut self) -> Result<Batch> {
        if self.done {
            return Err("Transfer finished".into());
        }
        checked!(host_path(&self.root.to_string_lossy()));
        let mut remaining = BYTES;
        let mut records = Vec::new();
        while let Some(file) = self.entries.get(self.cursor) {
            if remaining == 0 || records.len() >= RECORDS {
                break;
            }
            let entry = &file.entry;
            if self.skipped.contains(&entry.path)
                || ancestors(&entry.path).any(|p| self.skipped.contains(p))
            {
                self.cursor += 1;
                continue;
            }
            let path = checked!(entry_path(&self.root, &entry.path));
            if *file != checked!(snapshot(&path, entry.path.clone())) {
                return Err(format!("Source changed: {}", entry.path));
            }
            let n = (entry.size - self.offset).min(remaining as u64) as usize;
            let mut bytes = vec![0; n];
            if n > 0 {
                let mut input = checked!(self.directory.read(&entry.path));
                // A writer may have swapped the path between lstat and open. Check
                // the opened inode before reading any bytes.
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    let opened = checked!(input.metadata());
                    if (opened.ctime(), opened.ctime_nsec(), opened.ino()) != file.change {
                        return Err(format!("Source changed: {}", entry.path));
                    }
                }
                checked!(input.seek(SeekFrom::Start(self.offset)));
                checked!(input.read_exact(&mut bytes));
            }
            #[cfg(windows)]
            let entry = &{
                let mut portable = entry.clone();
                if portable.kind == Kind::File && self.executable.contains(&portable.path) {
                    portable.mode |= 0o100;
                }
                portable
            };
            checked!(update(&mut self.hash, entry, self.offset, &bytes));
            records.push(Record {
                entry: entry.clone(),
                offset: self.offset,
                data: STANDARD.encode(bytes),
            });
            self.offset += n as u64;
            remaining -= n;
            if self.offset == entry.size {
                self.cursor += 1;
                self.offset = 0;
            }
        }
        self.done = self.cursor == self.entries.len();
        Ok(Batch {
            records,
            checksum: checksum(&self.hash),
            done: self.done,
        })
    }

    pub fn check(&mut self) -> Result<String> {
        if !self.done {
            return Err("Source transfer incomplete".into());
        }
        checked!(self.unchanged());
        self.checked = true;
        Ok(checksum(&self.hash))
    }

    pub fn trash(self, verified: &str) -> Result<()> {
        if !self.checked || verified != checksum(&self.hash) {
            return Err("No verified transfer for this project".into());
        }
        checked!(self.unchanged());
        drop(self.directory);
        let home = checked!(crate::filesystem_rpc::expand_path("~", None));
        if home.starts_with(&self.root) || self.root.parent().is_none() {
            return Err("Cannot remove a home or system folder".into());
        }
        #[cfg(target_os = "macos")]
        let result = Command::new("osascript")
            .args([
                "-e",
                "on run argv",
                "-e",
                "tell application \"Finder\" to delete (POSIX file (item 1 of argv) as alias)",
                "-e",
                "end run",
            ])
            .arg(&self.root)
            .output();
        #[cfg(windows)]
        let result = Command::new("powershell.exe").env("KC_TRASH_PROJECT",&self.root)
            .args(["-NoProfile","-NonInteractive","-Command","$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:KC_TRASH_PROJECT,'OnlyErrorDialogs','SendToRecycleBin')"]).output();
        #[cfg(not(any(target_os = "macos", windows)))]
        let result = Command::new("gio")
            .args(["trash", "--"])
            .arg(&self.root)
            .output();
        if !matches!(result,Ok(output) if output.status.success()) {
            return Err(
                "Could not move the original to Trash. No permanent deletion was attempted.".into(),
            );
        }
        Ok(())
    }
}

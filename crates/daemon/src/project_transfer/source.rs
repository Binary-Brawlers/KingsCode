use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::process::{Command, Stdio};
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

impl Snapshot {
    /// A folder's own timestamps move whenever something inside it does, and its contents are
    /// compared one by one.
    fn same(&self, other: &Self) -> bool {
        self == other || (self.entry.kind == Kind::Directory && self.entry == other.entry)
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

/// Git and editors create and delete files all the time, so a walk skips what goes away under it.
fn vanished(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

fn list(root: &Path, relative: &str) -> Result<fs::ReadDir> {
    let directory = if relative.is_empty() {
        root.to_owned()
    } else {
        checked!(entry_path(root, relative))
    };
    checked!(plain_directory(&directory));
    fs::read_dir(directory).map_err(|e| e.to_string())
}

fn walk(root: &Path, skipped: &HashSet<String>) -> Result<Vec<Snapshot>> {
    checked!(plain_directory(root));
    let mut entries = Vec::new();
    let mut pending = vec![String::new()];
    while let Some(parent) = pending.pop() {
        let listing = match list(root, &parent) {
            Ok(listing) => listing,
            Err(_) if !parent.is_empty() && vanished(&root.join(&parent)) => continue,
            Err(message) => return Err(message),
        };
        for item in listing {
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
            if skipped.contains(&relative) {
                continue;
            }
            let file = match snapshot(&item.path(), relative.clone()) {
                Ok(file) => file,
                Err(_) if vanished(&item.path()) => continue,
                Err(message) => return Err(message),
            };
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

/// Folders that tools recreate. The copy leaves them out unless the user picks them.
fn build_folder(path: &str) -> bool {
    matches!(
        path.rsplit('/').next(),
        Some(
            "node_modules"
                | "bower_components"
                | "target"
                | "dist"
                | "build"
                | ".next"
                | ".nuxt"
                | ".output"
                | ".svelte-kit"
                | ".angular"
                | ".expo"
                | ".turbo"
                | ".parcel-cache"
                | ".gradle"
                | ".dart_tool"
                | "Pods"
                | "DerivedData"
                | "coverage"
                | ".venv"
                | "venv"
                | ".tox"
                | "__pycache__"
                | ".mypy_cache"
                | ".pytest_cache"
                | ".ruff_cache"
        )
    )
}

/// Other ignored folders can hold data nobody can rebuild, so they are copied unless the user
/// leaves them out. Smaller ones aren't worth asking about.
pub(super) const OPTIONAL_BYTES: u64 = 10 * 1024 * 1024;

fn git(root: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stderr(Stdio::null())
        .args(["-c", "core.fsmonitor=false"]);
    command
}

/// Every topmost folder Git ignores as a whole. A folder with a tracked file inside is not
/// listed, so that file never disappears from the default copy.
fn ignored_folders(root: &Path) -> HashSet<String> {
    let listing = git(root)
        .args([
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
        ])
        .output();
    let Ok(listing) = listing else {
        return HashSet::new();
    };
    // `target/*` with an exception for `target/keep` lists `target/` too, as long as everything
    // in it happens to be ignored. Keep the folders a rule names themselves.
    let mut candidates = Vec::new();
    for record in listing.stdout.split(|byte| *byte == 0) {
        if let Some(path) = record.strip_suffix(b"/") {
            candidates.extend_from_slice(path);
            candidates.push(0);
        }
    }
    if !listing.status.success() || candidates.is_empty() {
        return HashSet::new();
    }
    let check = git(root)
        .args(["check-ignore", "-z", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn();
    let Ok(mut check) = check else {
        return HashSet::new();
    };
    let input = check.stdin.take();
    // Git answers while it reads, so write from another thread.
    let output = std::thread::scope(|scope| {
        scope.spawn(move || {
            if let Some(mut input) = input {
                let _ = input.write_all(&candidates);
            }
        });
        check.wait_with_output()
    });
    match output {
        Ok(output) if output.status.success() => output
            .stdout
            .split(|byte| *byte == 0)
            .filter(|path| !path.is_empty())
            .filter_map(|path| std::str::from_utf8(path).ok().map(str::to_owned))
            .collect(),
        _ => HashSet::new(),
    }
}

/// The ignored folders of the project and of each repository nested in it, by repository. Git
/// does not look inside nested ones, and only they know which of their files are tracked.
struct Ignored(BTreeMap<String, HashSet<String>>);

impl Ignored {
    fn list(root: &Path, repositories: impl Iterator<Item = String>) -> Self {
        Self(
            repositories
                .map(|repository| {
                    let folders = if repository.is_empty() {
                        ignored_folders(root)
                    } else {
                        ignored_folders(&root.join(&repository))
                            .into_iter()
                            .map(|path| format!("{repository}/{path}"))
                            .collect()
                    };
                    (repository, folders)
                })
                .collect(),
        )
    }

    fn scan(root: &Path, entries: &[Snapshot]) -> Self {
        let nested = entries
            .iter()
            .filter_map(|file| file.entry.path.strip_suffix("/.git").map(str::to_owned));
        Self::list(root, std::iter::once(String::new()).chain(nested))
    }

    fn owner<'a>(&self, path: &'a str) -> &'a str {
        match ancestors(path)
            .filter(|parent| self.0.contains_key(*parent))
            .last()
        {
            Some(repository) => repository,
            None => "",
        }
    }

    /// Whether the repository around it ignores this very folder.
    fn topmost(&self, path: &str) -> bool {
        self.0
            .get(self.owner(path))
            .is_some_and(|folders| folders.contains(path))
    }

    fn contains(&self, path: &str) -> bool {
        self.0.get(self.owner(path)).is_some_and(|folders| {
            folders.contains(path) || ancestors(path).any(|parent| folders.contains(parent))
        })
    }

    fn holds_repository(&self, path: &str) -> bool {
        self.0.keys().any(|repository| {
            repository == path
                || repository
                    .strip_prefix(path)
                    .is_some_and(|rest| rest.starts_with('/'))
        })
    }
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
    /// What is left to send, parents before children, and how much of the first one went out.
    queue: VecDeque<Snapshot>,
    offset: u64,
    /// What the destination has.
    sent: BTreeMap<String, Snapshot>,
    /// Sent files that changed halfway, so the destination's copy is worthless.
    stale: HashSet<String>,
    pub total: Totals,
    pub mode: u32,
    /// Ignored folders the copy leaves out by default, and large ones it includes by default.
    pub folders: BTreeMap<String, Totals>,
    pub optional: BTreeMap<String, Totals>,
    skipped: HashSet<String>,
    ignored: Ignored,
    /// The app can send changed files again. Otherwise a change fails the copy.
    pub resend: bool,
    rounds: u32,
    seq: u64,
    hash: Sha256,
    pub done: bool,
    checked: bool,
    /// Held for as long as the source is, however the move ends.
    pub fetch_pause: Option<crate::fetch_pause::FetchPause>,
}

pub(super) enum Checked {
    Unchanged(String),
    Changed(Amendment),
}

/// How often the copy catches up with a project that keeps changing before it gives up.
const MAX_ROUNDS: u32 = 5;
const MAX_REMOVED: usize = 20_000;
const CHANGED: &str = "The source project changed during transfer. Stop active writers and retry.";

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
        let entries = checked!(walk(&root, &HashSet::new()));
        let ignored = Ignored::scan(&root, &entries);
        let mut total = Totals::default();
        let mut folders = BTreeMap::<String, Totals>::new();
        let mut optional = BTreeMap::<String, Totals>::new();
        for file in &entries {
            let entry = &file.entry;
            let path = &entry.path;
            let within = |set: &BTreeMap<String, Totals>| {
                ancestors(path)
                    .find(|parent| set.contains_key(*parent))
                    .map(str::to_owned)
            };
            let folder = within(&folders);
            let choice = within(&optional);
            if entry.kind == Kind::Directory {
                if folder.is_some() {
                    continue;
                }
                // A repository in there may hold work of its own, so ask instead of skipping it.
                let repository = ignored.holds_repository(path);
                if build_folder(path) && ignored.contains(path) && !repository {
                    // Counted once: the folder around it is no longer a choice of its own.
                    if let Some(choice) = choice {
                        optional.remove(&choice);
                    }
                    folders.insert(path.clone(), Totals::default());
                } else if ignored.topmost(path) && choice.is_none() {
                    optional.insert(path.clone(), Totals::default());
                }
                continue;
            }
            total.add(entry);
            if let Some(counts) = folder.and_then(|path| folders.get_mut(&path)) {
                counts.add(entry);
            }
            if let Some(counts) = choice.and_then(|path| optional.get_mut(&path)) {
                counts.add(entry);
            }
        }
        optional.retain(|_, counts| counts.bytes >= OPTIONAL_BYTES);
        let mode = mode(&checked!(fs::symlink_metadata(&root)));
        let mut hash = Sha256::new();
        hash.update(mode.to_le_bytes());
        Ok(Self {
            #[cfg(windows)]
            executable: executable_files(&root),
            root,
            directory,
            queue: entries.into(),
            offset: 0,
            sent: BTreeMap::new(),
            stale: HashSet::new(),
            total,
            mode,
            folders,
            optional,
            skipped: HashSet::new(),
            ignored,
            resend: false,
            rounds: 0,
            seq: 0,
            hash,
            done: false,
            checked: false,
            fetch_pause: None,
        })
    }

    pub fn exclude(&mut self, skip: HashSet<String>) -> Result<()> {
        if self.seq != 0
            || !skip
                .iter()
                .all(|p| self.folders.contains_key(p) || self.optional.contains_key(p))
        {
            return Err("Invalid exclusion list".into());
        }
        self.queue.retain(|file| {
            let path = &file.entry.path;
            !skip.contains(path) && !ancestors(path).any(|parent| skip.contains(parent))
        });
        self.skipped = skip;
        Ok(())
    }

    /// What the destination is missing, what it must drop first, and what it should end up with.
    /// Folders the copy leaves out may change freely.
    fn changes(&self) -> Result<(VecDeque<Snapshot>, Amendment)> {
        checked!(host_path(&self.root.to_string_lossy()));
        if self.mode != mode(&checked!(fs::symlink_metadata(&self.root))) {
            return Err(CHANGED.into());
        }
        // A folder left out must not hide a file that Git started to track.
        let owners: HashSet<_> = self
            .skipped
            .iter()
            .map(|path| self.ignored.owner(path).to_owned())
            .collect();
        let ignored = Ignored::list(&self.root, owners.into_iter());
        if self
            .skipped
            .iter()
            .any(|path| !ignored.contains(path) && !vanished(&self.root.join(path)))
        {
            return Err(CHANGED.into());
        }
        let mut total = Totals::default();
        let mut kept = HashSet::new();
        let mut queue = VecDeque::new();
        for file in checked!(walk(&self.root, &self.skipped)) {
            total.add(&file.entry);
            let path = &file.entry.path;
            let sent = self.sent.get(path);
            let same = sent.is_some_and(|sent| sent.same(&file)) && !self.stale.contains(path);
            // A folder takes new permissions in place.
            let folder = file.entry.kind == Kind::Directory
                && sent.is_some_and(|sent| sent.entry.kind == Kind::Directory);
            if same || folder {
                kept.insert(path.clone());
            }
            if !same {
                queue.push_back(file);
            }
        }
        let remove = self
            .sent
            .keys()
            .filter(|path| !kept.contains(*path))
            .cloned()
            .collect();
        Ok((queue, Amendment { remove, total }))
    }

    pub(super) fn unchanged(&self) -> Result<()> {
        let (queue, amendment) = checked!(self.changes());
        if queue.is_empty() && amendment.remove.is_empty() {
            Ok(())
        } else {
            Err(CHANGED.into())
        }
    }

    /// Whether the file in front still is what the scan or the last check saw.
    fn intact(&self, file: &Snapshot) -> Result<()> {
        let entry = &file.entry;
        let changed = || Err(format!("Source changed: {}", entry.path));
        // The destination needs the folder around it first.
        if let Some(parent) = ancestors(&entry.path).last()
            && !self.sent.contains_key(parent)
        {
            return changed();
        }
        let path = checked!(entry_path(&self.root, &entry.path));
        let now = checked!(snapshot(&path, entry.path.clone()));
        let folder = entry.kind == Kind::Directory && now.entry.kind == Kind::Directory;
        if now.same(file) || (folder && self.resend) {
            Ok(())
        } else {
            changed()
        }
    }

    fn chunk(&self, file: &Snapshot, length: usize) -> Result<Vec<u8>> {
        checked!(self.intact(file));
        let mut bytes = vec![0; length];
        if length > 0 {
            let mut input = checked!(self.directory.read(&file.entry.path));
            // A writer may have swapped the path between lstat and open. Check
            // the opened inode before reading any bytes.
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let opened = checked!(input.metadata());
                if (opened.ctime(), opened.ctime_nsec(), opened.ino()) != file.change {
                    return Err(format!("Source changed: {}", file.entry.path));
                }
            }
            checked!(input.seek(SeekFrom::Start(self.offset)));
            checked!(input.read_exact(&mut bytes));
        }
        Ok(bytes)
    }

    pub fn read(&mut self) -> Result<Batch> {
        if self.done {
            return Err("Transfer finished".into());
        }
        checked!(host_path(&self.root.to_string_lossy()));
        let mut remaining = BYTES;
        let mut records = Vec::new();
        while remaining > 0
            && records.len() < RECORDS
            && let Some(file) = self.queue.pop_front()
        {
            let entry = &file.entry;
            let n = (entry.size - self.offset).min(remaining as u64) as usize;
            let bytes = match self.chunk(&file, n) {
                Ok(bytes) => bytes,
                Err(message) if !self.resend => return Err(message),
                // The next check finds the new version and sends that.
                Err(_) if self.offset == 0 => continue,
                // The destination waits for the rest of the size it was told. Any bytes do,
                // because it drops this copy before the new version arrives.
                Err(_) => {
                    self.stale.insert(entry.path.clone());
                    vec![0; n]
                }
            };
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
                self.offset = 0;
                self.sent.insert(file.entry.path.clone(), file);
            } else {
                self.queue.push_front(file);
            }
        }
        self.done = self.queue.is_empty();
        let seq = self.seq;
        self.seq += 1;
        Ok(Batch {
            records,
            checksum: checksum(&self.hash),
            done: self.done,
            seq: Some(seq),
        })
    }

    pub fn check(&mut self) -> Result<Checked> {
        if !self.done {
            return Err("Source transfer incomplete".into());
        }
        let (queue, amendment) = checked!(self.changes());
        if queue.is_empty() && amendment.remove.is_empty() {
            self.checked = true;
            return Ok(Checked::Unchanged(checksum(&self.hash)));
        }
        if !self.resend || self.rounds >= MAX_ROUNDS || amendment.remove.len() > MAX_REMOVED {
            return Err(CHANGED.into());
        }
        self.rounds += 1;
        for path in &amendment.remove {
            self.sent.remove(path);
            self.stale.remove(path);
        }
        checked!(update_amendment(&mut self.hash, &amendment));
        self.queue = queue;
        self.done = false;
        Ok(Checked::Changed(amendment))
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

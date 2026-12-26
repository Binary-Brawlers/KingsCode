use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::io::{Read, Write};

fn empty_destination(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
        Ok(meta)
            if !is_link(&meta)
                && meta.is_dir()
                && checked!(fs::read_dir(path)).next().is_none() =>
        {
            Ok(true)
        }
        Ok(_) => Err("The destination exists. Choose an empty folder or a new path.".into()),
    }
}

fn mkdir(path: &Path) -> Result<()> {
    #[cfg_attr(windows, allow(unused_mut))]
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|e| e.to_string())
}

fn permissions(path: &Path, mode: u32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        checked!(fs::set_permissions(
            path,
            fs::Permissions::from_mode(mode & 0o777)
        ));
    }
    #[cfg(windows)]
    if mode & 0o200 == 0 && path.is_file() {
        let mut permissions = checked!(fs::symlink_metadata(path)).permissions();
        permissions.set_readonly(true);
        checked!(fs::set_permissions(path, permissions));
    }
    Ok(())
}

// Links are created last. Even a malicious subsequent record cannot write
// through a link created by this transfer.
fn link(stage: &TransferDir, root: &Path, entry: &Entry) -> Result<()> {
    let Kind::Link { target, directory } = &entry.kind else {
        return Ok(());
    };
    let path = checked!(entry_path(root, &entry.path));
    let mut resolved = path.clone();
    resolved.pop();
    for part in target.split('/') {
        match part {
            "." => {}
            ".." if resolved != root => {
                resolved.pop();
            }
            name if name_ok(name) => resolved.push(name),
            _ => {
                return Err(format!(
                    "Symlink points outside the project: {}",
                    entry.path
                ));
            }
        }
    }
    // POSIX symlinks carry no type. Infer Windows directory links only
    // from the already staged real directories.
    let directory = *directory
        || (cfg!(windows) && fs::symlink_metadata(resolved).is_ok_and(|meta| meta.is_dir()));
    checked!(stage.link(target, &entry.path, directory));
    Ok(())
}

pub(super) struct Receiver {
    destination: PathBuf,
    stage: PathBuf,
    mode: u32,
    total: Totals,
    pub progress: Totals,
    entries: Vec<Entry>,
    pending: Option<fs::File>,
    offset: u64,
    hash: Sha256,
    done: bool,
    published: bool,
}

impl Drop for Receiver {
    fn drop(&mut self) {
        if !self.published && host_path(&self.stage.to_string_lossy()).is_ok() {
            self.pending.take();
            // A late failure can happen after restoring read-only directory modes.
            #[cfg(unix)]
            if plain_directory(&self.stage).is_ok() {
                let _ = permissions(&self.stage, 0o700);
                for entry in &self.entries {
                    if entry.kind == Kind::Directory
                        && let Ok(path) = entry_path(&self.stage, &entry.path)
                        && plain_directory(&path).is_ok()
                    {
                        let _ = permissions(&path, 0o700);
                    }
                }
            }
            #[cfg(windows)]
            if plain_directory(&self.stage).is_ok()
                && let Ok(dir) = TransferDir::open(&self.stage)
            {
                for entry in &self.entries {
                    if entry.kind == Kind::File
                        && entry.mode & 0o200 == 0
                        && let Ok(path) = entry_path(&self.stage, &entry.path)
                        && let Ok(meta) = fs::symlink_metadata(path)
                        && meta.is_file()
                        && !is_link(&meta)
                    {
                        let mut perms = meta.permissions();
                        #[allow(clippy::permissions_set_readonly_false)] // Windows only.
                        perms.set_readonly(false);
                        let _ = dir.set_permissions(&entry.path, perms);
                    }
                }
            }
            let _ = fs::remove_dir_all(&self.stage);
        }
    }
}

impl Receiver {
    pub fn begin(destination: PathBuf, total: Totals, mode: u32) -> Result<Self> {
        let Some(parent) = destination.parent() else {
            return Err("Invalid destination".into());
        };
        checked!(plain_directory(parent));
        checked!(empty_destination(&destination));
        if checked!(fs4::available_space(parent)) < total.bytes {
            return Err("Insufficient free disk space on the destination machine".into());
        }
        let stage = parent.join(format!(".kingscode-transfer-{}", Uuid::new_v4()));
        checked!(mkdir(&stage));
        let mut hash = Sha256::new();
        hash.update(mode.to_le_bytes());
        Ok(Self {
            destination,
            stage,
            mode,
            total,
            progress: Totals::default(),
            entries: Vec::new(),
            pending: None,
            offset: 0,
            hash,
            done: false,
            published: false,
        })
    }

    pub fn write(&mut self, batch: Batch) -> Result<()> {
        checked!(host_path(&self.stage.to_string_lossy()));
        if self.done || batch.records.len() > RECORDS {
            return Err("Unexpected transfer batch".into());
        }
        checked!(plain_directory(&self.stage));
        let dir = checked!(TransferDir::open(&self.stage));
        let mut remaining = BYTES;
        for Record {
            entry,
            offset,
            data,
        } in batch.records
        {
            if offset != self.offset || data.len() > BYTES * 2 {
                return Err("Invalid transfer offset or length".into());
            }
            let Ok(bytes) = STANDARD.decode(data) else {
                return Err("Invalid transfer encoding".into());
            };
            if bytes.len() > remaining
                || bytes.len() as u64 > entry.size.saturating_sub(offset)
                || (entry.kind != Kind::File && entry.size != 0)
                || (bytes.is_empty() && entry.size != 0)
            {
                return Err("Invalid transfer length".into());
            }
            remaining -= bytes.len();
            if offset == 0 {
                checked!(entry_path(&self.stage, &entry.path));
                match entry.kind {
                    Kind::Directory => checked!(dir.create_dir(&entry.path)),
                    Kind::Link { .. } => {}
                    Kind::File => self.pending = Some(checked!(dir.create_file(&entry.path))),
                }
                self.entries.push(entry.clone());
            } else if self.entries.last() != Some(&entry) {
                return Err("Unexpected file continuation".into());
            }
            if let Some(file) = &mut self.pending {
                checked!(file.write_all(&bytes));
            }
            checked!(update(&mut self.hash, &entry, offset, &bytes));
            self.offset += bytes.len() as u64;
            self.progress.bytes += bytes.len() as u64;
            if self.offset == entry.size {
                self.pending.take();
                self.offset = 0;
                if entry.kind != Kind::Directory {
                    self.progress.files += 1;
                }
            }
            if self.progress.files > self.total.files || self.progress.bytes > self.total.bytes {
                return Err("Transfer exceeds its declared size".into());
            }
        }
        if checksum(&self.hash) != batch.checksum {
            return Err("Transfer checksum mismatch".into());
        }
        if batch.done {
            checked!(self.verify(&dir, &batch.checksum));
        }
        self.done = batch.done;
        Ok(())
    }

    // Hash the actual staged bytes, independently of the relay and write buffer.
    fn verify(&self, dir: &TransferDir, expected: &str) -> Result<()> {
        let mut hash = Sha256::new();
        hash.update(self.mode.to_le_bytes());
        let mut buffer = vec![0; BYTES];
        for entry in &self.entries {
            let path = checked!(entry_path(&self.stage, &entry.path));
            checked!(update(&mut hash, entry, 0, &[]));
            match entry.kind {
                Kind::Directory => checked!(plain_directory(&path)),
                Kind::Link { .. } => {}
                Kind::File => {
                    let meta = checked!(fs::symlink_metadata(&path));
                    if !meta.is_file() || is_link(&meta) || meta.len() != entry.size {
                        return Err("Staged file changed".into());
                    }
                    let mut file = checked!(dir.read(&entry.path));
                    loop {
                        let n = checked!(file.read(&mut buffer));
                        if n == 0 {
                            break;
                        }
                        if let Some(bytes) = buffer.get(..n) {
                            hash.update(bytes);
                        }
                    }
                }
            }
        }
        if checksum(&hash) != expected {
            return Err("Staged project checksum mismatch".into());
        }
        Ok(())
    }

    pub fn commit(mut self, expected: &str) -> Result<PathBuf> {
        if !self.done
            || self.pending.is_some()
            || self.progress != self.total
            || checksum(&self.hash) != expected
        {
            return Err("Incomplete transfer or checksum mismatch".into());
        }

        checked!(host_path(&self.stage.to_string_lossy()));
        checked!(plain_directory(&self.stage));
        let dir = checked!(TransferDir::open(&self.stage));
        for entry in &self.entries {
            checked!(link(&dir, &self.stage, entry));
        }
        for entry in self.entries.iter().rev() {
            if !matches!(entry.kind, Kind::Link { .. }) {
                let path = checked!(entry_path(&self.stage, &entry.path));
                if is_link(&checked!(fs::symlink_metadata(&path))) {
                    return Err("Unexpected symlink".into());
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    checked!(dir.set_permissions(
                        &entry.path,
                        fs::Permissions::from_mode(entry.mode & 0o777)
                    ));
                }
                #[cfg(windows)]
                checked!(permissions(&path, entry.mode));
            }
        }
        drop(dir);
        checked!(plain_directory(&self.stage));
        checked!(permissions(&self.stage, self.mode));
        checked!(host_path(&self.destination.to_string_lossy()));
        let existed = checked!(empty_destination(&self.destination));
        // Unix rename atomically replaces only an empty directory. Windows
        // cannot replace directories, so restore the empty folder on failure.
        if cfg!(windows) && existed {
            checked!(fs::remove_dir(&self.destination));
        }
        if let Err(e) = fs::rename(&self.stage, &self.destination) {
            if cfg!(windows) && existed {
                let _ = fs::create_dir(&self.destination);
            }
            return Err(e.to_string());
        }
        self.published = true;
        Ok(self.destination.clone())
    }
}

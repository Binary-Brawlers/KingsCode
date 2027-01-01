//! Opens a file that must stay inside an approved folder.
//!
//! Checking a path and opening it afterwards leaves a gap in which a folder can be swapped for a
//! link. Here the folder itself is opened, and the file relative to it, so a path that leaves the
//! folder fails to open.

use std::io::{Error, ErrorKind, Result};
use std::path::{Path, PathBuf};

use cap_std::ambient_authority;
use cap_std::fs::Dir;

/// Opens `path`, a resolved path inside `root`, for reading.
///
/// # Errors
/// When `path` is not inside `root`, is not a regular file, or cannot be opened.
pub(crate) async fn open(root: &Path, path: &Path) -> Result<tokio::fs::File> {
    let relative = match path.strip_prefix(root) {
        Ok(relative) => relative.to_path_buf(),
        Err(_) => {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                "outside the folder",
            ));
        }
    };
    let root = root.to_path_buf();
    match tokio::task::spawn_blocking(move || open_in(&root, &relative)).await {
        Ok(Ok(file)) => Ok(tokio::fs::File::from_std(file)),
        Ok(Err(err)) => Err(err),
        Err(err) => Err(Error::other(err)),
    }
}

fn open_in(root: &Path, relative: &PathBuf) -> Result<std::fs::File> {
    let dir = match Dir::open_ambient_dir(root, ambient_authority()) {
        Ok(dir) => dir,
        Err(err) => return Err(err),
    };
    // Opening a pipe would wait for a writer.
    match dir.metadata(relative) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Err(Error::new(ErrorKind::InvalidInput, "not a regular file")),
        Err(err) => return Err(err),
    }
    let file = match dir.open(relative) {
        Ok(file) => file.into_std(),
        Err(err) => return Err(err),
    };
    match file.metadata() {
        Ok(meta) if meta.is_file() => Ok(file),
        Ok(_) => Err(Error::new(ErrorKind::InvalidInput, "not a regular file")),
        Err(err) => Err(err),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::open_in;
    use std::path::PathBuf;

    #[test]
    fn a_link_out_of_the_folder_is_not_followed() {
        let dir = match tempfile::tempdir() {
            Ok(dir) => dir,
            Err(err) => panic!("tempdir: {err}"),
        };
        let root = dir.path().join("root");
        let outside = dir.path().join("outside");
        for folder in [root.join("docs"), outside.clone()] {
            if let Err(err) = std::fs::create_dir_all(folder) {
                panic!("create folder: {err}");
            }
        }
        for file in [root.join("docs/note.md"), outside.join("note.md")] {
            if let Err(err) = std::fs::write(file, "text") {
                panic!("write file: {err}");
            }
        }
        assert!(open_in(&root, &PathBuf::from("docs/note.md")).is_ok());

        // The folder is swapped for a link after its path was approved.
        if let Err(err) = std::fs::remove_dir_all(root.join("docs")) {
            panic!("remove folder: {err}");
        }
        if let Err(err) = std::os::unix::fs::symlink(&outside, root.join("docs")) {
            panic!("link folder: {err}");
        }
        assert!(open_in(&root, &PathBuf::from("docs/note.md")).is_err());
    }
}

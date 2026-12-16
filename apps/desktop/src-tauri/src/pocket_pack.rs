//! Installs the pinned English Pocket TTS model, tokenizer and Alba voice.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::{AsyncWriteExt, BufWriter};

struct Asset {
    name: &'static str,
    url: &'static str,
    bytes: u64,
    sha256: &'static str,
}

const MODEL: Asset = Asset {
    name: "model.safetensors",
    url: "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/a7056f505a4a8ca72d8b5fb1440071d6f1a35739/languages/english/model.safetensors",
    bytes: 219_029_196,
    sha256: "4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d",
};
const TOKENIZER: Asset = Asset {
    name: "tokenizer.json",
    url: "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/00eac05ed3d16bdc3f6b5d598874019c34a89214/languages/english/tokenizer.json",
    bytes: 245_020,
    sha256: "f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687",
};
const ALBA: Asset = Asset {
    name: "alba.safetensors",
    url: "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/a3055dcb533cf2ec90458008a01e7cef550bae2a/languages/english/embeddings/alba.safetensors",
    bytes: 6_244_152,
    sha256: "4206b7194018c7e345e5cfd99f147caad36285df858ea153d0188c40d9f261e5",
};
const ASSETS: [Asset; 3] = [MODEL, TOKENIZER, ALBA];

/// Combined download size in bytes.
pub(crate) const TOTAL_BYTES: u64 = MODEL.bytes + TOKENIZER.bytes + ALBA.bytes;

/// Checks regular file sizes without rehashing the model on each status request.
pub(crate) fn ready(dir: &Path) -> bool {
    ASSETS.iter().all(|asset| {
        dir.join(asset.name)
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() == asset.bytes)
    })
}

impl Asset {
    fn partial_path(&self, dir: &Path) -> PathBuf {
        dir.join(format!("{}.part", self.name))
    }

    fn verify(&self, bytes: u64, hash: Sha256) -> Result<(), String> {
        if bytes != self.bytes {
            return Err(format!("Expected {} bytes, received {bytes}", self.bytes));
        }
        if format!("{:x}", hash.finalize()) != self.sha256 {
            return Err("SHA-256 mismatch".into());
        }
        Ok(())
    }

    /// Stage a bounded download. Only the caller publishes verified files.
    async fn download(
        &self,
        client: &reqwest::Client,
        dir: &Path,
        progress: impl Fn(u64),
    ) -> Result<(), String> {
        let mut response = match client.get(self.url).send().await {
            Ok(response) => response,
            Err(error) => return Err(error.without_url().to_string()),
        };
        if !response.status().is_success() {
            return Err(format!("HTTP {}", response.status()));
        }
        if response
            .content_length()
            .is_some_and(|size| size != self.bytes)
        {
            return Err("Unexpected download size".into());
        }

        // Synchronous creation keeps a dropped future from creating a file after cleanup.
        let file = match fs::File::create_new(self.partial_path(dir)) {
            Ok(file) => file,
            Err(error) => return Err(error.to_string()),
        };
        let mut writer = BufWriter::new(tokio::fs::File::from_std(file));
        let mut hash = Sha256::new();
        let mut bytes = 0;
        loop {
            let chunk = match response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(error) => return Err(error.without_url().to_string()),
            };
            bytes += chunk.len() as u64;
            if bytes > self.bytes {
                return Err("Download exceeds expected size".into());
            }
            if let Err(error) = writer.write_all(&chunk).await {
                return Err(error.to_string());
            }
            hash.update(&chunk);
            progress(bytes);
        }
        if let Err(error) = writer.flush().await {
            return Err(error.to_string());
        }
        self.verify(bytes, hash)
    }
}

/// Reports cumulative bytes. Serialize installs per directory and call
/// `clean_partial` after cancellation or failure. Renames are atomic per file.
pub(crate) async fn install(
    dir: &Path,
    progress: impl Fn(u64) + Send + Sync,
) -> Result<(), String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = match reqwest::Client::builder()
        .https_only(true)
        .read_timeout(Duration::from_secs(60))
        .build()
    {
        Ok(client) => client,
        Err(error) => return Err(error.to_string()),
    };
    if let Err(error) = fs::create_dir_all(dir) {
        return Err(error.to_string());
    }
    clean_partial(dir);
    let mut completed = 0;
    for asset in &ASSETS {
        if let Err(error) = asset
            .download(&client, dir, |bytes| progress(completed + bytes))
            .await
        {
            return Err(format!("Failed to download {}: {error}", asset.name));
        }
        completed += asset.bytes;
    }
    // No await points between verification and publication.
    for asset in &ASSETS {
        if let Err(error) = fs::rename(asset.partial_path(dir), dir.join(asset.name)) {
            return Err(format!("Failed to install {}: {error}", asset.name));
        }
    }
    Ok(())
}

/// Best-effort cleanup of the three staging paths only.
pub(crate) fn clean_partial(dir: &Path) {
    for asset in &ASSETS {
        let _ = fs::remove_file(asset.partial_path(dir));
    }
}

/// Starts the name of the temporary config file each utterance writes next to the pack.
pub(crate) const CONFIG_PREFIX: &str = ".pocket-config-";

/// Whether `name` is a temporary utterance config: ours, or one from builds that used
/// tempfile's default `.tmp` prefix. One outlives its utterance only if the app quits mid-reply.
fn is_utterance_config(name: &str) -> bool {
    (name.starts_with(CONFIG_PREFIX) || name.starts_with(".tmp")) && name.ends_with(".yaml")
}

/// Removes pack files, any interrupted downloads and leftover utterance configs. Missing paths
/// are harmless.
pub(crate) fn remove(dir: &Path) -> Result<(), String> {
    let leftovers: Vec<PathBuf> = match fs::read_dir(dir) {
        Ok(entries) => entries
            .flatten()
            .filter(|entry| entry.file_name().to_str().is_some_and(is_utterance_config))
            .map(|entry| entry.path())
            .collect(),
        Err(_) => Vec::new(),
    };
    let pack = ASSETS
        .iter()
        .flat_map(|asset| [dir.join(asset.name), asset.partial_path(dir)]);
    for path in pack.chain(leftovers) {
        if let Err(error) = fs::remove_file(&path)
            && error.kind() != ErrorKind::NotFound
        {
            return Err(format!("Failed to remove {}: {error}", path.display()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verification_requires_both_size_and_digest() {
        let asset = Asset {
            bytes: 3,
            sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            ..MODEL
        };
        let hash = Sha256::new().chain_update(b"abc");
        assert!(asset.verify(3, hash.clone()).is_ok());
        assert!(asset.verify(2, hash).is_err());
        assert!(asset.verify(3, Sha256::new().chain_update(b"abd")).is_err());
    }

    #[test]
    fn readiness_and_cleanup_are_scoped_to_pack_files() {
        let directory = match tempfile::tempdir() {
            Ok(directory) => directory,
            Err(error) => panic!("{error}"),
        };
        let dir = directory.path();
        let unrelated = dir.join("other.part");
        assert!(fs::write(&unrelated, b"keep").is_ok());
        assert_eq!(TOTAL_BYTES, 225_518_368);
        for asset in &ASSETS {
            assert!(!ready(dir));
            assert!(fs::write(asset.partial_path(dir), b"partial").is_ok());
            let file = match fs::File::create(dir.join(asset.name)) {
                Ok(file) => file,
                Err(error) => panic!("{error}"),
            };
            assert!(file.set_len(asset.bytes).is_ok());
        }
        clean_partial(dir);
        assert!(ready(dir));
        assert!(ASSETS.iter().all(|asset| !asset.partial_path(dir).exists()));
        assert!(fs::write(dir.join(TOKENIZER.name), b"short").is_ok());
        assert!(!ready(dir));
        assert!(fs::write(ALBA.partial_path(dir), b"partial").is_ok());
        let leftover = dir.join(format!("{CONFIG_PREFIX}a1B2c3.yaml"));
        let legacy_leftover = dir.join(".tmpX9y8Z7.yaml");
        let unrelated_yaml = dir.join("settings.yaml");
        for path in [&leftover, &legacy_leftover, &unrelated_yaml] {
            assert!(fs::write(path, b"config").is_ok());
        }
        assert_eq!(remove(dir), Ok(()));
        assert!(!leftover.exists());
        assert!(!legacy_leftover.exists());
        assert!(unrelated_yaml.is_file());
        assert_eq!(remove(dir), Ok(()));
        for asset in &ASSETS {
            assert!(!dir.join(asset.name).exists());
            assert!(!asset.partial_path(dir).exists());
        }
        assert!(unrelated.is_file());
    }
}

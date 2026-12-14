//! Desktop-only English speech. Reply text goes over stdin and audio returns over stdout.
//! The signed sidecar exits after each utterance, so idle bots retain no model memory.

use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use parking_lot::Mutex;
use serde::Serialize;
use tokio::{io::AsyncWriteExt, process::Command, sync::oneshot};

use crate::pocket_pack;

pub(crate) struct PocketVoice {
    dir: PathBuf,
    // Removal must wait for the current child to release its files, especially on Windows.
    access: tokio::sync::Mutex<()>,
    download: Mutex<Option<oneshot::Sender<()>>>,
    progress: AtomicU64,
    speech: Mutex<Option<(String, oneshot::Sender<()>)>>,
}

impl PocketVoice {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            access: tokio::sync::Mutex::new(()),
            download: Mutex::new(None),
            progress: AtomicU64::new(0),
            speech: Mutex::new(None),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PackStatus {
    installed: bool,
    total_bytes: u64,
    downloaded: Option<u64>,
}

fn executable() -> Result<PathBuf, String> {
    let suffix = std::env::consts::EXE_SUFFIX;
    #[cfg(debug_assertions)]
    {
        let target = env!("KINGS_CODE_TARGET");
        let staged = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(format!("pocket-tts-{target}{suffix}"));
        if staged.is_file() {
            return Ok(staged);
        }
    }
    if let Ok(app) = std::env::current_exe() {
        let bundled = app.with_file_name(format!("pocket-tts{suffix}"));
        if bundled.is_file() {
            return Ok(bundled);
        }
    }
    Err("This desktop build does not include Pocket TTS.".into())
}

#[tauri::command]
pub(crate) fn pocket_status(state: tauri::State<'_, PocketVoice>) -> Result<PackStatus, String> {
    if let Err(error) = executable() {
        return Err(error);
    }
    let downloaded = state
        .download
        .lock()
        .as_ref()
        .map(|_| state.progress.load(Ordering::Relaxed));
    Ok(PackStatus {
        installed: pocket_pack::ready(&state.dir),
        total_bytes: pocket_pack::TOTAL_BYTES,
        downloaded,
    })
}

/// Returns false when the user cancelled the download.
#[tauri::command]
pub(crate) async fn pocket_install(state: tauri::State<'_, PocketVoice>) -> Result<bool, String> {
    if let Err(error) = executable() {
        return Err(error);
    }
    let Ok(_access) = state.access.try_lock() else {
        return Err("Pocket TTS is busy. Try again in a moment.".into());
    };
    if pocket_pack::ready(&state.dir) {
        return Ok(true);
    }
    let (cancel, cancelled) = oneshot::channel();
    state.progress.store(0, Ordering::Relaxed);
    *state.download.lock() = Some(cancel);
    let result = tokio::select! {
        _ = cancelled => Ok(false),
        result = pocket_pack::install(&state.dir, |bytes| state.progress.store(bytes, Ordering::Relaxed)) => result.map(|()| true),
    };
    pocket_pack::clean_partial(&state.dir);
    state.download.lock().take();
    result
}

#[tauri::command]
pub(crate) fn pocket_cancel_install(state: tauri::State<'_, PocketVoice>) {
    if let Some(cancel) = state.download.lock().take() {
        let _ = cancel.send(());
    }
}

#[tauri::command]
pub(crate) async fn pocket_remove(state: tauri::State<'_, PocketVoice>) -> Result<(), String> {
    if state.download.lock().is_some() {
        return Err("Cancel the voice download first.".into());
    }
    if let Some((_, stop)) = state.speech.lock().take() {
        let _ = stop.send(());
    }
    let _access = state.access.lock().await;
    pocket_pack::remove(&state.dir)
}

#[tauri::command]
pub(crate) fn pocket_stop(state: tauri::State<'_, PocketVoice>, request_id: String) {
    let mut active = state.speech.lock();
    if active.as_ref().is_some_and(|(id, _)| id == &request_id)
        && let Some((_, stop)) = active.take()
    {
        let _ = stop.send(());
    }
}

#[tauri::command]
pub(crate) async fn pocket_synthesize(
    state: tauri::State<'_, PocketVoice>,
    request_id: String,
    text: String,
) -> Result<tauri::ipc::Response, String> {
    if request_id.is_empty()
        || request_id.len() > 64
        || text.trim().is_empty()
        || text.chars().count() > 240
    {
        return Err("Invalid speech request.".into());
    }
    let (stop, stopped) = oneshot::channel();
    {
        let mut active = state.speech.lock();
        if active.is_some() || state.download.lock().is_some() {
            return Err("Pocket TTS is busy.".into());
        }
        *active = Some((request_id.clone(), stop));
    }
    let _access = state.access.lock().await;
    let result = tokio::select! {
        biased;
        _ = stopped => Err("Speech cancelled.".into()),
        _ = tokio::time::sleep(Duration::from_secs(60)) => Err("Speech timed out.".into()),
        audio = synthesize(&state.dir, &text) => audio.map(tauri::ipc::Response::new),
    };
    let mut active = state.speech.lock();
    if active.as_ref().is_some_and(|(id, _)| id == &request_id) {
        active.take();
    }
    result
}

async fn synthesize(dir: &Path, text: &str) -> Result<Vec<u8>, String> {
    if !pocket_pack::ready(dir) {
        return Err("Download the Pocket TTS voice pack first.".into());
    }
    let binary = match executable() {
        Ok(path) => path,
        Err(error) => return Err(error),
    };
    // Use a private config containing only relative local paths. The CLI defaults fetch remote weights.
    let mut config = match tempfile::Builder::new().suffix(".yaml").tempfile_in(dir) {
        Ok(file) => file,
        Err(error) => return Err(error.to_string()),
    };
    if let Err(error) = config.write_all(include_bytes!("pocket-english.yaml")) {
        return Err(error.to_string());
    }
    let mut command = Command::new(binary);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = match command
        .current_dir(dir)
        .args(["generate", "--quiet", "--quantize", "--config"])
        .arg(config.path())
        .args([
            "--voice",
            "alba.safetensors",
            "--text",
            "-",
            "--output-path",
            "-",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return Err(format!("Couldn't start Pocket TTS: {error}")),
    };
    let Some(mut input) = child.stdin.take() else {
        return Err("Couldn't open speech input.".into());
    };
    if let Err(error) = input.write_all(text.as_bytes()).await {
        return Err(error.to_string());
    }
    drop(input);
    match child.wait_with_output().await {
        Ok(output) if output.status.success() => decode_audio(&output.stdout),
        Ok(_) => Err("Pocket TTS couldn't read this reply.".into()),
        Err(error) => Err(error.to_string()),
    }
}

/// The pinned CLI writes a fixed mono PCM16 WAV header with placeholder sizes on pipes.
fn decode_audio(wav: &[u8]) -> Result<Vec<u8>, String> {
    if wav.get(..4) != Some(b"RIFF")
        || wav.get(8..40)
            != Some(b"WAVEfmt \x10\0\0\0\x01\0\x01\0\xc0\x5d\0\0\x80\xbb\0\0\x02\0\x10\0data")
        || wav.len() <= 44
        || !wav.len().is_multiple_of(2)
    {
        return Err("Invalid Pocket TTS audio.".into());
    }
    let Some(pcm) = wav.get(44..) else {
        return Err("Missing speech audio.".into());
    };
    let mut samples = Vec::with_capacity(pcm.len() * 2);
    for &[lo, hi] in pcm.as_chunks::<2>().0 {
        let sample = f32::from(i16::from_le_bytes([lo, hi])) / 32768.0;
        samples.extend_from_slice(&sample.to_le_bytes());
    }
    Ok(samples)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_streaming_pcm_and_rejects_partial_samples() {
        let mut data =
            b"RIFFxxxxWAVEfmt \x10\0\0\0\x01\0\x01\0\xc0\x5d\0\0\x80\xbb\0\0\x02\0\x10\0dataxxxx"
                .to_vec();
        assert!(decode_audio(&data).is_err());
        data.push(0);
        assert!(decode_audio(&data).is_err());
        data.push(128);
        assert_eq!(decode_audio(&data), Ok((-1.0_f32).to_le_bytes().to_vec()));
    }
}

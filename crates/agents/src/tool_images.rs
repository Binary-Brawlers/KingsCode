//! Images returned by tools (screenshots, image files the agent read, MCP image results).
//!
//! Claude Code's `tool_result` content and ACP's `tool_call` / `tool_call_update` content carry
//! images as inline base64. Events must stay small, so each image is validated, decoded and
//! written to the thread's blob store before the event commits; the event keeps only a
//! `ToolOutputImageRef`, and the base64 is stripped from any raw output kept beside it.

use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use kingscode_core::CoreStore;
use kingscode_protocol::ToolOutputImageRef;
use serde_json::Value;
use tracing::warn;

/// Most images kept per tool call event; matches `MAX_TOOL_OUTPUT_IMAGES` in the web UI, whose
/// asset index counts at most this many images.
pub(crate) const MAX_TOOL_OUTPUT_IMAGES: usize = 8;
/// Largest decoded image kept. Bigger ones are skipped rather than stored.
pub(crate) const MAX_TOOL_OUTPUT_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// Maximum display label length for a stored tool image.
const MAX_IMAGE_LABEL_CHARS: usize = 200;
/// Raster types only: SVG can carry script, so it is never stored or served inline.
const ALLOWED_IMAGE_MIME_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/// Raster file extensions accepted when snapshotting read image files.
const RASTER_IMAGE_EXTENSIONS: [&str; 5] = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
/// Input keys agents use when reading a file path.
const IMAGE_PATH_INPUT_KEYS: [&str; 11] = [
    "file_path",
    "filePath",
    "path",
    "Path",
    "absolutePath",
    "AbsolutePath",
    "targetFile",
    "TargetFile",
    "target_file",
    "fileName",
    "filename",
];
/// Blob kind recorded for stored images.
const TOOL_OUTPUT_IMAGE_BLOB_KIND: &str = "tool_output_image";
/// How deep nested `content` arrays (MCP results inside tool results) are searched.
const MAX_CONTENT_NESTING: usize = 6;
/// How deep a raw output is walked when stripping image data.
const MAX_STRIP_DEPTH: usize = 32;

/// A validated, decoded image waiting to be stored.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DecodedImage {
    pub(crate) mime_type: String,
    pub(crate) bytes: Vec<u8>,
    pub(crate) label: Option<String>,
    pub(crate) source_path: Option<String>,
}

/// What `collect_tool_images` found: the image blocks of a tool result, still base64. Each one
/// is decoded only when it is stored (see [`store_tool_images`]), so at most one decoded image
/// is held in memory at a time instead of up to `MAX_TOOL_OUTPUT_IMAGES` of them.
#[derive(Debug)]
pub(crate) struct ToolImages<'a> {
    blocks: Vec<&'a Value>,
    max_images: usize,
    max_bytes: usize,
}

impl Default for ToolImages<'_> {
    fn default() -> Self {
        Self {
            blocks: Vec::new(),
            max_images: MAX_TOOL_OUTPUT_IMAGES,
            max_bytes: MAX_TOOL_OUTPUT_IMAGE_BYTES,
        }
    }
}

impl<'a> ToolImages<'a> {
    /// True when no image block was found (so nothing is stored and no note is added).
    pub(crate) fn is_empty(&self) -> bool {
        self.blocks.is_empty()
    }

    /// Decodes the blocks one at a time, in order, applying the count and size limits.
    fn decoder(self) -> ImageDecoder<'a> {
        ImageDecoder {
            blocks: self.blocks.into_iter(),
            max_images: self.max_images,
            max_bytes: self.max_bytes,
            decoded: 0,
            over_limit: 0,
            skipped: Vec::new(),
        }
    }
}

/// Yields each decodable image of a [`ToolImages`] in turn, recording a note for each one it
/// drops. [`ImageDecoder::finish`] returns the notes, ending with the over-the-limit note.
struct ImageDecoder<'a> {
    blocks: std::vec::IntoIter<&'a Value>,
    max_images: usize,
    max_bytes: usize,
    decoded: usize,
    over_limit: usize,
    skipped: Vec<String>,
}

impl Iterator for ImageDecoder<'_> {
    type Item = DecodedImage;

    fn next(&mut self) -> Option<DecodedImage> {
        for block in self.blocks.by_ref() {
            if self.decoded >= self.max_images {
                self.over_limit += 1;
                continue;
            }
            match decode_image_block(block, self.max_bytes) {
                Ok(image) => {
                    self.decoded += 1;
                    return Some(image);
                }
                Err(reason) => self.skipped.push(format!("[image skipped: {reason}]")),
            }
        }
        None
    }
}

impl ImageDecoder<'_> {
    /// The notes for dropped images; call after the iterator is exhausted.
    fn finish(mut self) -> Vec<String> {
        // Counts any blocks left over when the caller stopped early.
        self.over_limit += self.blocks.by_ref().count();
        if self.over_limit > 0 {
            self.skipped.push(format!(
                "[{} more image(s) skipped: at most {} images are shown per tool call]",
                self.over_limit, self.max_images
            ));
        }
        self.skipped
    }
}

/// Images that were stored, plus notes about the ones that were not.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct StoredToolImages {
    pub(crate) refs: Vec<ToolOutputImageRef>,
    pub(crate) notes: Vec<String>,
}

/// The image blocks of a tool result: Claude's `{type:"image", source:{type:"base64",
/// media_type, data}}` or ACP/MCP's `{type:"image", data, mimeType}`, found at the top level,
/// inside ACP's `{type:"content", content:{...}}` wrappers and inside nested `content` arrays.
pub(crate) fn collect_tool_images(content: &Value) -> ToolImages<'_> {
    collect_with_limits(content, MAX_TOOL_OUTPUT_IMAGES, MAX_TOOL_OUTPUT_IMAGE_BYTES)
}

/// The images of an ACP `tool_call` / `tool_call_update`: its `content` entries, or the
/// MCP-style `rawOutput` when the agent put them only there.
pub(crate) fn collect_acp_update_images(update: &Value) -> ToolImages<'_> {
    let from_content = match update.get("content") {
        Some(content) => collect_tool_images(content),
        None => ToolImages::default(),
    };
    if !from_content.is_empty() {
        return from_content;
    }
    match update.get("rawOutput") {
        Some(raw_output) => collect_tool_images(raw_output),
        None => from_content,
    }
}

fn collect_with_limits(content: &Value, max_images: usize, max_bytes: usize) -> ToolImages<'_> {
    let mut blocks = Vec::new();
    find_image_blocks(content, 0, &mut blocks);
    ToolImages {
        blocks,
        max_images,
        max_bytes,
    }
}

fn find_image_blocks<'a>(value: &'a Value, depth: usize, out: &mut Vec<&'a Value>) {
    if depth > MAX_CONTENT_NESTING {
        return;
    }
    match value {
        Value::Array(items) => {
            for item in items {
                find_image_blocks(item, depth + 1, out);
            }
        }
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image") {
                out.push(value);
            } else if let Some(inner) = map.get("content") {
                find_image_blocks(inner, depth + 1, out);
            }
        }
        _ => {}
    }
}

/// `(mime type, base64 data)` of an image block in either shape.
fn image_block_parts(block: &Value) -> (Option<&str>, Option<&str>) {
    if let Some(source) = block.get("source").filter(|source| source.is_object()) {
        return (
            source.get("media_type").and_then(Value::as_str),
            source.get("data").and_then(Value::as_str),
        );
    }
    (
        block.get("mimeType").and_then(Value::as_str),
        block.get("data").and_then(Value::as_str),
    )
}

fn decode_image_block(block: &Value, max_bytes: usize) -> Result<DecodedImage, String> {
    let (mime, data) = image_block_parts(block);
    let mime_type = match mime {
        Some(mime) => normalized_mime(mime),
        None => return Err("it has no image type".to_string()),
    };
    if !ALLOWED_IMAGE_MIME_TYPES.contains(&mime_type.as_str()) {
        return Err(format!("{mime_type} is not a supported image type"));
    }
    let Some(data) = data else {
        return Err("it has no inline data".to_string());
    };
    // Base64 is 4 characters per 3 bytes: refuse oversized data before decoding it.
    if data.len() / 4 * 3 > max_bytes {
        return Err(format!("larger than {} MB", max_bytes / (1024 * 1024)));
    }
    let bytes = match STANDARD.decode(data) {
        Ok(bytes) => bytes,
        Err(_) => return Err("it is not valid base64".to_string()),
    };
    if bytes.len() > max_bytes {
        return Err(format!("larger than {} MB", max_bytes / (1024 * 1024)));
    }
    if bytes.is_empty() {
        return Err("it is empty".to_string());
    }
    let source_path = block
        .get("sourcePath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains(['\r', '\n']))
        .map(str::to_string)
        .or_else(|| {
            block
                .get("uri")
                .and_then(Value::as_str)
                .and_then(file_uri_to_path)
        });
    let label = ["name", "alt", "label"]
        .into_iter()
        .find_map(|key| {
            block
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains(['\r', '\n']))
                .map(|s| truncate_chars(s, MAX_IMAGE_LABEL_CHARS))
        })
        .or_else(|| source_path.as_deref().and_then(path_basename))
        .or_else(|| {
            block
                .get("uri")
                .and_then(Value::as_str)
                .and_then(path_basename)
        });
    Ok(DecodedImage {
        mime_type,
        bytes,
        label,
        source_path,
    })
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

fn file_uri_to_path(raw: &str) -> Option<String> {
    let Some(rest) = raw.strip_prefix("file://") else {
        return None;
    };
    let trimmed = rest.trim();
    if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
        return None;
    }
    // Strip the leading slash before a Windows drive letter (`file:///C:/foo` -> `C:/foo`).
    let normalized = if let Some(after_slash) = trimmed.strip_prefix('/')
        && let (Some(first), Some(second)) = (
            after_slash.as_bytes().first(),
            after_slash.as_bytes().get(1),
        )
        && first.is_ascii_alphabetic()
        && *second == b':'
    {
        after_slash
    } else {
        trimmed
    };
    Some(normalized.to_string())
}

/// Filename portion of a POSIX or Windows path, trimmed and capped for display.
pub(crate) fn path_basename(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
        return None;
    }
    let without_query = match trimmed.split(['?', '#']).next() {
        Some(part) => part,
        None => trimmed,
    };
    let Some(name) = without_query
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .filter(|segment| !segment.is_empty())
    else {
        return None;
    };
    Some(truncate_chars(name, MAX_IMAGE_LABEL_CHARS))
}

/// Extracts a raster image file path from a tool call's raw input, when present.
pub(crate) fn extract_image_path_from_input(raw_input: &Value) -> Option<String> {
    let Some(obj) = raw_input.as_object() else {
        return None;
    };
    for key in IMAGE_PATH_INPUT_KEYS {
        let Some(raw) = obj.get(key).and_then(Value::as_str) else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if RASTER_IMAGE_EXTENSIONS
            .iter()
            .any(|ext| lower.ends_with(ext))
        {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// Sniffs magic bytes for supported raster images so disguised SVG/HTML is never stored.
pub(crate) fn sniff_raster_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.get(0..4) == Some(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

fn resolve_tool_image_path(raw_path: &str, cwd: &Path) -> PathBuf {
    let trimmed = raw_path.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
        && let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
    {
        return PathBuf::from(home).join(rest);
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    }
}

/// Fills missing `label` and `source_path` on a single-image result from the path it read.
pub(crate) fn attach_image_context(refs: &mut [ToolOutputImageRef], source_path: Option<&str>) {
    if refs.len() != 1 {
        return;
    }
    let (Some(image), Some(path)) = (refs.first_mut(), source_path) else {
        return;
    };
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.contains(['\r', '\n']) {
        return;
    }
    if image.label.is_none() {
        image.label = path_basename(trimmed);
    }
    if image.source_path.is_none() {
        image.source_path = Some(trimmed.to_string());
    }
}

/// Snapshots a readable raster image file from disk into the thread's blob store.
/// Accepts absolute paths outside the workspace (e.g. reference folders or temp frames),
/// verifying file size and magic bytes before storing.
pub(crate) async fn store_tool_image_file(
    store: &CoreStore,
    thread_id: &str,
    raw_path: &str,
    cwd: &Path,
) -> Option<ToolOutputImageRef> {
    let resolved = resolve_tool_image_path(raw_path, cwd);
    let meta = match tokio::fs::metadata(&resolved).await {
        Ok(meta) => meta,
        Err(_) => return None,
    };
    let max_bytes = match u64::try_from(MAX_TOOL_OUTPUT_IMAGE_BYTES) {
        Ok(limit) => limit,
        Err(_) => u64::MAX,
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes {
        return None;
    }
    let bytes = match tokio::fs::read(&resolved).await {
        Ok(bytes) => bytes,
        Err(_) => return None,
    };
    if bytes.is_empty() || bytes.len() > MAX_TOOL_OUTPUT_IMAGE_BYTES {
        return None;
    }
    let Some(mime_type) = sniff_raster_image_mime(&bytes) else {
        return None;
    };
    let Ok(byte_size) = u64::try_from(bytes.len()) else {
        return None;
    };
    match store
        .store_blob(
            Some(thread_id),
            TOOL_OUTPUT_IMAGE_BLOB_KIND,
            mime_type,
            &bytes,
        )
        .await
    {
        Ok(record) => Some(ToolOutputImageRef {
            blob_id: record.id,
            mime_type: mime_type.to_string(),
            byte_size,
            label: path_basename(raw_path),
            source_path: Some(resolved.to_string_lossy().into_owned()),
        }),
        Err(err) => {
            warn!(thread_id = %thread_id, path = %resolved.display(), error = %err, "failed to store read image file");
            None
        }
    }
}

fn normalized_mime(raw: &str) -> String {
    let base = match raw.split(';').next() {
        Some(base) => base,
        None => raw,
    };
    base.trim().to_ascii_lowercase()
}

/// Removes the base64 from every image block in `value` (a raw output kept on an event),
/// leaving `{type:"image", mimeType | source.media_type, dataOmitted:true}`.
pub(crate) fn strip_image_data(value: &mut Value) {
    strip_image_data_at(value, 0);
}

fn strip_image_data_at(value: &mut Value, depth: usize) {
    if depth > MAX_STRIP_DEPTH {
        return;
    }
    match value {
        Value::Array(items) => {
            for item in items {
                strip_image_data_at(item, depth + 1);
            }
        }
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image") {
                map.remove("data");
                if let Some(Value::Object(source)) = map.get_mut("source") {
                    source.remove("data");
                }
                map.insert("dataOmitted".to_string(), Value::Bool(true));
                return;
            }
            for child in map.values_mut() {
                strip_image_data_at(child, depth + 1);
            }
        }
        _ => {}
    }
}

/// Writes each image to the thread's blob store (atomically, before the event that references
/// it commits). An image that cannot be saved is dropped with a note; the turn carries on.
/// Images are decoded and written one at a time, so only one decoded image is held at once.
pub(crate) async fn store_tool_images(
    store: &CoreStore,
    thread_id: &str,
    found: ToolImages<'_>,
) -> StoredToolImages {
    let mut refs = Vec::new();
    let mut save_failures = Vec::new();
    let mut decoder = found.decoder();
    for image in decoder.by_ref() {
        let byte_size = match u64::try_from(image.bytes.len()) {
            Ok(size) => size,
            Err(_) => continue,
        };
        match store
            .store_blob(
                Some(thread_id),
                TOOL_OUTPUT_IMAGE_BLOB_KIND,
                &image.mime_type,
                &image.bytes,
            )
            .await
        {
            Ok(record) => refs.push(ToolOutputImageRef {
                blob_id: record.id,
                mime_type: image.mime_type,
                byte_size,
                label: image.label,
                source_path: image.source_path,
            }),
            Err(err) => {
                warn!(thread_id = %thread_id, error = %err, "failed to store tool output image");
                save_failures.push("[image skipped: it could not be saved]".to_string());
            }
        }
    }
    // Same order as before: decode notes, the over-the-limit note, then save failures.
    let mut notes = decoder.finish();
    notes.extend(save_failures);
    StoredToolImages { refs, notes }
}

/// `output` with the skip notes appended, so a dropped image is visible in the call's output.
pub(crate) fn output_with_notes(output: Option<String>, notes: &[String]) -> Option<String> {
    if notes.is_empty() {
        return output;
    }
    let notes = notes.join("\n");
    match output {
        Some(text) if !text.is_empty() => Some(format!("{text}\n{notes}")),
        _ => Some(notes),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        DecodedImage, MAX_TOOL_OUTPUT_IMAGES, ToolImages, collect_acp_update_images,
        collect_tool_images, collect_with_limits, output_with_notes, strip_image_data,
    };
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use serde_json::{Value, json};

    /// What storing would see: every decoded image, then the skip notes.
    struct Decoded {
        images: Vec<DecodedImage>,
        skipped: Vec<String>,
    }

    fn decode(found: ToolImages<'_>) -> Decoded {
        let mut decoder = found.decoder();
        let images: Vec<DecodedImage> = decoder.by_ref().collect();
        Decoded {
            images,
            skipped: decoder.finish(),
        }
    }

    fn png_base64() -> String {
        STANDARD.encode(b"\x89PNG\r\n\x1a\nfake-png-body")
    }

    #[test]
    fn collects_claude_image_blocks_and_ignores_text() {
        let content = json!([
            {"type": "text", "text": "Took a screenshot"},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": png_base64()}},
        ]);
        let found = decode(collect_tool_images(&content));
        assert!(found.skipped.is_empty());
        assert_eq!(
            found.images,
            vec![DecodedImage {
                mime_type: "image/png".to_string(),
                bytes: b"\x89PNG\r\n\x1a\nfake-png-body".to_vec(),
                label: None,
                source_path: None,
            }]
        );
    }

    #[test]
    fn collects_acp_content_wrappers_and_mcp_style_blocks() {
        let content = json!([
            {"type": "content", "content": {"type": "text", "text": "ignored"}},
            {"type": "content", "content": {"type": "image", "mimeType": "image/jpeg", "data": png_base64(), "uri": "file:///x.jpg"}},
            {"type": "image", "mimeType": "IMAGE/WEBP; charset=binary", "data": png_base64()},
        ]);
        let found = decode(collect_tool_images(&content));
        assert!(found.skipped.is_empty());
        let mimes: Vec<&str> = found.images.iter().map(|i| i.mime_type.as_str()).collect();
        assert_eq!(mimes, vec!["image/jpeg", "image/webp"]);
    }

    #[test]
    fn acp_update_images_come_from_content_or_else_raw_output() {
        let image = json!({"type": "image", "mimeType": "image/png", "data": png_base64()});
        let in_content = json!({
            "content": [{"type": "content", "content": image.clone()}],
            "rawOutput": {"content": [image.clone(), image.clone()]},
        });
        assert_eq!(
            decode(collect_acp_update_images(&in_content)).images.len(),
            1
        );
        let only_raw = json!({"content": [], "rawOutput": {"content": [image.clone(), image]}});
        assert_eq!(decode(collect_acp_update_images(&only_raw)).images.len(), 2);
        assert!(collect_acp_update_images(&json!({"status": "completed"})).is_empty());
    }

    #[test]
    fn collects_images_in_nested_mcp_content_arrays() {
        let content = json!([{
            "type": "tool_result",
            "content": [
                {"type": "text", "text": "page"},
                {"content": [{"type": "image", "source": {"type": "base64", "media_type": "image/gif", "data": png_base64()}}]},
            ]
        }]);
        let found = decode(collect_tool_images(&content));
        let mimes: Vec<&str> = found.images.iter().map(|i| i.mime_type.as_str()).collect();
        assert_eq!(mimes, vec!["image/gif"]);
    }

    #[test]
    fn skips_images_beyond_the_size_limit_with_a_note() {
        let one_mb = 1024 * 1024;
        let big = STANDARD.encode(vec![7u8; one_mb + 1]);
        let content = json!([{"type": "image", "mimeType": "image/png", "data": big}]);
        let found = decode(collect_with_limits(&content, 8, one_mb));
        assert!(found.images.is_empty());
        assert_eq!(found.skipped, vec!["[image skipped: larger than 1 MB]"]);
        let roomier = decode(collect_with_limits(&content, 8, 2 * one_mb));
        assert_eq!(roomier.images.len(), 1);
    }

    #[test]
    fn skips_svg_and_other_disallowed_types() {
        let content = json!([
            {"type": "image", "mimeType": "image/svg+xml", "data": STANDARD.encode(b"<svg onload=alert(1)/>")},
            {"type": "image", "source": {"type": "base64", "media_type": "text/html", "data": png_base64()}},
            {"type": "image", "data": png_base64()},
        ]);
        let found = decode(collect_tool_images(&content));
        assert!(found.images.is_empty());
        assert_eq!(
            found.skipped,
            vec![
                "[image skipped: image/svg+xml is not a supported image type]",
                "[image skipped: text/html is not a supported image type]",
                "[image skipped: it has no image type]",
            ]
        );
    }

    #[test]
    fn skips_invalid_base64_missing_data_and_empty_images() {
        let content = json!([
            {"type": "image", "mimeType": "image/png", "data": "!!!not base64!!!"},
            {"type": "image", "mimeType": "image/png", "uri": "file:///only-a-uri.png"},
            {"type": "image", "mimeType": "image/png", "data": ""},
        ]);
        let found = decode(collect_tool_images(&content));
        assert!(found.images.is_empty());
        assert_eq!(found.skipped.len(), 3);
    }

    #[test]
    fn keeps_the_first_images_and_notes_the_rest_when_there_are_too_many() {
        let blocks: Vec<Value> = (0..MAX_TOOL_OUTPUT_IMAGES + 2)
            .map(|_| json!({"type": "image", "mimeType": "image/png", "data": png_base64()}))
            .collect();
        let found = decode(collect_tool_images(&Value::Array(blocks)));
        assert_eq!(found.images.len(), MAX_TOOL_OUTPUT_IMAGES);
        assert_eq!(
            found.skipped,
            vec!["[2 more image(s) skipped: at most 8 images are shown per tool call]"]
        );
    }

    #[test]
    fn strips_base64_from_raw_outputs_in_both_shapes() {
        let mut raw = json!({
            "isError": false,
            "content": [
                {"type": "text", "text": "kept"},
                {"type": "image", "mimeType": "image/png", "data": png_base64()},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": png_base64()}},
            ],
        });
        strip_image_data(&mut raw);
        assert_eq!(
            raw,
            json!({
                "isError": false,
                "content": [
                    {"type": "text", "text": "kept"},
                    {"type": "image", "mimeType": "image/png", "dataOmitted": true},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png"}, "dataOmitted": true},
                ],
            })
        );
    }

    #[test]
    fn appends_skip_notes_to_the_output_text() {
        let notes = vec!["[image skipped: it is empty]".to_string()];
        assert_eq!(output_with_notes(None, &[]), None);
        assert_eq!(
            output_with_notes(Some("text".to_string()), &notes),
            Some("text\n[image skipped: it is empty]".to_string())
        );
        assert_eq!(
            output_with_notes(None, &notes),
            Some("[image skipped: it is empty]".to_string())
        );
    }

    #[test]
    fn sniffs_raster_image_magic_bytes_and_rejects_svg_or_html() {
        assert_eq!(
            super::sniff_raster_image_mime(b"\x89PNG\r\n\x1a\nbody"),
            Some("image/png")
        );
        assert_eq!(
            super::sniff_raster_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0, 0x00]),
            Some("image/jpeg")
        );
        assert_eq!(
            super::sniff_raster_image_mime(b"GIF89a\x01\x00"),
            Some("image/gif")
        );
        assert_eq!(
            super::sniff_raster_image_mime(b"RIFF\x12\x00\x00\x00WEBPvp8 "),
            Some("image/webp")
        );
        assert_eq!(
            super::sniff_raster_image_mime(b"<svg xmlns='http://www.w3.org/2000/svg'/>"),
            None
        );
        assert_eq!(super::sniff_raster_image_mime(b"<html></html>"), None);
    }

    #[test]
    fn extracts_image_paths_across_unix_and_windows_keys() {
        assert_eq!(
            super::extract_image_path_from_input(&json!({"file_path": "/repo/muse_01.jpg"})),
            Some("/repo/muse_01.jpg".to_string())
        );
        assert_eq!(
            super::extract_image_path_from_input(
                &json!({"Path": r"C:\Users\alice\Desktop\refs\frame.PNG"})
            ),
            Some(r"C:\Users\alice\Desktop\refs\frame.PNG".to_string())
        );
        assert_eq!(
            super::extract_image_path_from_input(&json!({"file_path": "/repo/icon.svg"})),
            None
        );
        assert_eq!(
            super::extract_image_path_from_input(&json!({"file_path": "/repo/a.png\nrm -rf"})),
            None
        );
        assert_eq!(
            super::path_basename(r"C:\Users\alice\Desktop\refs\muse_01.jpg"),
            Some("muse_01.jpg".to_string())
        );
        assert_eq!(
            super::path_basename("/tmp/renders/shot_2.webp"),
            Some("shot_2.webp".to_string())
        );
    }

    fn ok_or_panic<T, E: std::fmt::Debug>(res: Result<T, E>, ctx: &str) -> T {
        match res {
            Ok(val) => val,
            Err(err) => panic!("{ctx}: {err:?}"),
        }
    }

    #[test]
    fn attach_image_context_fills_label_and_source_path_for_single_image() {
        let mut single = vec![kingscode_protocol::ToolOutputImageRef {
            blob_id: "b1".to_string(),
            mime_type: "image/png".to_string(),
            byte_size: 10,
            label: None,
            source_path: None,
        }];
        super::attach_image_context(&mut single, Some(r"C:\refs\muse_01.png"));
        let Some(first_single) = single.first() else {
            panic!("expected single image");
        };
        assert_eq!(first_single.label.as_deref(), Some("muse_01.png"));
        assert_eq!(
            first_single.source_path.as_deref(),
            Some(r"C:\refs\muse_01.png")
        );

        let mut multiple = vec![first_single.clone(), first_single.clone()];
        if let Some(first_multi) = multiple.first_mut() {
            first_multi.label = None;
            first_multi.source_path = None;
        }
        super::attach_image_context(&mut multiple, Some("/repo/other.png"));
        let Some(first_multi) = multiple.first() else {
            panic!("expected first image");
        };
        assert_eq!(first_multi.label, None);
        assert_eq!(first_multi.source_path, None);
    }

    #[tokio::test]
    async fn store_tool_image_file_snapshots_valid_raster_and_skips_svg_or_missing() {
        let data_dir = ok_or_panic(tempfile::tempdir(), "data tempdir");
        let proj_dir = ok_or_panic(tempfile::tempdir(), "proj tempdir");
        let ext_dir = ok_or_panic(tempfile::tempdir(), "ext tempdir");
        let db = ok_or_panic(
            kingscode_core::CoreDb::open(data_dir.path()).await,
            "CoreDb::open",
        );
        let store = kingscode_core::CoreStore::new(db.clone());
        let project = ok_or_panic(
            store
                .add_project(kingscode_protocol::ProjectAddParams {
                    id: None,
                    root_path: proj_dir.path().to_string_lossy().into_owned(),
                    name: None,
                    setup_script: None,
                })
                .await,
            "add_project",
        );
        let thread = ok_or_panic(
            store
                .create_thread(
                    kingscode_protocol::ThreadCreateParams {
                        id: Some("img-file-thread".to_string()),
                        project_id: project.id,
                        title: None,
                        provider: None,
                        provider_agent_id: None,
                        model: None,
                        workspace_mode: None,
                        runtime_mode: None,
                        interaction_mode: None,
                        branch: None,
                        base_ref: None,
                        worktree_path: None,
                        start_from_origin: None,
                        initial_message: None,
                        worktree_submodules: None,
                        group: None,
                    },
                    "claude",
                )
                .await,
            "create_thread",
        );

        let valid_png = ext_dir.path().join("outside_frame.png");
        let png_bytes = b"\x89PNG\r\n\x1a\nvalid-png-data";
        ok_or_panic(std::fs::write(&valid_png, png_bytes), "write valid png");
        let Some(stored) = super::store_tool_image_file(
            &store,
            &thread.id,
            &valid_png.to_string_lossy(),
            proj_dir.path(),
        )
        .await
        else {
            panic!("valid outside PNG should be snapshotted");
        };
        assert_eq!(stored.mime_type, "image/png");
        assert_eq!(stored.byte_size, png_bytes.len() as u64);
        assert_eq!(stored.label.as_deref(), Some("outside_frame.png"));
        assert_eq!(
            stored.source_path.as_deref(),
            Some(valid_png.to_string_lossy().as_ref())
        );

        let disguised = ext_dir.path().join("fake.png");
        ok_or_panic(
            std::fs::write(&disguised, b"<svg onload=alert(1)/>"),
            "write disguised svg",
        );
        assert!(
            super::store_tool_image_file(
                &store,
                &thread.id,
                &disguised.to_string_lossy(),
                proj_dir.path()
            )
            .await
            .is_none()
        );
        assert!(
            super::store_tool_image_file(
                &store,
                &thread.id,
                &ext_dir.path().join("missing.png").to_string_lossy(),
                proj_dir.path()
            )
            .await
            .is_none()
        );

        db.close().await;
    }
}

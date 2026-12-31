//! Optional gzip response compression for non-streaming JSON/text HTTP responses.

use std::io::Write;

use axum::body::{Body, HttpBody, to_bytes};
use axum::extract::Request;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::Response;
use flate2::Compression;
use flate2::write::GzEncoder;

/// Minimum response body length before gzip compression is attempted.
pub(crate) const MIN_GZIP_BYTES: usize = 1024;
/// Upper bound on response bytes buffered for compression so large payloads stay bounded.
const MAX_GZIP_BYTES: usize = 32 * 1024 * 1024;

/// Returns `true` when `Accept-Encoding` advertises `gzip` (or `*`) with a non-zero quality value.
/// An explicit `gzip` entry wins over `*`, which only covers encodings not listed by name.
pub(crate) fn accepts_gzip(headers: &HeaderMap) -> bool {
    let mut wildcard_allowed = false;
    for value in headers.get_all(header::ACCEPT_ENCODING) {
        let Ok(raw) = value.to_str() else {
            continue;
        };
        for item in raw.split(',') {
            let mut parts = item.split(';');
            let Some(encoding) = parts.next().map(str::trim) else {
                continue;
            };
            if !encoding.eq_ignore_ascii_case("gzip") && encoding != "*" {
                continue;
            }
            let mut allowed = true;
            for param in parts {
                let Some((key, val)) = param.split_once('=') else {
                    continue;
                };
                if key.trim().eq_ignore_ascii_case("q") {
                    let q = val.trim();
                    if let Ok(weight) = q.parse::<f32>()
                        && weight <= 0.0
                    {
                        allowed = false;
                    }
                }
            }
            if encoding == "*" {
                wildcard_allowed = wildcard_allowed || allowed;
            } else {
                return allowed;
            }
        }
    }
    wildcard_allowed
}

/// Returns `true` for JSON/text media types that benefit from gzip, explicitly excluding SSE.
fn is_compressible_content_type(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let media_type = match raw.split(';').next() {
        Some(media_type) => media_type.trim().to_ascii_lowercase(),
        None => return false,
    };
    if media_type == "text/event-stream" {
        return false;
    }
    media_type == "application/json"
        || (media_type.starts_with("application/") && media_type.ends_with("+json"))
        || media_type == "application/javascript"
        || media_type.starts_with("text/")
}

fn append_vary_accept_encoding(headers: &mut HeaderMap) {
    let already_present = headers
        .get_all(header::VARY)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .any(|value| {
            value.split(',').any(|entry| {
                entry.trim().eq_ignore_ascii_case("accept-encoding") || entry.trim() == "*"
            })
        });
    if already_present {
        return;
    }
    headers.append(header::VARY, HeaderValue::from_static("Accept-Encoding"));
}

pub(crate) fn compress_gzip(input: &[u8]) -> Option<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    if encoder.write_all(input).is_err() {
        return None;
    }
    match encoder.finish() {
        Ok(compressed) if compressed.len() < input.len() => Some(compressed),
        _ => None,
    }
}

/// Axum middleware that gzips known-length JSON/text responses above `MIN_GZIP_BYTES` when the
/// client sends `Accept-Encoding: gzip`, leaving SSE and streaming responses completely untouched.
pub(crate) async fn gzip_response_middleware(request: Request, next: Next) -> Response {
    let client_accepts_gzip = accepts_gzip(request.headers());
    let response = next.run(request).await;
    if !client_accepts_gzip {
        return response;
    }
    let status = response.status();
    if status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED
        || status == StatusCode::PARTIAL_CONTENT
        || status.is_informational()
    {
        return response;
    }
    let headers = response.headers();
    if headers.contains_key(header::CONTENT_ENCODING)
        || headers.contains_key(header::CONTENT_RANGE)
        || !is_compressible_content_type(headers)
    {
        return response;
    }
    // Only compress bodies that are already in memory (exact size hint), within our bound. A
    // `Content-Length` header alone isn't enough: file handlers set it on streamed bodies, which
    // would otherwise be buffered whole before the first byte goes out.
    let content_length = response
        .body()
        .size_hint()
        .exact()
        .and_then(|len| usize::try_from(len).ok());
    let Some(content_length) = content_length else {
        return response;
    };
    if !(MIN_GZIP_BYTES..=MAX_GZIP_BYTES).contains(&content_length) {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let bytes = match to_bytes(body, content_length).await {
        Ok(bytes) => bytes,
        Err(_) => return Response::from_parts(parts, Body::empty()),
    };
    if bytes.len() < MIN_GZIP_BYTES {
        return Response::from_parts(parts, Body::from(bytes));
    }
    let Some(compressed) = compress_gzip(&bytes) else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    parts
        .headers
        .insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    parts
        .headers
        .insert(header::CONTENT_LENGTH, HeaderValue::from(compressed.len()));
    // Ranges would address the uncompressed bytes, so a resumed download would be corrupt.
    parts.headers.remove(header::ACCEPT_RANGES);
    append_vary_accept_encoding(&mut parts.headers);
    Response::from_parts(parts, Body::from(compressed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    use axum::Router;
    use axum::middleware;
    use axum::routing::get;
    use flate2::read::GzDecoder;
    use tower::ServiceExt;

    fn test_app() -> Router {
        Router::new()
            .route(
                "/large-json",
                get(|| async {
                    let body = serde_json::json!({
                        "items": (0..100).map(|i| format!("entry-{i}-repeated-payload")).collect::<Vec<_>>()
                    });
                    axum::Json(body)
                }),
            )
            .route(
                "/small-json",
                get(|| async { axum::Json(serde_json::json!({"ok": true})) }),
            )
            .route(
                "/sse",
                get(|| async {
                    match Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "text/event-stream")
                        .body(Body::from("data: ".to_string() + &"x".repeat(2048) + "\n\n"))
                    {
                        Ok(response) => response,
                        Err(err) => panic!("build sse response: {err}"),
                    }
                }),
            )
            .route(
                "/precompressed",
                get(|| async {
                    let raw = "a".repeat(2048);
                    match Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/json")
                        .header(header::CONTENT_ENCODING, "br")
                        .header(header::CONTENT_LENGTH, raw.len())
                        .body(Body::from(raw))
                    {
                        Ok(response) => response,
                        Err(err) => panic!("build precompressed response: {err}"),
                    }
                }),
            )
            .route(
                "/ranged-text",
                get(|| async {
                    match Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "text/plain")
                        .header(header::ACCEPT_RANGES, "bytes")
                        .body(Body::from("a".repeat(2048)))
                    {
                        Ok(response) => response,
                        Err(err) => panic!("build ranged response: {err}"),
                    }
                }),
            )
            .layer(middleware::from_fn(gzip_response_middleware))
    }

    async fn call(app: Router, path: &str, accept_encoding: Option<&str>) -> Response {
        let mut builder = Request::builder().uri(path);
        if let Some(value) = accept_encoding {
            builder = builder.header(header::ACCEPT_ENCODING, value);
        }
        let req = match builder.body(Body::empty()) {
            Ok(req) => req,
            Err(err) => panic!("build request: {err}"),
        };
        match app.oneshot(req).await {
            Ok(response) => response,
            Err(err) => panic!("oneshot failed: {err:?}"),
        }
    }

    #[tokio::test]
    async fn compresses_large_json_when_accepted_and_sets_vary() {
        let response = call(test_app(), "/large-json", Some("gzip, deflate")).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get(header::CONTENT_ENCODING),
            Some(&HeaderValue::from_static("gzip"))
        );
        assert_eq!(
            response.headers().get(header::VARY),
            Some(&HeaderValue::from_static("Accept-Encoding"))
        );
        let compressed = match to_bytes(response.into_body(), 1024 * 1024).await {
            Ok(bytes) => bytes,
            Err(err) => panic!("read compressed body: {err}"),
        };
        let mut decoded = String::new();
        let mut decoder = GzDecoder::new(compressed.as_ref());
        if let Err(err) = decoder.read_to_string(&mut decoded) {
            panic!("gunzip failed: {err}");
        }
        assert!(decoded.contains("entry-99-repeated-payload"));
        assert!(compressed.len() < decoded.len());

        let wildcard = call(test_app(), "/large-json", Some("*")).await;
        assert_eq!(
            wildcard.headers().get(header::CONTENT_ENCODING),
            Some(&HeaderValue::from_static("gzip"))
        );

        let ranged = call(test_app(), "/ranged-text", Some("gzip")).await;
        assert_eq!(
            ranged.headers().get(header::CONTENT_ENCODING),
            Some(&HeaderValue::from_static("gzip"))
        );
        assert!(ranged.headers().get(header::ACCEPT_RANGES).is_none());
    }

    #[tokio::test]
    async fn leaves_small_unaccepted_precompressed_and_sse_untouched() {
        let small = call(test_app(), "/small-json", Some("gzip")).await;
        assert!(small.headers().get(header::CONTENT_ENCODING).is_none());

        let unaccepted = call(test_app(), "/large-json", None).await;
        assert!(unaccepted.headers().get(header::CONTENT_ENCODING).is_none());

        let rejected_q = call(test_app(), "/large-json", Some("gzip;q=0")).await;
        assert!(rejected_q.headers().get(header::CONTENT_ENCODING).is_none());

        let rejected_despite_wildcard = call(test_app(), "/large-json", Some("gzip;q=0, *")).await;
        assert!(
            rejected_despite_wildcard
                .headers()
                .get(header::CONTENT_ENCODING)
                .is_none()
        );

        let sse = call(test_app(), "/sse", Some("gzip")).await;
        assert!(sse.headers().get(header::CONTENT_ENCODING).is_none());

        let precompressed = call(test_app(), "/precompressed", Some("gzip")).await;
        assert_eq!(
            precompressed.headers().get(header::CONTENT_ENCODING),
            Some(&HeaderValue::from_static("br"))
        );
    }
}

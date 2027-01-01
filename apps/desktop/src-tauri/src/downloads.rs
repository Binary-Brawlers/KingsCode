//! Lets the main page save files on Linux.
//!
//! The page saves a file by clicking a `blob:` link with a `download` name. WebKitGTK asks the
//! navigation rule about that click like about any other, without saying that it is a download, and
//! the rule keeps the page inside KingsCode. So the click is let through here, and refused one step
//! later when it turns out to open a page: a download never gets that far. macOS and Windows do not
//! ask the rule about downloads.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::webview::DownloadEvent;
use tauri::{Emitter, EventTarget, Manager, Runtime, WebviewWindow, WebviewWindowBuilder};
use url::Url;
use webkit2gtk::glib::object::Cast;
use webkit2gtk::{
    PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision, ResponsePolicyDecisionExt,
    URIRequestExt, WebViewExt,
};

use crate::preview::MAIN_WEBVIEW_LABEL;

/// Read by `DownloadToastCoordinator.tsx`.
const FINISHED_EVENT: &str = "kingscode://download-finished";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FinishedDownload {
    file_name: String,
    saved: bool,
}

/// Set once `refuse_blob_pages` is in place. Until then no `blob:` link is let through.
static REFUSES_BLOB_PAGES: AtomicBool = AtomicBool::new(false);

/// Whether the navigation rule may let `url` through because it can be a download.
pub fn may_be_download(url: &Url) -> bool {
    url.scheme() == "blob" && REFUSES_BLOB_PAGES.load(Ordering::Relaxed)
}

/// Keeps `blob:` links that are not downloads from replacing the page.
pub fn refuse_blob_pages<R: Runtime>(window: &WebviewWindow<R>) {
    let attached = window.with_webview(|platform| {
        platform
            .inner()
            .connect_decide_policy(|_webview, decision, kind| {
                if kind != PolicyDecisionType::Response {
                    return false;
                }
                let uri = decision
                    .downcast_ref::<ResponsePolicyDecision>()
                    .and_then(ResponsePolicyDecisionExt::request)
                    .and_then(|request| request.uri());
                let is_blob = uri.is_some_and(|uri| uri.starts_with("blob:"));
                if is_blob {
                    decision.ignore();
                }
                is_blob
            });
        REFUSES_BLOB_PAGES.store(true, Ordering::Relaxed);
    });
    if let Err(err) = attached {
        tracing::warn!(error = %err, "files cannot be saved from the page");
    }
}

/// The names of the downloads that still run. A failed one ends without its path, so the name is
/// kept from the start. One link can be saved again while its first download still runs.
#[derive(Default)]
struct PendingNames(Vec<(Url, String)>);

impl PendingNames {
    /// Takes the name of a finished download: the one at `path`, or else the oldest from `url`.
    fn finish(&mut self, url: &Url, path: Option<&Path>) -> Option<String> {
        let saved_as = path
            .and_then(Path::file_name)
            .map(|name| name.to_string_lossy());
        let index = self
            .0
            .iter()
            .position(|(from, name)| from == url && saved_as.as_deref() == Some(name.as_str()))
            .or_else(|| self.0.iter().position(|(from, _)| from == url));
        index.map(|index| self.0.remove(index).1)
    }
}

/// Saves the page's downloads to the Downloads folder, under a free name, and tells the page how
/// each one ended.
pub fn save_from_page<R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'_, R, M>,
) -> WebviewWindowBuilder<'_, R, M> {
    let pending = Mutex::new(PendingNames::default());
    builder.on_download(move |webview, event| {
        match event {
            DownloadEvent::Requested { url, destination } => {
                if let Some(name) = destination.file_name() {
                    let name = name.to_string_lossy().into_owned();
                    pending.lock().0.push((url, name));
                }
            }
            DownloadEvent::Finished { url, path, success } => {
                let name = pending.lock().finish(&url, path.as_deref());
                if let Some(file_name) = name {
                    let finished = FinishedDownload {
                        file_name,
                        saved: success,
                    };
                    let main = EventTarget::webview(MAIN_WEBVIEW_LABEL);
                    let _ = webview.emit_to(main, FINISHED_EVENT, finished);
                }
            }
            _ => {}
        }
        true
    })
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use url::Url;

    use super::PendingNames;

    #[test]
    fn a_link_saved_twice_at_once_keeps_both_names() {
        let url = match Url::parse("blob:tauri://localhost/1") {
            Ok(url) => url,
            Err(err) => panic!("failed to parse the test URL: {err}"),
        };
        let mut pending = PendingNames(vec![
            (url.clone(), "video.mp4".to_string()),
            (url.clone(), "video (1).mp4".to_string()),
        ]);

        let second = pending.finish(&url, Some(Path::new("/downloads/video (1).mp4")));
        assert_eq!(second.as_deref(), Some("video (1).mp4"));
        // A failed download has no path.
        assert_eq!(pending.finish(&url, None).as_deref(), Some("video.mp4"));
        assert_eq!(pending.finish(&url, None), None);
    }
}

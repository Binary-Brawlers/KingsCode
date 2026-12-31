//! Lets the main page save files on Linux.
//!
//! The page saves a file by clicking a `blob:` link with a `download` name. WebKitGTK asks the
//! navigation rule about that click like about any other, without saying that it is a download, and
//! the rule keeps the page inside KingsCode. So the click is let through here, and refused one step
//! later when it turns out to open a page: a download never gets that far. macOS and Windows do not
//! ask the rule about downloads.

use std::collections::HashMap;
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

/// Saves the page's downloads to the Downloads folder, under a free name, and tells the page how
/// each one ended.
pub fn save_from_page<R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'_, R, M>,
) -> WebviewWindowBuilder<'_, R, M> {
    // A failed download comes without its path, so the name is kept from the start.
    let names = Mutex::new(HashMap::new());
    builder.on_download(move |webview, event| {
        match event {
            DownloadEvent::Requested { url, destination } => {
                if let Some(name) = destination.file_name() {
                    names.lock().insert(url, name.to_string_lossy().into_owned());
                }
            }
            DownloadEvent::Finished { url, success, .. } => {
                let name = names.lock().remove(&url);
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

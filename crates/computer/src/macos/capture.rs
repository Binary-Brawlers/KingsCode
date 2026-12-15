//! Screenshots of one app with ScreenCaptureKit, which leaves every other app out of the image
//! itself, so a window lying over the app never shows.

use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use objc2::AnyThread;
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::CGImage;
use objc2_foundation::{NSArray, NSDictionary, NSError, NSString};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCRunningApplication, SCScreenshotManager, SCShareableContent,
    SCStreamConfiguration, SCWindow,
};

use super::{check_permissions, elements};
use crate::view::{RawCapture, ScreenRect, image_size};

/// How long macOS may take to answer. It normally takes well under a second.
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) fn capture(app_id: &str) -> Result<RawCapture, String> {
    autoreleasepool(|_| {
        if let Err(message) = check_permissions() {
            return Err(message);
        }
        let content = match shareable_content() {
            Ok(content) => content,
            Err(message) => return Err(message),
        };
        let (display, area) = match visible_area(&content, app_id) {
            Ok(found) => found,
            Err(message) => return Err(message),
        };
        let screenshot = match take_screenshot(&content, app_id, &display, &area) {
            Ok(screenshot) => screenshot,
            Err(message) => return Err(message),
        };
        let (elements, truncated) = elements::read(app_id, &area);
        Ok(RawCapture {
            png: screenshot.png,
            image_width: screenshot.width,
            image_height: screenshot.height,
            area,
            elements,
            truncated,
        })
    })
}

fn to_screen_rect(rect: CGRect) -> ScreenRect {
    ScreenRect {
        x: rect.origin.x,
        y: rect.origin.y,
        width: rect.size.width,
        height: rect.size.height,
    }
}

fn error_text(error: *mut NSError) -> String {
    // SAFETY: ScreenCaptureKit passes null or an error that lives for the callback.
    match unsafe { error.as_ref() } {
        Some(error) => format!(
            "macOS could not capture the screen: {}",
            error.localizedDescription()
        ),
        None => "macOS could not capture the screen.".to_string(),
    }
}

/// The windows, displays and apps macOS lets KingsCode capture now.
fn shareable_content() -> Result<Retained<SCShareableContent>, String> {
    let (sender, receiver) = mpsc::channel();
    let handler = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            // SAFETY: the pointer is null or a valid object for the length of the callback, and
            // retaining it keeps it alive afterwards. The object never changes, so it can move
            // to the waiting thread.
            let result = match unsafe { Retained::retain(content) } {
                Some(content) => Ok(content),
                None => Err(error_text(error)),
            };
            // The receiver is gone only when the wait timed out.
            let _ = sender.send(result);
        },
    );
    // SAFETY: the block takes the two pointers this method documents, and is kept by the
    // method until it ran.
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true, true, &handler,
        );
    }
    match receiver.recv_timeout(CAPTURE_TIMEOUT) {
        Ok(result) => result,
        Err(_) => Err("macOS did not answer the screen capture request in time.".to_string()),
    }
}

fn belongs_to(window: &SCWindow, app_id: &str) -> bool {
    // SAFETY: reads immutable properties of a live object.
    match unsafe { window.owningApplication() } {
        Some(app) => unsafe { app.bundleIdentifier() }.to_string() == app_id,
        None => false,
    }
}

/// The display showing most of the app, and the part of it the app's windows cover.
fn visible_area(
    content: &SCShareableContent,
    app_id: &str,
) -> Result<(Retained<SCDisplay>, ScreenRect), String> {
    // SAFETY: reads immutable properties of live objects.
    let frames: Vec<ScreenRect> = unsafe { content.windows() }
        .to_vec()
        .iter()
        .filter(|window| belongs_to(window, app_id))
        .map(|window| to_screen_rect(unsafe { window.frame() }))
        .filter(|frame| !frame.is_empty())
        .collect();
    let mut best: Option<(Retained<SCDisplay>, ScreenRect, f64)> = None;
    // SAFETY: as above.
    for display in unsafe { content.displays() }.to_vec() {
        let display_frame = to_screen_rect(unsafe { display.frame() });
        let mut area: Option<ScreenRect> = None;
        let mut covered = 0.0;
        for frame in &frames {
            let Some(visible) = frame.intersection(&display_frame) else {
                continue;
            };
            covered += visible.width * visible.height;
            area = Some(match area {
                Some(area) => area.union(&visible),
                None => visible,
            });
        }
        let is_better = match &best {
            Some((_, _, best_covered)) => covered > *best_covered,
            None => true,
        };
        if let Some(area) = area
            && is_better
        {
            best = Some((display, area, covered));
        }
    }
    match best {
        Some((display, area, _)) => Ok((display, area)),
        None => Err(
            "The app has no window on screen. It may be hidden, minimized, on another desktop, or not running."
                .to_string(),
        ),
    }
}

struct Screenshot {
    png: Vec<u8>,
    width: u32,
    height: u32,
}

fn take_screenshot(
    content: &SCShareableContent,
    app_id: &str,
    display: &SCDisplay,
    area: &ScreenRect,
) -> Result<Screenshot, String> {
    // SAFETY: reads immutable properties of live objects.
    let apps: Vec<Retained<SCRunningApplication>> = unsafe { content.applications() }
        .to_vec()
        .into_iter()
        .filter(|app| unsafe { app.bundleIdentifier() }.to_string() == app_id)
        .collect();
    // SAFETY: the display and apps come from the same shareable content.
    let filter = unsafe {
        SCContentFilter::initWithDisplay_includingApplications_exceptingWindows(
            SCContentFilter::alloc(),
            display,
            &NSArray::from_retained_slice(&apps),
            &NSArray::<SCWindow>::new(),
        )
    };
    // SAFETY: available from macOS 14, which computer use requires.
    let scale = f64::from(unsafe { filter.pointPixelScale() });
    let (width, height) = image_size(area.width, area.height, scale);
    let display_frame = to_screen_rect(unsafe { display.frame() });
    // SAFETY: plain setters on a new object. The source rectangle is in the display's own
    // space, whose origin is the display's corner.
    let configuration = unsafe {
        let configuration = SCStreamConfiguration::new();
        configuration.setSourceRect(CGRect {
            origin: CGPoint {
                x: area.x - display_frame.x,
                y: area.y - display_frame.y,
            },
            size: CGSize {
                width: area.width,
                height: area.height,
            },
        });
        configuration.setWidth(width as usize);
        configuration.setHeight(height as usize);
        configuration.setShowsCursor(false);
        configuration
    };

    let (sender, receiver) = mpsc::channel();
    let handler = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
        // SAFETY: null or a valid image for the length of the callback.
        let result = match unsafe { image.as_ref() } {
            Some(image) => encode_png(image),
            None => Err(error_text(error)),
        };
        let _ = sender.send(result);
    });
    // SAFETY: the block takes the two pointers this method documents.
    unsafe {
        SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
            &filter,
            &configuration,
            Some(&handler),
        );
    }
    match receiver.recv_timeout(CAPTURE_TIMEOUT) {
        Ok(Ok(png)) => Ok(Screenshot { png, width, height }),
        Ok(Err(message)) => Err(message),
        Err(_) => Err("macOS did not finish the screenshot in time.".to_string()),
    }
}

fn encode_png(image: &CGImage) -> Result<Vec<u8>, String> {
    let bitmap = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), image);
    // SAFETY: PNG encoding needs no properties, so the dictionary is empty.
    let data = unsafe {
        bitmap.representationUsingType_properties(
            NSBitmapImageFileType::PNG,
            &NSDictionary::<NSString, AnyObject>::new(),
        )
    };
    match data {
        Some(data) => Ok(data.to_vec()),
        None => Err("Encoding the screenshot failed.".to_string()),
    }
}

//! What an agent sees of one app: a screenshot of its windows and the elements in them.
//!
//! Backends report positions in the operating system's own screen units. Agents only ever see
//! screenshot pixels, so this module converts between the two.

use serde::Serialize;

/// Most elements one view lists; a longer tree is cut and marked truncated.
pub(crate) const MAX_ELEMENTS: usize = 400;
/// Deepest level of an app's element tree that is read.
pub(crate) const MAX_DEPTH: usize = 40;
/// Longest element name or value returned.
pub(crate) const MAX_TEXT_CHARS: usize = 200;
/// Longest side of a screenshot in pixels. Models scale larger images down anyway, so more
/// pixels would only cost tokens.
pub(crate) const MAX_IMAGE_EDGE: f64 = 1_568.0;

/// A rectangle in the operating system's screen units.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ScreenRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl ScreenRect {
    pub fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }

    pub fn is_empty(&self) -> bool {
        self.width <= 0.0 || self.height <= 0.0
    }

    /// The smallest rectangle holding both.
    pub fn union(&self, other: &ScreenRect) -> ScreenRect {
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        ScreenRect {
            x,
            y,
            width: (self.x + self.width).max(other.x + other.width) - x,
            height: (self.y + self.height).max(other.y + other.height) - y,
        }
    }

    /// The part of this rectangle inside `other`, or `None` when they do not overlap.
    pub fn intersection(&self, other: &ScreenRect) -> Option<ScreenRect> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let clipped = ScreenRect {
            x,
            y,
            width: (self.x + self.width).min(other.x + other.width) - x,
            height: (self.y + self.height).min(other.y + other.height) - y,
        };
        if clipped.is_empty() {
            None
        } else {
            Some(clipped)
        }
    }
}

/// Finds an element again later: child positions from the app's root, plus what it looked like,
/// so a changed window is noticed instead of the wrong element being pressed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ElementRef {
    pub path: Vec<usize>,
    pub role: String,
    pub name: Option<String>,
}

/// One element as a backend read it.
#[derive(Debug, Clone)]
pub(crate) struct RawElement {
    pub reference: ElementRef,
    /// What the element holds (a field's text). Never set for password fields.
    pub value: Option<String>,
    pub enabled: bool,
    pub focused: bool,
    /// Its position on screen, when the app reports one.
    pub frame: Option<ScreenRect>,
}

/// One capture as a backend made it.
pub(crate) struct RawCapture {
    pub png: Vec<u8>,
    pub image_width: u32,
    pub image_height: u32,
    /// The part of the screen the image shows.
    pub area: ScreenRect,
    pub elements: Vec<RawElement>,
    pub truncated: bool,
}

/// One element an agent can name by `id` in its next action. Positions are screenshot pixels.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Element {
    /// Valid for this view only.
    pub id: usize,
    /// What it is, in the operating system's words, e.g. `AXButton`.
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(skip_serializing_if = "is_true")]
    pub enabled: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub focused: bool,
    /// `[x, y, width, height]`, absent when the element is not in the screenshot or the app does
    /// not say where it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<[i64; 4]>,
}

// serde's `skip_serializing_if` passes a reference.
#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_true(flag: &bool) -> bool {
    *flag
}

#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_false(flag: &bool) -> bool {
    !*flag
}

/// One app's windows and elements at one moment.
pub struct AppView {
    /// The screenshot, as PNG.
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub elements: Vec<Element>,
    /// The app has more elements than were read.
    pub elements_truncated: bool,
    pub(crate) raw_elements: Vec<RawElement>,
    pub(crate) area: ScreenRect,
}

impl AppView {
    pub(crate) fn from_raw(raw: RawCapture) -> Self {
        let mut view = AppView {
            png: raw.png,
            width: raw.image_width,
            height: raw.image_height,
            elements: Vec::new(),
            elements_truncated: raw.truncated,
            raw_elements: Vec::new(),
            area: raw.area,
        };
        view.elements = raw
            .elements
            .iter()
            .enumerate()
            .map(|(id, element)| Element {
                id,
                role: element.reference.role.clone(),
                name: element.reference.name.clone(),
                value: element.value.clone(),
                enabled: element.enabled,
                focused: element.focused,
                bounds: element
                    .frame
                    .filter(|frame| frame.intersection(&view.area).is_some())
                    .map(|frame| view.to_image_bounds(&frame)),
            })
            .collect();
        view.raw_elements = raw.elements;
        view
    }

    fn to_image_bounds(&self, frame: &ScreenRect) -> [i64; 4] {
        let horizontal = f64::from(self.width) / self.area.width;
        let vertical = f64::from(self.height) / self.area.height;
        [
            ((frame.x - self.area.x) * horizontal).round() as i64,
            ((frame.y - self.area.y) * vertical).round() as i64,
            (frame.width * horizontal).round() as i64,
            (frame.height * vertical).round() as i64,
        ]
    }

    /// Where a screenshot pixel is on screen.
    ///
    /// # Errors
    /// When the point is outside the screenshot.
    pub(crate) fn to_screen(&self, x: f64, y: f64) -> Result<(f64, f64), String> {
        let (width, height) = (f64::from(self.width), f64::from(self.height));
        if !(0.0..width).contains(&x) || !(0.0..height).contains(&y) {
            return Err(format!(
                "({x}, {y}) is outside the {}x{} screenshot",
                self.width, self.height
            ));
        }
        Ok((
            self.area.x + x * self.area.width / width,
            self.area.y + y * self.area.height / height,
        ))
    }

    pub(crate) fn element(&self, id: usize) -> Result<&RawElement, String> {
        match self.raw_elements.get(id) {
            Some(element) => Ok(element),
            None => Err(format!(
                "There is no element {id} in the last snapshot of this app"
            )),
        }
    }
}

/// Trims and shortens text from an app; `None` when nothing is left.
pub(crate) fn clean_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= MAX_TEXT_CHARS {
        return Some(trimmed.to_string());
    }
    let mut short: String = trimmed.chars().take(MAX_TEXT_CHARS).collect();
    short.push('…');
    Some(short)
}

/// The pixel size of a screenshot of a `width` by `height` area whose screen has `scale` pixels
/// per unit, within [`MAX_IMAGE_EDGE`].
pub(crate) fn image_size(width: f64, height: f64, scale: f64) -> (u32, u32) {
    let longest = (width.max(height) * scale).max(1.0);
    let factor = if longest > MAX_IMAGE_EDGE {
        scale * MAX_IMAGE_EDGE / longest
    } else {
        scale
    };
    (
        (width * factor).round().max(1.0) as u32,
        (height * factor).round().max(1.0) as u32,
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn element(role: &str, name: &str, frame: Option<ScreenRect>) -> RawElement {
        RawElement {
            reference: ElementRef {
                path: vec![0],
                role: role.to_string(),
                name: clean_text(name),
            },
            value: None,
            enabled: true,
            focused: false,
            frame,
        }
    }

    pub(crate) fn view(elements: Vec<RawElement>) -> AppView {
        // A 400x200 area at (100, 50) shown as an 800x400 image, like a Retina window.
        AppView::from_raw(RawCapture {
            png: Vec::new(),
            image_width: 800,
            image_height: 400,
            area: ScreenRect {
                x: 100.0,
                y: 50.0,
                width: 400.0,
                height: 200.0,
            },
            elements,
            truncated: false,
        })
    }

    #[test]
    fn image_and_screen_positions_convert_both_ways() {
        let frame = ScreenRect {
            x: 150.0,
            y: 75.0,
            width: 50.0,
            height: 20.0,
        };
        let view = view(vec![element("AXButton", "OK", Some(frame))]);
        let bounds = view.elements.first().and_then(|element| element.bounds);
        assert_eq!(bounds, Some([100, 50, 100, 40]));
        assert_eq!(view.to_screen(100.0, 50.0), Ok((150.0, 75.0)));
    }

    #[test]
    fn points_outside_the_screenshot_are_refused() {
        let view = view(Vec::new());
        assert!(view.to_screen(800.0, 10.0).is_err());
        assert!(view.to_screen(-1.0, 10.0).is_err());
        assert!(view.to_screen(f64::NAN, 10.0).is_err());
        assert!(view.element(0).is_err());
    }

    #[test]
    fn large_screenshots_are_scaled_down_and_small_ones_keep_their_pixels() {
        assert_eq!(image_size(400.0, 200.0, 2.0), (800, 400));
        assert_eq!(image_size(3136.0, 1568.0, 1.0), (1568, 784));
        assert_eq!(image_size(1568.0, 784.0, 2.0), (1568, 784));
    }

    #[test]
    fn element_text_is_trimmed_and_shortened() {
        assert_eq!(clean_text("  Save  "), Some("Save".to_string()));
        assert_eq!(clean_text(" \n "), None);
        let long = clean_text(&"é".repeat(MAX_TEXT_CHARS + 5));
        assert_eq!(
            long.map(|text| text.chars().count()),
            Some(MAX_TEXT_CHARS + 1)
        );
    }

    #[test]
    fn rectangles_join_and_clip() {
        let left = ScreenRect {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        let right = ScreenRect { x: 5.0, ..left };
        assert_eq!(left.union(&right).width, 15.0);
        assert_eq!(left.intersection(&right).map(|rect| rect.width), Some(5.0));
        let apart = ScreenRect { x: 20.0, ..left };
        assert_eq!(left.intersection(&apart), None);
    }
}

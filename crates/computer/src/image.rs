//! Screenshots on platforms that hand over raw pixels: joining an app's windows on one canvas,
//! scaling down and PNG encoding. macOS does all of this itself.

use crate::view::{ScreenRect, image_size};

/// Bound intermediate images too. Offscreen windows may be arbitrarily far apart.
pub(crate) const MAX_PIXELS: u64 = 64_000_000;

/// An RGBA image, four bytes per pixel, rows top to bottom without padding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Pixels {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

impl Pixels {
    /// A see-through image.
    pub fn new(width: u32, height: u32) -> Self {
        Pixels {
            width,
            height,
            rgba: vec![0; width as usize * height as usize * 4],
        }
    }

    /// Builds an image from 32-bit BGRA or BGRX rows, the order Windows and X11 use. Their
    /// fourth byte is often left empty, so every pixel is made opaque. `None` when there are
    /// fewer bytes than the size needs.
    pub fn from_bgrx(width: u32, height: u32, bgrx: &[u8]) -> Option<Self> {
        let length = width as usize * height as usize * 4;
        let Some(bytes) = bgrx.get(..length) else {
            return None;
        };
        let mut rgba = Vec::with_capacity(length);
        for [blue, green, red, _] in bytes.as_chunks::<4>().0 {
            rgba.extend_from_slice(&[*red, *green, *blue, 255]);
        }
        Some(Pixels {
            width,
            height,
            rgba,
        })
    }

    /// Draws `other` over this image with its top left corner at (`left`, `top`), cutting off
    /// what falls outside.
    pub fn draw(&mut self, other: &Pixels, left: i32, top: i32) {
        let (width, height) = (i64::from(self.width), i64::from(self.height));
        let first_column = i64::from(left).max(0);
        let last_column = (i64::from(left) + i64::from(other.width)).min(width);
        if first_column >= last_column {
            return;
        }
        let row_bytes = (last_column - first_column) as usize * 4;
        for row in 0..i64::from(other.height) {
            let target_row = i64::from(top) + row;
            if target_row < 0 || target_row >= height {
                continue;
            }
            let source_start =
                (row * i64::from(other.width) + (first_column - i64::from(left))) as usize * 4;
            let target_start = (target_row * width + first_column) as usize * 4;
            if let (Some(source), Some(target)) = (
                other.rgba.get(source_start..source_start + row_bytes),
                self.rgba.get_mut(target_start..target_start + row_bytes),
            ) {
                target.copy_from_slice(source);
            }
        }
    }

    /// Shrinks the image by averaging, which keeps small text readable. Never enlarges.
    fn shrink_to(&self, width: u32, height: u32) -> Pixels {
        if width >= self.width || height >= self.height {
            return self.clone();
        }
        let mut shrunk = Pixels::new(width, height);
        for (index, target) in shrunk.rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let column = index as u64 % u64::from(width);
            let row = index as u64 / u64::from(width);
            let left = column * u64::from(self.width) / u64::from(width);
            let right = (column + 1) * u64::from(self.width) / u64::from(width);
            let top = row * u64::from(self.height) / u64::from(height);
            let bottom = (row + 1) * u64::from(self.height) / u64::from(height);
            let mut sums = [0_u64; 4];
            let mut count = 0_u64;
            for source_row in top..bottom {
                let start = ((source_row * u64::from(self.width) + left) * 4) as usize;
                let end = ((source_row * u64::from(self.width) + right) * 4) as usize;
                let Some(pixels) = self.rgba.get(start..end) else {
                    continue;
                };
                for pixel in pixels.as_chunks::<4>().0 {
                    for (sum, channel) in sums.iter_mut().zip(pixel) {
                        *sum += u64::from(*channel);
                    }
                    count += 1;
                }
            }
            if let Some(count) = std::num::NonZeroU64::new(count) {
                for (channel, sum) in target.iter_mut().zip(sums) {
                    *channel = (sum / count) as u8;
                }
            }
        }
        shrunk
    }

    /// Scales the image down to screenshot size and encodes it.
    ///
    /// # Errors
    /// When PNG encoding fails.
    pub fn to_screenshot(&self) -> Result<Screenshot, String> {
        let (width, height) = image_size(f64::from(self.width), f64::from(self.height), 1.0);
        let shrunk = self.shrink_to(width, height);
        match encode_png(&shrunk) {
            Ok(png) => Ok(Screenshot {
                png,
                width: shrunk.width,
                height: shrunk.height,
            }),
            Err(err) => Err(format!("Encoding the screenshot failed: {err}")),
        }
    }
}

pub(crate) struct Screenshot {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

fn encode_png(pixels: &Pixels) -> Result<Vec<u8>, png::EncodingError> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, pixels.width, pixels.height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    // `fdeflate`-backed fast compression cuts CPU encoding time 4-8x on large screenshots.
    encoder.set_compression(png::Compression::Fast);
    let mut writer = match encoder.write_header() {
        Ok(writer) => writer,
        Err(err) => return Err(err),
    };
    if let Err(err) = writer.write_image_data(&pixels.rgba) {
        return Err(err);
    }
    if let Err(err) = writer.finish() {
        return Err(err);
    }
    Ok(bytes)
}

/// Joins windows, given bottom to top, on one see-through canvas covering all of them. Returns
/// the canvas and the screen area it shows; `None` without any visible window.
pub(crate) fn join_windows(windows: &[(ScreenRect, Pixels)]) -> Option<(ScreenRect, Pixels)> {
    let mut area: Option<ScreenRect> = None;
    for (frame, _) in windows {
        area = Some(match area {
            Some(area) => area.union(frame),
            None => *frame,
        });
    }
    let Some(area) = area.filter(|area| !area.is_empty()) else {
        return None;
    };
    if area.width * area.height > MAX_PIXELS as f64 {
        return None;
    }
    let mut canvas = Pixels::new(area.width.round() as u32, area.height.round() as u32);
    for (frame, pixels) in windows {
        canvas.draw(
            pixels,
            (frame.x - area.x).round() as i32,
            (frame.y - area.y).round() as i32,
        );
    }
    Some((area, canvas))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(width: u32, height: u32, color: [u8; 4]) -> Pixels {
        Pixels {
            width,
            height,
            rgba: color.repeat((width * height) as usize),
        }
    }

    fn pixel(pixels: &Pixels, x: usize, y: usize) -> Option<&[u8]> {
        let start = (y * pixels.width as usize + x) * 4;
        pixels.rgba.get(start..start + 4)
    }

    #[test]
    fn blue_green_red_rows_become_opaque_rgba() {
        let pixels = Pixels::from_bgrx(1, 1, &[1, 2, 3, 0]);
        assert_eq!(pixels.map(|pixels| pixels.rgba), Some(vec![3, 2, 1, 255]));
        assert_eq!(Pixels::from_bgrx(2, 1, &[1, 2, 3, 0]), None);
    }

    #[test]
    fn windows_join_in_stacking_order_and_gaps_stay_empty() {
        let rect = |x, y, width, height| ScreenRect {
            x,
            y,
            width,
            height,
        };
        let red = [255, 0, 0, 255];
        let green = [0, 255, 0, 255];
        let Some((area, canvas)) = join_windows(&[
            (rect(-10.0, 0.0, 4.0, 4.0), solid(4, 4, red)),
            (rect(-8.0, 2.0, 4.0, 4.0), solid(4, 4, green)),
        ]) else {
            panic!("two windows must join");
        };
        assert_eq!(area, rect(-10.0, 0.0, 6.0, 6.0));
        assert_eq!(pixel(&canvas, 0, 0), Some(red.as_slice()));
        assert_eq!(pixel(&canvas, 3, 3), Some(green.as_slice()));
        // Between the windows there is another app, which must not show.
        assert_eq!(pixel(&canvas, 5, 0), Some([0, 0, 0, 0].as_slice()));
        assert!(join_windows(&[]).is_none());
        let frame = ScreenRect {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        let distant = ScreenRect {
            x: 100_000.0,
            y: 100_000.0,
            ..frame
        };
        assert!(
            join_windows(&[(frame, Pixels::new(10, 10)), (distant, Pixels::new(10, 10))]).is_none()
        );
    }

    #[test]
    fn large_images_shrink_by_averaging_and_encode() {
        let mut pixels = Pixels::new(4, 2);
        pixels.draw(&solid(2, 2, [200, 200, 200, 255]), 0, 0);
        let shrunk = pixels.shrink_to(1, 1);
        assert_eq!(shrunk.rgba, vec![100, 100, 100, 127]);

        let Ok(screenshot) = solid(2560, 10, [9, 9, 9, 255]).to_screenshot() else {
            panic!("encoding must work");
        };
        assert_eq!((screenshot.width, screenshot.height), (1280, 5));
        assert!(screenshot.png.starts_with(b"\x89PNG"));
    }
}

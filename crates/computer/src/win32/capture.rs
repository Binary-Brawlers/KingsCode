//! One-window Windows Graphics Capture with a CPU-readable Direct3D staging texture.

use std::sync::OnceLock;
use std::time::{Duration, Instant};
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat};
use windows::Win32::Foundation::{HMODULE, HWND};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::System::Com::CoIncrementMTAUsage;
use windows::Win32::System::WinRT::{
    Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
    Graphics::Capture::IGraphicsCaptureItemInterop,
    RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize,
};
use windows::core::{Interface, factory};

use crate::image::Pixels;

/// Keeps the Windows runtime loaded until the app quits.
///
/// The `windows` crate remembers some capture objects for the whole process. When the last thread
/// using the runtime leaves it, Windows can unload the code behind them, and the next call would
/// crash the app.
fn keep_runtime_loaded() -> bool {
    static IS_KEPT: OnceLock<bool> = OnceLock::new();
    // SAFETY: takes no input. The returned cookie is deliberately never given back.
    *IS_KEPT.get_or_init(|| unsafe { CoIncrementMTAUsage() }.is_ok())
}

/// Balance each successful WinRT initialization on the same blocking worker.
fn with_runtime<T>(work: impl FnOnce() -> Option<T>) -> Option<T> {
    if !keep_runtime_loaded() {
        return None;
    }
    // SAFETY: these workers use the multithreaded apartment, with no WinRT objects
    // escaping the closure.
    if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
        return None;
    }
    let result = work();
    unsafe { RoUninitialize() };
    result
}

pub(super) fn is_supported() -> bool {
    with_runtime(|| {
        Some(
            factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>().is_ok()
                && matches!(GraphicsCaptureSession::IsSupported(), Ok(true)),
        )
    }) == Some(true)
}

pub(super) fn window_pixels(window: HWND) -> Option<Pixels> {
    with_runtime(|| capture_window(window))
}

fn capture_window(window: HWND) -> Option<Pixels> {
    let Ok(interop) = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>() else {
        return None;
    };
    // SAFETY: Windows validates the top-level HWND and returns an owned capture item.
    let Ok(item) = (unsafe { interop.CreateForWindow::<GraphicsCaptureItem>(window) }) else {
        return None;
    };
    let Ok(size) = item.Size() else { return None };
    if size.Width <= 0
        || size.Height <= 0
        || size.Width as u64 * size.Height as u64 > crate::image::MAX_PIXELS
    {
        return None;
    }
    let mut device = None;
    let mut context = None;
    for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
        // SAFETY: both output slots are valid. WARP supports machines without a hardware adapter.
        if unsafe {
            D3D11CreateDevice(
                None,
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        }
        .is_ok()
        {
            break;
        }
    }
    let (Some(device), Some(context)) = (device, context) else {
        return None;
    };
    let Ok(dxgi) = device.cast::<IDXGIDevice>() else {
        return None;
    };
    // SAFETY: dxgi belongs to the live D3D11 device used for readback below.
    let Ok(graphics) = (unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) })
        .and_then(|object| object.cast::<IDirect3DDevice>())
    else {
        return None;
    };
    let Ok(pool) = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &graphics,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    ) else {
        return None;
    };
    let Ok(session) = pool.CreateCaptureSession(&item) else {
        let _ = pool.Close();
        return None;
    };
    // Cursor exclusion is optional on earlier Windows 10 releases.
    let _ = session.SetIsCursorCaptureEnabled(false);
    let mut pixels = None;
    if session.StartCapture().is_ok() {
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if let Ok(frame) = pool.TryGetNextFrame() {
                // A resize can leave undefined pixels outside the new content.
                if frame.ContentSize() == Ok(size) {
                    pixels = read_frame(&device, &context, &frame);
                }
                let _ = frame.Close();
                break;
            }
            std::thread::sleep(Duration::from_millis(4));
        }
    }
    let _ = session.Close();
    let _ = pool.Close();
    pixels
}

/// Copy the texture while the frame is held, excluding GPU row padding.
fn read_frame(
    device: &ID3D11Device,
    context: &ID3D11DeviceContext,
    frame: &Direct3D11CaptureFrame,
) -> Option<Pixels> {
    let Ok(access) = frame
        .Surface()
        .and_then(|surface| surface.cast::<IDirect3DDxgiInterfaceAccess>())
    else {
        return None;
    };
    // SAFETY: this surface is a BGRA texture from our D3D frame pool.
    let Ok(texture) = (unsafe { access.GetInterface::<ID3D11Texture2D>() }) else {
        return None;
    };
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { texture.GetDesc(&mut desc) };
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = 0;
    desc.MiscFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    let mut staging = None;
    // SAFETY: the staging texture has the same shape and format as the frame.
    if unsafe { device.CreateTexture2D(&desc, None, Some(&mut staging)) }.is_err() {
        return None;
    }
    let Some(staging) = staging else { return None };
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    unsafe {
        context.CopyResource(&staging, &texture);
        if context
            .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
            .is_err()
        {
            return None;
        }
    }
    let row_bytes = desc.Width as usize * 4;
    let stride = mapped.RowPitch as usize;
    let mut bytes = Vec::with_capacity(row_bytes * desc.Height as usize);
    if !mapped.pData.is_null() && stride >= row_bytes {
        for row in 0..desc.Height as usize {
            // SAFETY: successful Map gives Height rows at RowPitch spacing until Unmap.
            let source = unsafe {
                std::slice::from_raw_parts(mapped.pData.cast::<u8>().add(row * stride), row_bytes)
            };
            bytes.extend_from_slice(source);
        }
    }
    unsafe { context.Unmap(&staging, 0) };
    Pixels::from_bgrx(desc.Width, desc.Height, &bytes)
}

#[cfg(test)]
mod tests {
    use super::is_supported;

    /// Each check runs on its own thread and leaves the Windows runtime again, which used to
    /// crash a later check.
    #[test]
    fn repeated_support_checks_do_not_crash() {
        let expected = is_supported();
        for _ in 0..50 {
            let checks: Vec<_> = (0..4).map(|_| std::thread::spawn(is_supported)).collect();
            for check in checks {
                match check.join() {
                    Ok(supported) => assert_eq!(supported, expected),
                    Err(_) => panic!("a support check panicked"),
                }
            }
        }
    }
}

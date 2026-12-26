//! Detects Linux desktops that draw without a graphics card, such as many virtual machines and
//! remote desktops.
//!
//! Mesa then compiles and runs shaders on the CPU. KingsBot's shaders can hold up the page for
//! minutes there, so the page shows its still picture instead. The page cannot tell by itself:
//! WebKit reports the same made-up GPU name everywhere.

use std::sync::OnceLock;

use tauri::{Manager, Runtime, WebviewWindowBuilder};

/// Read by `drawsInSoftware` in `softwareGraphics.ts`.
const SOFTWARE_GRAPHICS_SCRIPT: &str = "window.__KINGSCODE_SOFTWARE_GRAPHICS__ = true";

static DRAWS_IN_SOFTWARE: OnceLock<bool> = OnceLock::new();

/// Starts the check early, so opening the first window rarely has to wait for it.
pub fn start_detection() {
    if cfg!(target_os = "linux") {
        let _ = std::thread::Builder::new()
            .name("graphics-check".to_string())
            .spawn(draws_in_software);
    }
}

/// Tells the window's page when it has no graphics card to draw with.
pub fn describe_to_page<R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'_, R, M>,
) -> WebviewWindowBuilder<'_, R, M> {
    if draws_in_software() {
        builder.initialization_script(SOFTWARE_GRAPHICS_SCRIPT)
    } else {
        builder
    }
}

fn draws_in_software() -> bool {
    *DRAWS_IN_SOFTWARE.get_or_init(|| match renderer_name() {
        Some(name) => {
            let software = is_software_renderer(&name);
            tracing::info!(renderer = %name, software, "checked the graphics renderer");
            software
        }
        None => false,
    })
}

/// Whether an OpenGL renderer name is one of Mesa's CPU renderers.
fn is_software_renderer(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["llvmpipe", "softpipe", "swrast", "software rasterizer"]
        .iter()
        .any(|software| name.contains(software))
}

#[cfg(not(target_os = "linux"))]
fn renderer_name() -> Option<String> {
    None
}

/// The OpenGL renderer the system picks, or `None` if it cannot be told.
#[cfg(target_os = "linux")]
fn renderer_name() -> Option<String> {
    // NVIDIA's own driver may not offer the display type used below. Mesa would answer instead,
    // with a CPU renderer that says nothing about the card.
    if std::path::Path::new("/dev/nvidiactl").exists() {
        return None;
    }
    egl::renderer_name()
}

#[cfg(target_os = "linux")]
mod egl {
    use std::ffi::{CStr, c_char, c_int, c_uint, c_void};
    use std::ptr::{null, null_mut};

    use libloading::Library;

    type Handle = *mut c_void;

    const PLATFORM_SURFACELESS_MESA: c_uint = 0x31DD;
    const OPENGL_ES_API: c_uint = 0x30A0;
    const SURFACE_TYPE: c_int = 0x3033;
    const PBUFFER_BIT: c_int = 0x0001;
    const RENDERABLE_TYPE: c_int = 0x3040;
    const OPENGL_ES2_BIT: c_int = 0x0004;
    const CONTEXT_CLIENT_VERSION: c_int = 0x3098;
    const NONE: c_int = 0x3038;
    const GL_RENDERER: c_uint = 0x1F01;

    type GetProcAddress = unsafe extern "C" fn(*const c_char) -> Handle;
    type GetPlatformDisplay = unsafe extern "C" fn(c_uint, Handle, *const c_int) -> Handle;
    type Initialize = unsafe extern "C" fn(Handle, *mut c_int, *mut c_int) -> c_uint;
    type BindApi = unsafe extern "C" fn(c_uint) -> c_uint;
    type ChooseConfig =
        unsafe extern "C" fn(Handle, *const c_int, *mut Handle, c_int, *mut c_int) -> c_uint;
    type CreateContext = unsafe extern "C" fn(Handle, Handle, Handle, *const c_int) -> Handle;
    type MakeCurrent = unsafe extern "C" fn(Handle, Handle, Handle, Handle) -> c_uint;
    type DestroyContext = unsafe extern "C" fn(Handle, Handle) -> c_uint;
    type Terminate = unsafe extern "C" fn(Handle) -> c_uint;
    type GetString = unsafe extern "C" fn(c_uint) -> *const c_char;

    /// Opens a display of its own, without a window, and asks it which renderer it uses.
    pub fn renderer_name() -> Option<String> {
        // SAFETY: Loading the system's EGL library runs its initializers, as any OpenGL program
        // does. The signatures match the EGL 1.5 and OpenGL ES 2 headers, every handle is
        // checked before use, and the library stays loaded, so its symbols stay valid.
        unsafe {
            let egl = match Library::new("libEGL.so.1") {
                // Drivers keep thread-local state that must outlive this function.
                Ok(library) => Box::leak(Box::new(library)),
                Err(_) => return None,
            };
            let (
                Ok(get_proc_address),
                Ok(initialize),
                Ok(bind_api),
                Ok(choose_config),
                Ok(create_context),
                Ok(make_current),
                Ok(destroy_context),
                Ok(terminate),
            ) = (
                egl.get::<GetProcAddress>("eglGetProcAddress"),
                egl.get::<Initialize>("eglInitialize"),
                egl.get::<BindApi>("eglBindAPI"),
                egl.get::<ChooseConfig>("eglChooseConfig"),
                egl.get::<CreateContext>("eglCreateContext"),
                egl.get::<MakeCurrent>("eglMakeCurrent"),
                egl.get::<DestroyContext>("eglDestroyContext"),
                egl.get::<Terminate>("eglTerminate"),
            )
            else {
                return None;
            };
            let get_platform_display = get_proc_address(c"eglGetPlatformDisplayEXT".as_ptr());
            let get_string = get_proc_address(c"glGetString".as_ptr());
            if get_platform_display.is_null() || get_string.is_null() {
                return None;
            }
            let get_platform_display =
                std::mem::transmute::<Handle, GetPlatformDisplay>(get_platform_display);
            let get_string = std::mem::transmute::<Handle, GetString>(get_string);

            let display = get_platform_display(PLATFORM_SURFACELESS_MESA, null_mut(), null());
            if display.is_null() || initialize(display, null_mut(), null_mut()) == 0 {
                return None;
            }
            let mut name = None;
            let config_attributes = [
                SURFACE_TYPE,
                PBUFFER_BIT,
                RENDERABLE_TYPE,
                OPENGL_ES2_BIT,
                NONE,
            ];
            let mut config = null_mut();
            let mut count = 0;
            if bind_api(OPENGL_ES_API) != 0
                && choose_config(
                    display,
                    config_attributes.as_ptr(),
                    &mut config,
                    1,
                    &mut count,
                ) != 0
                && count > 0
            {
                let context_attributes = [CONTEXT_CLIENT_VERSION, 2, NONE];
                let context =
                    create_context(display, config, null_mut(), context_attributes.as_ptr());
                if !context.is_null() {
                    if make_current(display, null_mut(), null_mut(), context) != 0 {
                        let renderer = get_string(GL_RENDERER);
                        if !renderer.is_null() {
                            name = Some(CStr::from_ptr(renderer).to_string_lossy().into_owned());
                        }
                        make_current(display, null_mut(), null_mut(), null_mut());
                    }
                    destroy_context(display, context);
                }
            }
            terminate(display);
            name
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_software_renderer;

    #[test]
    fn recognizes_mesas_cpu_renderers() {
        for name in [
            "llvmpipe (LLVM 15.0.7, 256 bits)",
            "softpipe",
            "Software Rasterizer",
        ] {
            assert!(is_software_renderer(name), "{name}");
        }
    }

    #[test]
    fn keeps_graphics_cards_and_accelerated_virtual_machines() {
        for name in [
            "Mesa Intel(R) UHD Graphics 620 (KBL GT2)",
            "AMD Radeon RX 6600 (radeonsi, navi23, LLVM 17.0.6, DRM 3.57)",
            "NVIDIA GeForce RTX 3060/PCIe/SSE2",
            "virgl (Mesa Intel(R) Xe Graphics)",
            "SVGA3D; build: RELEASE;  LLVM;",
        ] {
            assert!(!is_software_renderer(name), "{name}");
        }
    }
}

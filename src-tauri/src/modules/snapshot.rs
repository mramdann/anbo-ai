//! SnapShot (round 178), as T3 has it: a picture of another app's window, and
//! the text Windows' accessibility tree reads in it, put in a thread's message
//! as attachments. Picked from a list in the message box, or the window in
//! front taken with a global shortcut that the user can turn off.
//!
//! Nothing is taken without the user asking: the list only names windows, and
//! a window is captured when one is picked or the shortcut is pressed.

use serde::Serialize;
use tauri::Emitter;
use tauri_plugin_global_shortcut::GlobalShortcutExt;

pub const SHORTCUT: &str = "ctrl+alt+shift+s";
/// The main window hears this with the window in front, to snapshot it.
pub const EVENT: &str = "anbo:snapshot-window";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowEntry {
    /// The window handle, as a number the other commands take back.
    pub id: i64,
    pub title: String,
    /// The program's file name, without ".exe".
    pub app: String,
}

/// The windows a snapshot can be taken of: shown, titled, not minimised and
/// not Anbo's own, front first.
#[tauri::command]
pub async fn anbo_snapshot_windows() -> Result<Vec<WindowEntry>, String> {
    tauri::async_runtime::spawn_blocking(platform::list)
        .await
        .map_err(|e| e.to_string())?
}

/// The window as pixels: width and height as two little-endian u32, then
/// BGRA rows from the top.
#[tauri::command]
pub async fn anbo_snapshot_window(id: i64) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || platform::capture(id))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// The text Windows' accessibility tree reads in the window, at most 20 000
/// characters, given up after about a second and a half.
#[tauri::command]
pub async fn anbo_snapshot_text(id: i64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || platform::text(id))
        .await
        .map_err(|e| e.to_string())?
}

/// Turns the global shortcut on or off; off by the user's word in Settings.
#[tauri::command]
pub fn anbo_snapshot_shortcut(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    if !platform::SUPPORTED {
        return Ok(());
    }
    let shortcuts = app.global_shortcut();
    let registered = shortcuts.is_registered(SHORTCUT);
    if enabled && !registered {
        shortcuts
            .register(SHORTCUT)
            .map_err(|e| format!("Could not register Ctrl+Alt+Shift+S: {e}"))?;
    } else if !enabled && registered {
        shortcuts.unregister(SHORTCUT).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The shortcut was pressed: the window in front goes to the main window, to
/// be taken and put in the thread written in last.
pub fn handle_shortcut(app: &tauri::AppHandle) {
    if let Some(window) = platform::front() {
        let _ = app.emit_to("main", EVENT, window);
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::WindowEntry;
    use std::ffi::c_void;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use windows::core::{BOOL, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HGDIOBJ, SRCCOPY,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, TreeScope_Children, TreeScope_Subtree,
        UIA_TitleBarControlTypeId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowRect,
        GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, GWL_EXSTYLE, GW_OWNER, WS_EX_TOOLWINDOW,
    };

    pub const SUPPORTED: bool = true;
    /// Renders windows a plain copy would leave black (Chromium, WinUI).
    const PW_RENDERFULLCONTENT: u32 = 2;
    const MAX_SIDE: i32 = 8192;
    const TEXT_LIMIT: usize = 20_000;
    const TEXT_WITHIN: Duration = Duration::from_millis(1500);

    fn handle(id: i64) -> Result<HWND, String> {
        let window = HWND(id as isize as *mut c_void);
        if id == 0 || !unsafe { IsWindow(Some(window)) }.as_bool() {
            return Err("that window is gone".into());
        }
        if process_of(window) == std::process::id() {
            return Err("that is Anbo's own window".into());
        }
        Ok(window)
    }

    fn process_of(window: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
        pid
    }

    fn title_of(window: HWND) -> String {
        let length = unsafe { GetWindowTextLengthW(window) };
        if length <= 0 {
            return String::new();
        }
        let mut buffer = vec![0u16; length as usize + 1];
        let got = unsafe { GetWindowTextW(window, &mut buffer) };
        String::from_utf16_lossy(&buffer[..got.max(0) as usize])
    }

    fn app_of(pid: u32) -> String {
        let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) })
        else {
            return String::new();
        };
        let mut buffer = vec![0u16; 1024];
        let mut size = buffer.len() as u32;
        let got = unsafe {
            QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(buffer.as_mut_ptr()),
                &mut size,
            )
        };
        let _ = unsafe { CloseHandle(process) };
        if got.is_err() {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buffer[..size as usize]);
        let name = path.rsplit(['\\', '/']).next().unwrap_or("").to_string();
        name.strip_suffix(".exe")
            .or_else(|| name.strip_suffix(".EXE"))
            .map(str::to_string)
            .unwrap_or(name)
    }

    fn listable(window: HWND) -> bool {
        unsafe {
            if !IsWindowVisible(window).as_bool() || IsIconic(window).as_bool() {
                return false;
            }
            if GetWindow(window, GW_OWNER).is_ok_and(|owner| !owner.is_invalid()) {
                return false;
            }
            if GetWindowLongW(window, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0 {
                return false;
            }
            let mut cloaked = 0u32;
            if DwmGetWindowAttribute(
                window,
                DWMWA_CLOAKED,
                (&mut cloaked as *mut u32).cast(),
                std::mem::size_of::<u32>() as u32,
            )
            .is_ok()
                && cloaked != 0
            {
                return false;
            }
        }
        true
    }

    fn entry(window: HWND) -> Option<WindowEntry> {
        let pid = process_of(window);
        if pid == std::process::id() || !listable(window) {
            return None;
        }
        let title = title_of(window);
        if title.trim().is_empty() {
            return None;
        }
        Some(WindowEntry {
            id: window.0 as isize as i64,
            title,
            app: app_of(pid),
        })
    }

    unsafe extern "system" fn collect(window: HWND, data: LPARAM) -> BOOL {
        let list = &mut *(data.0 as *mut Vec<HWND>);
        if list.len() < 512 {
            list.push(window);
        }
        BOOL(1)
    }

    pub fn list() -> Result<Vec<WindowEntry>, String> {
        let mut windows: Vec<HWND> = Vec::new();
        unsafe {
            EnumWindows(
                Some(collect),
                LPARAM(&mut windows as *mut Vec<HWND> as isize),
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(windows.into_iter().filter_map(entry).take(60).collect())
    }

    pub fn front() -> Option<WindowEntry> {
        let window = unsafe { GetForegroundWindow() };
        if window.is_invalid() {
            return None;
        }
        entry(window)
    }

    struct Gdi {
        screen: windows::Win32::Graphics::Gdi::HDC,
        memory: windows::Win32::Graphics::Gdi::HDC,
        bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
        old: HGDIOBJ,
    }

    impl Drop for Gdi {
        fn drop(&mut self) {
            unsafe {
                SelectObject(self.memory, self.old);
                let _ = DeleteObject(self.bitmap.into());
                let _ = DeleteDC(self.memory);
                ReleaseDC(None, self.screen);
            }
        }
    }

    pub fn capture(id: i64) -> Result<Vec<u8>, String> {
        let window = handle(id)?;
        if unsafe { IsIconic(window) }.as_bool() {
            return Err("that window is minimised".into());
        }
        let mut rect = RECT::default();
        unsafe { GetWindowRect(window, &mut rect) }.map_err(|e| e.to_string())?;
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        if width <= 0 || height <= 0 || width > MAX_SIDE || height > MAX_SIDE {
            return Err("that window has no size to take".into());
        }
        let gdi = unsafe {
            let screen = GetDC(None);
            let memory = CreateCompatibleDC(Some(screen));
            let bitmap = CreateCompatibleBitmap(screen, width, height);
            let old = SelectObject(memory, bitmap.into());
            Gdi {
                screen,
                memory,
                bitmap,
                old,
            }
        };
        let printed =
            unsafe { PrintWindow(window, gdi.memory, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)) }
                .as_bool();
        let mut pixels = read(&gdi, width, height)?;
        // Some windows (games, video) print black: the screen then, when the
        // window is the one in front there.
        let blank = pixels
            .as_chunks::<4>()
            .0
            .iter()
            .all(|p| p[0] == 0 && p[1] == 0 && p[2] == 0);
        if (!printed || blank) && unsafe { GetForegroundWindow() } == window {
            unsafe {
                BitBlt(
                    gdi.memory,
                    0,
                    0,
                    width,
                    height,
                    Some(gdi.screen),
                    rect.left,
                    rect.top,
                    SRCCOPY,
                )
            }
            .map_err(|e| e.to_string())?;
            pixels = read(&gdi, width, height)?;
        } else if !printed {
            return Err("Windows could not draw that window".into());
        }
        let mut out = Vec::with_capacity(8 + pixels.len());
        out.extend_from_slice(&(width as u32).to_le_bytes());
        out.extend_from_slice(&(height as u32).to_le_bytes());
        out.extend_from_slice(&pixels);
        Ok(out)
    }

    fn read(gdi: &Gdi, width: i32, height: i32) -> Result<Vec<u8>, String> {
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                // Negative: rows from the top.
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; width as usize * height as usize * 4];
        let rows = unsafe {
            GetDIBits(
                gdi.memory,
                gdi.bitmap,
                0,
                height as u32,
                Some(pixels.as_mut_ptr().cast()),
                &mut info,
                DIB_RGB_COLORS,
            )
        };
        if rows != height {
            return Err("the window's picture could not be read".into());
        }
        Ok(pixels)
    }

    pub fn text(id: i64) -> Result<String, String> {
        let window = handle(id)?;
        let raw = window.0 as isize;
        let (tx, rx) = mpsc::channel();
        // Its own thread: a slow app's accessibility tree is not waited on
        // past the deadline.
        std::thread::spawn(move || {
            let _ = tx.send(read_text(HWND(raw as *mut c_void)));
        });
        match rx.recv_timeout(TEXT_WITHIN + Duration::from_millis(500)) {
            Ok(text) => Ok(text),
            Err(_) => Ok(String::new()),
        }
    }

    fn read_text(window: HWND) -> String {
        if unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_err() {
            return String::new();
        }
        let text = (|| -> Option<String> {
            let started = Instant::now();
            let automation: IUIAutomation =
                unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok()?;
            let root = unsafe { automation.ElementFromHandle(window) }.ok()?;
            let condition = unsafe { automation.CreateTrueCondition() }.ok()?;
            // The window's own parts, its title bar left out: that holds only
            // System, Minimize, Maximize and Close.
            let parts = unsafe { root.FindAll(TreeScope_Children, &condition) }.ok()?;
            let part_count = unsafe { parts.Length() }.unwrap_or_default().clamp(0, 200);
            let mut out = String::new();
            let mut last = String::new();
            let mut seen = 0;
            'parts: for part in 0..part_count {
                let Ok(part) = (unsafe { parts.GetElement(part) }) else {
                    continue;
                };
                if unsafe { part.CurrentControlType() }.ok() == Some(UIA_TitleBarControlTypeId) {
                    continue;
                }
                let Ok(elements) = (unsafe { part.FindAll(TreeScope_Subtree, &condition) }) else {
                    continue;
                };
                let count = unsafe { elements.Length() }.unwrap_or_default().max(0);
                for index in 0..count {
                    seen += 1;
                    if seen > 6000 || started.elapsed() > TEXT_WITHIN || out.len() >= TEXT_LIMIT {
                        break 'parts;
                    }
                    let Ok(element) = (unsafe { elements.GetElement(index) }) else {
                        continue;
                    };
                    let name = unsafe { element.CurrentName() }
                        .map(|value| value.to_string())
                        .unwrap_or_default();
                    let name = name.trim();
                    if name.is_empty() || name == last {
                        continue;
                    }
                    out.push_str(name);
                    out.push('\n');
                    last = name.to_string();
                }
            }
            let mut end = out.len().min(TEXT_LIMIT);
            while !out.is_char_boundary(end) {
                end -= 1;
            }
            out.truncate(end);
            Some(out)
        })()
        .unwrap_or_default();
        unsafe { CoUninitialize() };
        text
    }
}

#[cfg(not(target_os = "windows"))]
mod platform {
    use super::WindowEntry;

    pub const SUPPORTED: bool = false;

    pub fn list() -> Result<Vec<WindowEntry>, String> {
        Err("Snapshots of other windows work on Windows only".into())
    }
    pub fn front() -> Option<WindowEntry> {
        None
    }
    pub fn capture(_id: i64) -> Result<Vec<u8>, String> {
        Err("Snapshots of other windows work on Windows only".into())
    }
    pub fn text(_id: i64) -> Result<String, String> {
        Ok(String::new())
    }
}

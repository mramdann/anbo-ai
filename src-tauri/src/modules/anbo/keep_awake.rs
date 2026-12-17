//! Keeps Windows from sleeping while an agent works, when the user asks for
//! it. The request belongs to the thread that made it, so one thread of its
//! own holds it and lets it go when told or when Anbo ends.

use std::sync::{mpsc, Mutex};

static HOLDER: Mutex<Option<mpsc::Sender<()>>> = Mutex::new(None);

/// Turns the request on or off. Asking twice for the same state does nothing.
#[tauri::command]
pub fn anbo_keep_awake(on: bool) -> Result<(), String> {
    let mut holder = HOLDER.lock().unwrap_or_else(|e| e.into_inner());
    if !on {
        if let Some(stop) = holder.take() {
            let _ = stop.send(());
        }
        return Ok(());
    }
    if holder.is_some() {
        return Ok(());
    }
    let (stop, wait) = mpsc::channel::<()>();
    std::thread::Builder::new()
        .name("anbo-keep-awake".into())
        .spawn(move || {
            hold(true);
            // Until told, or until the sender is gone with the app.
            let _ = wait.recv();
            hold(false);
        })
        .map_err(|e| e.to_string())?;
    *holder = Some(stop);
    Ok(())
}

#[cfg(windows)]
fn hold(on: bool) {
    use windows_sys::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED,
    };
    let flags = if on {
        ES_CONTINUOUS | ES_SYSTEM_REQUIRED
    } else {
        ES_CONTINUOUS
    };
    // SAFETY: plain flags; the call only records this thread's request.
    unsafe {
        SetThreadExecutionState(flags);
    }
}

#[cfg(not(windows))]
fn hold(_on: bool) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn on_and_off_hold_one_thread() {
        anbo_keep_awake(true).unwrap();
        anbo_keep_awake(true).unwrap();
        assert!(HOLDER.lock().unwrap().is_some());
        anbo_keep_awake(false).unwrap();
        assert!(HOLDER.lock().unwrap().is_none());
        anbo_keep_awake(false).unwrap();
    }
}

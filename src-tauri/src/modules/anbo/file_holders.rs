//! Which processes have a file open, as Windows itself says. A CLI that keeps
//! its session file open for as long as it runs tells this way whose it is.

use std::path::Path;

/// The processes that hold `path` open, none for a file nobody has open.
/// `Err` when it cannot be told: the file is gone, the system does not say, or
/// it is not Windows.
#[cfg(not(windows))]
pub(super) fn of(_path: &Path) -> Result<Vec<u32>, ()> {
    Err(())
}

#[cfg(windows)]
pub(super) fn of(path: &Path) -> Result<Vec<u32>, ()> {
    windows::of_open(&std::fs::File::open(path).map_err(|_| ())?)
}

#[cfg(windows)]
pub(super) mod windows {
    use std::ffi::c_void;
    use std::fs::File;
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;

    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};

    const HOLDER_LIMIT: usize = 128;
    type Query = unsafe extern "system" fn(HANDLE, *mut IoStatus, *mut c_void, u32, i32) -> i32;

    #[repr(C)]
    #[derive(Default)]
    struct IoStatus {
        status: usize,
        information: usize,
    }

    fn query_function() -> Option<Query> {
        static FUNCTION: OnceLock<Option<Query>> = OnceLock::new();
        *FUNCTION.get_or_init(|| unsafe {
            let module_name: Vec<u16> = "ntdll.dll\0".encode_utf16().collect();
            let module = GetModuleHandleW(module_name.as_ptr());
            if module.is_null() {
                return None;
            }
            let function = GetProcAddress(module, c"NtQueryInformationFile".as_ptr().cast())?;
            Some(std::mem::transmute::<
                unsafe extern "system" fn() -> isize,
                Query,
            >(function))
        })
    }

    pub(in crate::modules::anbo) fn of_open(file: &File) -> Result<Vec<u32>, ()> {
        let query = query_function().ok_or(())?;
        let mut status = IoStatus::default();
        let mut output = [0usize; HOLDER_LIMIT + 1];
        // Class 47 is optional OS evidence. Unsupported/truncated results fail closed.
        let code = unsafe {
            query(
                file.as_raw_handle(),
                &mut status,
                output.as_mut_ptr().cast(),
                std::mem::size_of_val(&output) as u32,
                47,
            )
        };
        let count = output[0] as u32 as usize;
        if code != 0 || count > HOLDER_LIMIT {
            return Err(());
        }
        let required = (count + 1) * std::mem::size_of::<usize>();
        if status.information < required || status.information > std::mem::size_of_val(&output) {
            return Err(());
        }
        output[1..=count]
            .iter()
            .map(|pid| u32::try_from(*pid).map_err(|_| ()))
            .collect()
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn a_held_file_names_this_process_and_a_closed_one_nobody() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("session.lock");
        let writer = std::fs::File::create(&path).unwrap();
        writer.lock().unwrap();
        assert!(of(&path).unwrap().contains(&std::process::id()));
        drop(writer);
        assert!(of(&path).unwrap().is_empty());
    }
}

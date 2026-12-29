//! System folder picker used by the local Folders settings section. This runs
//! only when the owner clicks "Add folder"; tests inject a fake picker.
//!
//! `DesktopCore::pick_folder` calls `FolderPicker::pick_folder` inside
//! `tokio::task::spawn_blocking`, so every platform backend must be safe to run
//! off the GUI main thread:
//! - macOS keeps `/usr/bin/osascript` (`choose folder`), which presents the
//!   native macOS picker from a subprocess without touching AppKit's main
//!   thread requirement.
//! - Windows uses COM `IFileOpenDialog` (`FOS_PICKFOLDERS`) on an STA thread
//!   with our foreground window attached as owner when applicable, replacing
//!   the legacy PowerShell `WinForms.FolderBrowserDialog`.
//! - Linux prefers the XDG Desktop Portal (`org.freedesktop.portal.FileChooser`)
//!   over D-Bus (`zbus`) and falls back to `zenity` / `kdialog` when no portal
//!   is available, failing cleanly when no graphical display is present.

use std::sync::Arc;

#[cfg(any(target_os = "macos", target_os = "windows", unix))]
const PICKER_PROMPT: &str = "Choose a folder for tinybots";

pub trait FolderPicker: Send + Sync {
    /// Opens the system folder picker and returns the chosen path, or `None`
    /// when the owner cancels.
    fn pick_folder(&self) -> Result<Option<String>, String>;
}

pub fn system_folder_picker() -> Arc<dyn FolderPicker> {
    Arc::new(SystemFolderPicker)
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemFolderPicker;

impl FolderPicker for SystemFolderPicker {
    fn pick_folder(&self) -> Result<Option<String>, String> {
        platform::pick_folder()
    }
}

#[cfg_attr(not(unix), allow(dead_code))]
fn normalize_unix_picked_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed.trim_end_matches('/');
    if stripped.is_empty() && trimmed.starts_with('/') {
        Some("/".to_string())
    } else if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn normalize_windows_picked_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return Some(format!("{}:\\", bytes[0] as char));
    }
    let stripped = trimmed.trim_end_matches(['\\', '/']);
    if stripped.is_empty() {
        Some(trimmed.to_string())
    } else if stripped.len() == 2
        && stripped.as_bytes()[0].is_ascii_alphabetic()
        && stripped.as_bytes()[1] == b':'
    {
        Some(format!("{stripped}\\"))
    } else {
        Some(stripped.to_string())
    }
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn has_graphical_display_env(display: Option<&str>, wayland_display: Option<&str>) -> bool {
    display.is_some_and(|value| !value.trim().is_empty())
        || wayland_display.is_some_and(|value| !value.trim().is_empty())
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn portal_request_object_path(unique_name: &str, handle_token: &str) -> Option<String> {
    let sender = unique_name.trim().trim_start_matches(':');
    let token = handle_token.trim();
    if sender.is_empty() || token.is_empty() {
        return None;
    }
    let sanitized_sender = sender.replace('.', "_");
    Some(format!(
        "/org/freedesktop/portal/desktop/request/{sanitized_sender}/{token}"
    ))
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn parse_portal_folder_response(
    response_code: u32,
    uris: &[String],
) -> Result<Option<String>, String> {
    match response_code {
        0 => {
            let Some(uri) = uris.iter().find(|uri| !uri.trim().is_empty()) else {
                return Ok(None);
            };
            file_uri_to_unix_path(uri).map(Some)
        }
        // Per org.freedesktop.portal.Request: 1 = user cancelled, 2 = closed/ended.
        1 | 2 => Ok(None),
        code => Err(format!(
            "the desktop folder picker failed (status {code})"
        )),
    }
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn file_uri_to_unix_path(uri: &str) -> Result<String, String> {
    let parsed = url::Url::parse(uri)
        .map_err(|_| "the desktop folder picker returned an invalid folder URI".to_string())?;
    if parsed.scheme() != "file" {
        return Err("the desktop folder picker returned a non-file folder URI".to_string());
    }
    if let Some(host) = parsed.host_str()
        && !host.is_empty()
        && !host.eq_ignore_ascii_case("localhost")
    {
        return Err("the desktop folder picker returned a remote folder URI".to_string());
    }
    #[cfg(unix)]
    {
        let path = parsed
            .to_file_path()
            .map_err(|_| "the desktop folder picker returned an invalid folder path".to_string())?;
        let raw = path
            .to_str()
            .ok_or_else(|| "the chosen folder path is not valid UTF-8".to_string())?;
        normalize_unix_picked_path(raw)
            .ok_or_else(|| "the desktop folder picker returned an empty path".to_string())
    }
    #[cfg(not(unix))]
    {
        let decoded = percent_decode_utf8(parsed.path())?;
        normalize_unix_picked_path(&decoded)
            .ok_or_else(|| "the desktop folder picker returned an empty path".to_string())
    }
}

#[cfg(not(unix))]
#[allow(dead_code)]
fn percent_decode_utf8(input: &str) -> Result<String, String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).map_err(|_| "the chosen folder path is not valid UTF-8".to_string())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_macos_cancel_stderr(stderr: &str) -> bool {
    stderr.contains("-128") || stderr.to_ascii_lowercase().contains("cancel")
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn is_linux_cli_cancel(exit_code: Option<i32>, stderr: &str) -> bool {
    exit_code == Some(1) || stderr.to_ascii_lowercase().contains("cancel")
}

#[cfg(target_os = "macos")]
mod platform {
    use std::process::Command;

    use super::{PICKER_PROMPT, is_macos_cancel_stderr, normalize_unix_picked_path};

    pub(super) fn pick_folder() -> Result<Option<String>, String> {
        let script = format!("POSIX path of (choose folder with prompt \"{PICKER_PROMPT}\")");
        let output = Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(script)
            .output()
            .map_err(|err| format!("could not open the system folder picker: {err}"))?;
        if output.status.success() {
            let raw = String::from_utf8_lossy(&output.stdout);
            Ok(normalize_unix_picked_path(&raw))
        } else {
            let err = String::from_utf8_lossy(&output.stderr);
            if is_macos_cancel_stderr(&err) {
                Ok(None)
            } else {
                Err(format!("the system folder picker failed: {}", err.trim()))
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::ffi::c_void;

    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoCreateInstance,
        CoInitializeEx, CoTaskMemFree, CoUninitialize,
    };
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::Shell::{
        FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog,
        SIGDN_FILESYSPATH,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    use windows::core::HSTRING;

    use super::{PICKER_PROMPT, normalize_windows_picked_path};

    struct ComGuard;

    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    struct CoTaskMemGuard(*const c_void);

    impl Drop for CoTaskMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CoTaskMemFree(Some(self.0)) };
            }
        }
    }

    fn own_foreground_hwnd() -> Option<HWND> {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.0.is_null() {
                return None;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == GetCurrentProcessId() {
                Some(hwnd)
            } else {
                None
            }
        }
    }

    pub(super) fn pick_folder() -> Result<Option<String>, String> {
        pick_folder_on_sta(true)
    }

    fn pick_folder_on_sta(allow_spawn: bool) -> Result<Option<String>, String> {
        let hr = unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE)
        };
        if hr == RPC_E_CHANGED_MODE && allow_spawn {
            return std::thread::Builder::new()
                .name("tinybots-folder-picker".to_string())
                .spawn(|| pick_folder_on_sta(false))
                .map_err(|err| format!("could not start the system folder picker: {err}"))?
                .join()
                .map_err(|_| "the system folder picker ended unexpectedly".to_string())?;
        }
        if hr != S_OK && hr != S_FALSE {
            return Err(format!(
                "could not initialize the system folder picker ({hr})"
            ));
        }
        let _com_guard = ComGuard;

        let dialog: IFileOpenDialog = unsafe {
            CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
                .map_err(|err| format!("could not open the system folder picker: {err}"))?
        };
        let options = unsafe {
            dialog
                .GetOptions()
                .map_err(|err| format!("could not configure the system folder picker: {err}"))?
        };
        let title = HSTRING::from(PICKER_PROMPT);
        unsafe {
            dialog
                .SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR)
                .map_err(|err| format!("could not configure the system folder picker: {err}"))?;
            dialog
                .SetTitle(&title)
                .map_err(|err| format!("could not configure the system folder picker: {err}"))?;
        }

        let owner = own_foreground_hwnd();
        match unsafe { dialog.Show(owner) } {
            Ok(()) => {}
            Err(err) if err.code() == ERROR_CANCELLED.to_hresult() => return Ok(None),
            Err(err) => return Err(format!("the system folder picker failed: {err}")),
        }

        let item = unsafe {
            dialog
                .GetResult()
                .map_err(|err| format!("could not read the chosen folder: {err}"))?
        };
        let raw_path = unsafe {
            item.GetDisplayName(SIGDN_FILESYSPATH)
                .map_err(|err| format!("could not read the chosen folder path: {err}"))?
        };
        let _free_guard = CoTaskMemGuard(raw_path.0 as *const c_void);
        let path = unsafe { raw_path.to_string() }
            .map_err(|_| "the chosen folder path is not valid UTF-16".to_string())?;
        Ok(normalize_windows_picked_path(&path))
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod platform {
    use std::collections::HashMap;
    use std::io::ErrorKind;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

    use super::{
        PICKER_PROMPT, has_graphical_display_env, is_linux_cli_cancel, normalize_unix_picked_path,
        parse_portal_folder_response, portal_request_object_path,
    };

    const PORTAL_BUS_NAME: &str = "org.freedesktop.portal.Desktop";
    const PORTAL_OBJECT_PATH: &str = "/org/freedesktop/portal/desktop";
    const PORTAL_FILE_CHOOSER_IFACE: &str = "org.freedesktop.portal.FileChooser";
    const PORTAL_REQUEST_IFACE: &str = "org.freedesktop.portal.Request";

    static PORTAL_TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

    enum PortalError {
        Unavailable,
        Failed(String),
    }

    pub(super) fn pick_folder() -> Result<Option<String>, String> {
        let display = std::env::var("DISPLAY").ok();
        let wayland = std::env::var("WAYLAND_DISPLAY").ok();
        if !has_graphical_display_env(display.as_deref(), wayland.as_deref()) {
            return Err(
                "no graphical display is available to open a folder picker".to_string(),
            );
        }

        match pick_folder_via_portal() {
            Ok(picked) => return Ok(picked),
            Err(PortalError::Failed(message)) => return Err(message),
            Err(PortalError::Unavailable) => {}
        }

        pick_folder_via_cli()
    }

    fn pick_folder_via_portal() -> Result<Option<String>, PortalError> {
        let conn = Connection::session().map_err(|_| PortalError::Unavailable)?;
        let unique_name = conn
            .unique_name()
            .ok_or(PortalError::Unavailable)?
            .as_str()
            .to_string();

        let seq = PORTAL_TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
        let handle_token = format!("tinybots_pick_{}_{}", std::process::id(), seq);
        let expected_path =
            portal_request_object_path(&unique_name, &handle_token).ok_or(PortalError::Unavailable)?;

        // Subscribe to the predicted Request path before invoking OpenFile so
        // fast responses cannot race past signal registration.
        let request_proxy = Proxy::new(
            &conn,
            PORTAL_BUS_NAME,
            expected_path.as_str(),
            PORTAL_REQUEST_IFACE,
        )
        .map_err(|_| PortalError::Unavailable)?;
        let mut signals = request_proxy
            .receive_signal("Response")
            .map_err(|_| PortalError::Unavailable)?;

        let chooser = Proxy::new(
            &conn,
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_FILE_CHOOSER_IFACE,
        )
        .map_err(|_| PortalError::Unavailable)?;

        let mut options: HashMap<&str, Value<'_>> = HashMap::new();
        options.insert("handle_token", Value::from(handle_token.as_str()));
        options.insert("directory", Value::from(true));
        options.insert("modal", Value::from(true));

        let returned_path: OwnedObjectPath = chooser
            .call("OpenFile", &("", PICKER_PROMPT, options))
            .map_err(|_| PortalError::Unavailable)?;

        if returned_path.as_str() != expected_path {
            let returned_proxy = Proxy::new(
                &conn,
                PORTAL_BUS_NAME,
                returned_path.as_str(),
                PORTAL_REQUEST_IFACE,
            )
            .map_err(|_| PortalError::Unavailable)?;
            signals = returned_proxy
                .receive_signal("Response")
                .map_err(|_| PortalError::Unavailable)?;
        }

        let Some(message) = signals.next() else {
            return Err(PortalError::Unavailable);
        };
        let (response_code, results): (u32, HashMap<String, OwnedValue>) = message
            .body()
            .deserialize()
            .map_err(|err| PortalError::Failed(format!("invalid portal response: {err}")))?;

        let uris: Vec<String> = match results.get("uris").map(|value| &**value) {
            Some(Value::Array(array)) => array
                .inner()
                .iter()
                .filter_map(|item| match item {
                    Value::Str(s) => Some(s.to_string()),
                    _ => None,
                })
                .collect(),
            _ => Vec::new(),
        };

        parse_portal_folder_response(response_code, &uris).map_err(PortalError::Failed)
    }

    fn pick_folder_via_cli() -> Result<Option<String>, String> {
        let mut last_error = None;
        let zenity_title = format!("--title={PICKER_PROMPT}");
        for (program, args) in [
            (
                "zenity",
                vec!["--file-selection", "--directory", zenity_title.as_str()],
            ),
            (
                "kdialog",
                vec!["--getexistingdirectory", "--title", PICKER_PROMPT],
            ),
        ] {
            match Command::new(program).args(&args).output() {
                Ok(output) => {
                    if output.status.success() {
                        let raw = String::from_utf8_lossy(&output.stdout);
                        return Ok(normalize_unix_picked_path(&raw));
                    }
                    let err = String::from_utf8_lossy(&output.stderr).to_string();
                    if is_linux_cli_cancel(output.status.code(), &err) {
                        return Ok(None);
                    }
                    last_error = Some(format!("{program} failed: {}", err.trim()));
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    last_error = Some(format!("{program} not found"));
                }
                Err(err) => {
                    last_error = Some(format!("{program} failed: {err}"));
                }
            }
        }
        Err(last_error.unwrap_or_else(|| {
            "no system folder picker is available; install xdg-desktop-portal, zenity, or kdialog"
                .to_string()
        }))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", unix)))]
mod platform {
    pub(super) fn pick_folder() -> Result<Option<String>, String> {
        Err("a system folder picker is not available on this platform".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct FakePicker(Option<String>);

    impl FolderPicker for FakePicker {
        fn pick_folder(&self) -> Result<Option<String>, String> {
            Ok(self.0.clone())
        }
    }

    #[test]
    fn fake_picker_returns_or_cancels() {
        assert_eq!(
            FakePicker(Some("/tmp/project".to_string()))
                .pick_folder()
                .expect("picked"),
            Some("/tmp/project".to_string())
        );
        assert_eq!(FakePicker(None).pick_folder().expect("cancelled"), None);
    }

    #[test]
    fn unix_path_normalization_handles_root_trailing_slashes_and_blank() {
        assert_eq!(normalize_unix_picked_path(""), None);
        assert_eq!(normalize_unix_picked_path("   \n"), None);
        assert_eq!(normalize_unix_picked_path("/"), Some("/".to_string()));
        assert_eq!(normalize_unix_picked_path("///"), Some("/".to_string()));
        assert_eq!(
            normalize_unix_picked_path("/Users/alice/Projects/\n"),
            Some("/Users/alice/Projects".to_string())
        );
    }

    #[test]
    fn windows_path_normalization_preserves_drive_roots_and_trims_subfolders() {
        assert_eq!(normalize_windows_picked_path(""), None);
        assert_eq!(normalize_windows_picked_path("   "), None);
        assert_eq!(
            normalize_windows_picked_path("C:\\"),
            Some("C:\\".to_string())
        );
        assert_eq!(
            normalize_windows_picked_path("D:/"),
            Some("D:\\".to_string())
        );
        assert_eq!(
            normalize_windows_picked_path("C:\\Users\\alice\\Work\\"),
            Some("C:\\Users\\alice\\Work".to_string())
        );
        assert_eq!(
            normalize_windows_picked_path("\\\\server\\share\\docs\\"),
            Some("\\\\server\\share\\docs".to_string())
        );
    }

    #[test]
    fn headless_display_detection_rejects_missing_or_blank_env() {
        assert!(!has_graphical_display_env(None, None));
        assert!(!has_graphical_display_env(Some(""), Some("   ")));
        assert!(has_graphical_display_env(Some(":0"), None));
        assert!(has_graphical_display_env(None, Some("wayland-0")));
        assert!(has_graphical_display_env(Some(":1"), Some("wayland-0")));
    }

    #[test]
    fn portal_request_object_path_sanitizes_bus_unique_name() {
        assert_eq!(
            portal_request_object_path(":1.42", "tinybots_pick_100_1"),
            Some("/org/freedesktop/portal/desktop/request/1_42/tinybots_pick_100_1".to_string())
        );
        assert_eq!(portal_request_object_path("", "tok"), None);
        assert_eq!(portal_request_object_path(":1.42", "   "), None);
    }

    #[test]
    fn portal_folder_response_decodes_paths_handles_cancel_and_rejects_bad_uris() {
        assert_eq!(
            parse_portal_folder_response(
                0,
                &["file:///home/alice/My%20Projects/".to_string()]
            )
            .expect("valid uri"),
            Some("/home/alice/My Projects".to_string())
        );
        assert_eq!(
            parse_portal_folder_response(0, &["file://localhost/tmp/work".to_string()])
                .expect("localhost uri"),
            Some("/tmp/work".to_string())
        );
        assert_eq!(
            parse_portal_folder_response(0, &[]).expect("empty selection"),
            None
        );
        assert_eq!(
            parse_portal_folder_response(1, &[]).expect("user cancel"),
            None
        );
        assert_eq!(
            parse_portal_folder_response(2, &[]).expect("closed dialog"),
            None
        );
        assert!(parse_portal_folder_response(99, &[]).is_err());
        assert!(
            parse_portal_folder_response(0, &["https://example.com/folder".to_string()]).is_err()
        );
        assert!(
            parse_portal_folder_response(0, &["file://remote-host/share".to_string()]).is_err()
        );
    }

    #[test]
    fn cancel_detectors_distinguish_cancel_from_failure() {
        assert!(is_macos_cancel_stderr("execution error: User canceled. (-128)"));
        assert!(!is_macos_cancel_stderr("osascript: permission denied"));
        assert!(is_linux_cli_cancel(Some(1), ""));
        assert!(is_linux_cli_cancel(Some(2), "User cancelled"));
        assert!(!is_linux_cli_cancel(Some(127), "command failed"));
    }
}

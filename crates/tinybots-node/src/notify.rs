//! "A bot is using this computer" system notices (design v7 §5.1).
//!
//! The node tells the person at this computer when a bot starts working after a
//! long quiet period: one notice per idle period, the first accepted action
//! after launch counts, and refused or paused calls never raise one. The notice
//! carries the bot's display name only — never arguments, paths, file contents
//! or commands.
//!
//! The decision is pure and driven by the injected [`Clock`], so tests use a
//! manual clock and a fake [`Notifier`]. Showing a notice is best effort: a
//! missing or denied notification permission, or a notifier that fails, must
//! never block or delay the call that triggered it.

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock, mpsc};

use crate::clock::Clock;

/// A bot action after at least this much quiet time starts a new idle period
/// and is worth one notification.
pub const IDLE_NOTICE_WINDOW_MS: u64 = 10 * 60 * 1000;

/// Title of every bot-activity notice.
pub const ACTIVITY_NOTICE_TITLE: &str = "tinybots";

/// Application identifier used on Windows (`AppUserModelID`) and matching
/// `tauri.conf.json`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const APP_IDENTIFIER: &str = "ai.letsopen.tinybots";

/// Desktop entry / icon name installed on Linux.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
const LINUX_DESKTOP_APP_NAME: &str = "tinybots";

/// Bounded queue depth for non-blocking background notification delivery.
const DISPATCH_QUEUE_CAPACITY: usize = 8;

/// One system notification. `body` is `<bot name> is using this computer`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityNotice {
    pub title: String,
    pub body: String,
}

impl ActivityNotice {
    /// Build the notice for one bot. Only the already-sanitised display name is
    /// used, so no argument, path, file content or command can leak into it.
    pub fn for_bot(bot_name: &str) -> Self {
        let name = bot_name.trim();
        let name = if name.is_empty() { "A bot" } else { name };
        Self {
            title: ACTIVITY_NOTICE_TITLE.to_string(),
            body: format!("{name} is using this computer"),
        }
    }
}

/// Shows one system notification. Implementations must return promptly and
/// must never require permission: a missing or denied permission simply drops
/// the notice. They must not block or raise on the calling thread.
pub trait Notifier: Send + Sync {
    fn notify(&self, notice: &ActivityNotice);
}

/// The notifier used when nothing can be shown (tests, headless runs and
/// platforms without an implementation yet).
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopNotifier;

impl Notifier for NoopNotifier {
    fn notify(&self, _notice: &ActivityNotice) {}
}

/// Non-blocking single-worker dispatcher so platform IPC (D-Bus on Linux,
/// WinRT toast delivery on Windows) never blocks or panics on the calling
/// thread. The worker thread starts lazily on the first notice, and notices
/// are dropped cleanly if the bounded queue is full.
#[cfg_attr(target_os = "macos", allow(dead_code))]
struct BackgroundNotifier {
    thread_name: &'static str,
    deliver: Arc<dyn Fn(&ActivityNotice) + Send + Sync>,
    sender: OnceLock<Option<mpsc::SyncSender<ActivityNotice>>>,
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
impl BackgroundNotifier {
    fn new(
        thread_name: &'static str,
        deliver: impl Fn(&ActivityNotice) + Send + Sync + 'static,
    ) -> Self {
        Self {
            thread_name,
            deliver: Arc::new(deliver),
            sender: OnceLock::new(),
        }
    }

    fn sender(&self) -> Option<&mpsc::SyncSender<ActivityNotice>> {
        self.sender
            .get_or_init(|| {
                let (tx, rx) = mpsc::sync_channel::<ActivityNotice>(DISPATCH_QUEUE_CAPACITY);
                let deliver = Arc::clone(&self.deliver);
                match std::thread::Builder::new()
                    .name(self.thread_name.to_string())
                    .spawn(move || {
                        while let Ok(notice) = rx.recv() {
                            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                deliver(&notice);
                            }));
                        }
                    }) {
                    Ok(_) => Some(tx),
                    Err(err) => {
                        eprintln!("tinybots: could not start notification worker: {err}");
                        None
                    }
                }
            })
            .as_ref()
    }
}

impl Notifier for BackgroundNotifier {
    fn notify(&self, notice: &ActivityNotice) {
        if let Some(tx) = self.sender() {
            let _ = tx.try_send(notice.clone());
        }
    }
}

/// Escapes text for XML element bodies and strips XML 1.0 illegal control
/// characters so arbitrary display names can never break Windows toast XML.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' | '\r' => out.push(ch),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out
}

/// Builds the WinRT `ToastGeneric` XML payload for a single notice.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn build_windows_toast_xml(notice: &ActivityNotice) -> String {
    let title = escape_xml_text(&notice.title);
    let body = escape_xml_text(&notice.body);
    format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{title}</text><text>{body}</text></binding></visual></toast>"
    )
}

/// Returns true when a Linux D-Bus session bus appears reachable from the
/// current environment (`DBUS_SESSION_BUS_ADDRESS` or `$XDG_RUNTIME_DIR/bus`),
/// allowing headless servers and containers to skip D-Bus cleanly.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn has_linux_session_bus(dbus_addr: Option<&str>, xdg_runtime_dir: Option<&str>) -> bool {
    if dbus_addr.is_some_and(|value| !value.trim().is_empty()) {
        return true;
    }
    xdg_runtime_dir
        .map(str::trim)
        .filter(|dir| !dir.is_empty())
        .is_some_and(|dir| Path::new(dir).join("bus").exists())
}

#[cfg(all(unix, not(target_os = "macos")))]
mod linux {
    use std::collections::HashMap;
    use std::sync::Once;

    use zbus::blocking::{Connection, Proxy};
    use zbus::zvariant::Value;

    use super::{
        ActivityNotice, BackgroundNotifier, LINUX_DESKTOP_APP_NAME, has_linux_session_bus,
    };

    const NOTIFY_BUS_NAME: &str = "org.freedesktop.Notifications";
    const NOTIFY_OBJECT_PATH: &str = "/org/freedesktop/Notifications";
    const NOTIFY_INTERFACE: &str = "org.freedesktop.Notifications";

    static LOGGED_UNAVAILABLE: Once = Once::new();

    pub(super) fn notifier() -> BackgroundNotifier {
        BackgroundNotifier::new("tinybots-notify-linux", deliver_notice)
    }

    fn log_unavailable_once(reason: impl std::fmt::Display) {
        LOGGED_UNAVAILABLE.call_once(|| {
            eprintln!("tinybots: desktop notifications unavailable: {reason}");
        });
    }

    fn deliver_notice(notice: &ActivityNotice) {
        let dbus_addr = std::env::var("DBUS_SESSION_BUS_ADDRESS").ok();
        let xdg_runtime = std::env::var("XDG_RUNTIME_DIR").ok();
        if !has_linux_session_bus(dbus_addr.as_deref(), xdg_runtime.as_deref()) {
            log_unavailable_once("no D-Bus session bus in environment");
            return;
        }
        if let Err(err) = send_freedesktop_notification(notice) {
            log_unavailable_once(err);
        }
    }

    fn send_freedesktop_notification(notice: &ActivityNotice) -> Result<(), zbus::Error> {
        let conn = Connection::session()?;
        let proxy = Proxy::new(&conn, NOTIFY_BUS_NAME, NOTIFY_OBJECT_PATH, NOTIFY_INTERFACE)?;
        let actions: &[&str] = &[];
        let mut hints: HashMap<&str, Value<'_>> = HashMap::new();
        hints.insert("desktop-entry", Value::from(LINUX_DESKTOP_APP_NAME));
        let _notification_id: u32 = proxy.call(
            "Notify",
            &(
                LINUX_DESKTOP_APP_NAME,
                0u32,
                LINUX_DESKTOP_APP_NAME,
                notice.title.as_str(),
                notice.body.as_str(),
                actions,
                hints,
                -1i32,
            ),
        )?;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
mod windows_platform {
    use std::sync::Once;

    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    use windows::Win32::Foundation::{ERROR_SUCCESS, S_FALSE, S_OK};
    use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
    use windows::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
        RegCreateKeyExW, RegSetValueExW,
    };
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
    use windows::core::{HSTRING, PCWSTR, w};

    use super::{
        ACTIVITY_NOTICE_TITLE, APP_IDENTIFIER, ActivityNotice, BackgroundNotifier,
        build_windows_toast_xml,
    };

    static AUMID_REGISTERED: Once = Once::new();
    static LOGGED_UNAVAILABLE: Once = Once::new();

    struct ComGuard;

    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }

    pub(super) fn notifier() -> BackgroundNotifier {
        BackgroundNotifier::new("tinybots-notify-windows", deliver_notice)
    }

    fn log_unavailable_once(reason: impl std::fmt::Display) {
        LOGGED_UNAVAILABLE.call_once(|| {
            eprintln!("tinybots: desktop notifications unavailable: {reason}");
        });
    }

    /// Registers a per-user AppUserModelID (`HKCU\Software\Classes\AppUserModelId\...`)
    /// so Windows 10/11 displays "tinybots" on toasts for unpackaged NSIS installs
    /// without requiring administrator rights.
    pub(super) fn ensure_aumid_registered() {
        AUMID_REGISTERED.call_once(|| {
            let app_id = HSTRING::from(APP_IDENTIFIER);
            let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(&app_id) };
            register_hkcu_aumid();
        });
    }

    fn register_hkcu_aumid() {
        let subkey = w!("Software\\Classes\\AppUserModelId\\ai.letsopen.tinybots");
        let mut key = HKEY::default();
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey,
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut key,
                None,
            )
        };
        if status != ERROR_SUCCESS {
            return;
        }
        let display_name: Vec<u16> = format!("{ACTIVITY_NOTICE_TITLE}\0").encode_utf16().collect();
        let bytes = unsafe {
            std::slice::from_raw_parts(
                display_name.as_ptr() as *const u8,
                display_name.len() * std::mem::size_of::<u16>(),
            )
        };
        unsafe {
            let _ = RegSetValueExW(key, w!("DisplayName"), None, REG_SZ, Some(bytes));
            let _ = RegCloseKey(key);
        }
    }

    fn deliver_notice(notice: &ActivityNotice) {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let _com_guard = if hr == S_OK || hr == S_FALSE {
            Some(ComGuard)
        } else {
            None
        };
        ensure_aumid_registered();
        if let Err(err) = show_toast(notice) {
            log_unavailable_once(err);
        }
    }

    fn show_toast(notice: &ActivityNotice) -> windows::core::Result<()> {
        let xml = build_windows_toast_xml(notice);
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        let notifier =
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_IDENTIFIER))?;
        notifier.Show(&toast)
    }
}

/// The notifier for this platform. A notice is dropped when no implementation
/// exists or when the OS notification service is unavailable; nothing else
/// changes.
pub fn system_notifier() -> Arc<dyn Notifier> {
    #[cfg(target_os = "macos")]
    {
        Arc::new(crate::notify_macos::MacosNotifier)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Arc::new(linux::notifier())
    }
    #[cfg(target_os = "windows")]
    {
        Arc::new(windows_platform::notifier())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", unix)))]
    {
        Arc::new(NoopNotifier)
    }
}

/// Asks for notification permission once, in the background. On macOS this is
/// the one system prompt; on Windows it registers the per-user AppUserModelID;
/// on Linux no upfront permission prompt is needed. It never blocks a call.
pub fn request_permission_once() {
    #[cfg(target_os = "macos")]
    {
        crate::notify_macos::request_permission_once();
    }
    #[cfg(target_os = "windows")]
    {
        windows_platform::ensure_aumid_registered();
    }
}

/// Remembers the last accepted bot action on this computer and decides when the
/// first action of a new idle period earns a notification.
pub struct ActivityNotifier {
    clock: Arc<dyn Clock>,
    notifier: Arc<dyn Notifier>,
    window_ms: u64,
    last_action_ms: Mutex<Option<u64>>,
}

impl ActivityNotifier {
    pub fn new(clock: Arc<dyn Clock>, notifier: Arc<dyn Notifier>) -> Self {
        Self::with_window(clock, notifier, IDLE_NOTICE_WINDOW_MS)
    }

    /// Notifier with an overridden idle window, for tests.
    pub fn with_window(clock: Arc<dyn Clock>, notifier: Arc<dyn Notifier>, window_ms: u64) -> Self {
        Self {
            clock,
            notifier,
            window_ms,
            last_action_ms: Mutex::new(None),
        }
    }

    /// Records one accepted action and raises at most one notice per idle
    /// period. Returns the notice that was shown, if any.
    ///
    /// Concurrent first calls are serialised on the state lock, so exactly one
    /// of them notifies. Recording the action before notifying means a slow or
    /// failing notifier cannot cause a second notice for the same period.
    pub fn record_action(&self, bot_name: &str) -> Option<ActivityNotice> {
        let now = self.clock.now_ms();
        let due = {
            let mut last = self
                .last_action_ms
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let due = match *last {
                None => true,
                Some(previous) => now.saturating_sub(previous) >= self.window_ms,
            };
            *last = Some(now);
            due
        };
        if !due {
            return None;
        }
        let notice = ActivityNotice::for_bot(bot_name);
        let notifier = Arc::clone(&self.notifier);
        let shown = notice.clone();
        // A notifier that panics still leaves the call untouched.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            notifier.notify(&shown);
        }));
        Some(notice)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::ManualClock;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[derive(Default)]
    struct FakeNotifier {
        notices: Mutex<Vec<ActivityNotice>>,
        calls: AtomicUsize,
    }

    impl FakeNotifier {
        fn notices(&self) -> Vec<ActivityNotice> {
            self.notices.lock().expect("notices").clone()
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl Notifier for FakeNotifier {
        fn notify(&self, notice: &ActivityNotice) {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.notices.lock().expect("notices").push(notice.clone());
        }
    }

    struct PanickingNotifier;

    impl Notifier for PanickingNotifier {
        fn notify(&self, _notice: &ActivityNotice) {
            panic!("the notification could not be shown");
        }
    }

    fn setup(now_ms: u64) -> (Arc<ManualClock>, Arc<FakeNotifier>, ActivityNotifier) {
        let clock = Arc::new(ManualClock::new(now_ms));
        let notifier = Arc::new(FakeNotifier::default());
        let activity = ActivityNotifier::new(
            Arc::clone(&clock) as Arc<dyn Clock>,
            Arc::clone(&notifier) as Arc<dyn Notifier>,
        );
        (clock, notifier, activity)
    }

    #[test]
    fn first_action_after_launch_raises_one_notice_with_the_bot_name_only() {
        let (_clock, notifier, activity) = setup(1_800_000_000_000);
        let notice = activity.record_action("pip").expect("first notice");
        assert_eq!(notice.title, "tinybots");
        assert_eq!(notice.body, "pip is using this computer");
        assert_eq!(notifier.notices(), vec![notice]);
        assert_eq!(notifier.calls(), 1);
    }

    #[test]
    fn actions_inside_the_idle_window_stay_quiet() {
        let (clock, notifier, activity) = setup(1_000_000);
        assert!(activity.record_action("pip").is_some());
        clock.advance_ms(IDLE_NOTICE_WINDOW_MS - 1);
        assert!(activity.record_action("pip").is_none());
        assert_eq!(notifier.calls(), 1);
    }

    #[test]
    fn exactly_one_notice_per_idle_period() {
        let (clock, notifier, activity) = setup(1_000_000);
        assert!(activity.record_action("pip").is_some());
        for _ in 0..5 {
            clock.advance_ms(60_000);
            assert!(activity.record_action("pip").is_none());
        }
        // Ten quiet minutes after the last action start a new period.
        clock.advance_ms(IDLE_NOTICE_WINDOW_MS);
        let notice = activity.record_action("sunny").expect("new period");
        assert_eq!(notice.body, "sunny is using this computer");
        assert_eq!(notifier.calls(), 2);
    }

    #[test]
    fn the_window_is_measured_from_the_last_action_not_the_last_notice() {
        let (clock, notifier, activity) = setup(0);
        assert!(activity.record_action("pip").is_some());
        clock.advance_ms(IDLE_NOTICE_WINDOW_MS - 1);
        assert!(activity.record_action("pip").is_none());
        clock.advance_ms(IDLE_NOTICE_WINDOW_MS);
        assert!(activity.record_action("pip").is_some());
        assert_eq!(notifier.calls(), 2);
    }

    #[test]
    fn concurrent_first_calls_from_two_bots_raise_one_notice() {
        let (clock, notifier, activity) = setup(1_000_000);
        let activity = Arc::new(activity);
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for bot in ["pip", "sunny"] {
            let activity = Arc::clone(&activity);
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                activity.record_action(bot)
            }));
        }
        let raised: Vec<ActivityNotice> = handles
            .into_iter()
            .filter_map(|handle| handle.join().expect("thread"))
            .collect();
        assert_eq!(raised.len(), 1, "one notice per idle period");
        assert_eq!(notifier.calls(), 1);
        clock.advance_ms(1);
        assert!(activity.record_action("pip").is_none());
    }

    #[test]
    fn a_failing_notifier_never_escapes_or_retries_inside_the_window() {
        let clock = Arc::new(ManualClock::new(5_000));
        let activity = ActivityNotifier::new(
            Arc::clone(&clock) as Arc<dyn Clock>,
            Arc::new(PanickingNotifier),
        );
        let notice = activity.record_action("pip").expect("notice is due");
        assert_eq!(notice.body, "pip is using this computer");
        // The action was recorded before the failure, so the window is not reset.
        clock.advance_ms(1_000);
        assert!(activity.record_action("pip").is_none());
    }

    #[test]
    fn blank_bot_names_fall_back_to_a_plain_subject() {
        assert_eq!(
            ActivityNotice::for_bot("   ").body,
            "A bot is using this computer"
        );
    }

    #[test]
    fn windows_toast_xml_escapes_markup_and_strips_control_chars() {
        let notice = ActivityNotice {
            title: "tinybots".to_string(),
            body: "<pip> & \"sunny\" 'ok'\u{0000}\u{0007} is using this computer".to_string(),
        };
        let xml = build_windows_toast_xml(&notice);
        assert_eq!(
            xml,
            "<toast><visual><binding template=\"ToastGeneric\">\
             <text>tinybots</text>\
             <text>&lt;pip&gt; &amp; &quot;sunny&quot; &apos;ok&apos; is using this computer</text>\
             </binding></visual></toast>"
        );
    }

    #[test]
    fn linux_session_bus_detection_handles_env_and_runtime_socket() {
        assert!(!has_linux_session_bus(None, None));
        assert!(!has_linux_session_bus(Some("   "), Some("")));
        assert!(has_linux_session_bus(
            Some("unix:path=/run/user/1000/bus"),
            None
        ));

        let temp = tempfile::tempdir().expect("tempdir");
        let dir = temp.path().to_str().expect("utf8 path");
        assert!(!has_linux_session_bus(None, Some(dir)));

        std::fs::write(temp.path().join("bus"), b"").expect("bus marker");
        assert!(has_linux_session_bus(None, Some(dir)));
    }

    #[test]
    fn background_notifier_delivers_off_thread_and_survives_panics() {
        let (done_tx, done_rx) = mpsc::channel();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_for_worker = Arc::clone(&calls);
        let notifier = BackgroundNotifier::new("tinybots-notify-test", move |notice| {
            let n = calls_for_worker.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                panic!("simulated notification daemon failure");
            }
            let _ = done_tx.send(notice.clone());
        });

        notifier.notify(&ActivityNotice::for_bot("first"));
        notifier.notify(&ActivityNotice::for_bot("second"));

        let delivered = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("second notice delivered after first panicked");
        assert_eq!(delivered.body, "second is using this computer");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn background_notifier_never_blocks_when_queue_is_full() {
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Mutex::new(release_rx);
        let notifier = BackgroundNotifier::new("tinybots-notify-full-test", move |_| {
            let _ = release_rx
                .lock()
                .expect("lock")
                .recv_timeout(Duration::from_secs(2));
        });

        // Push well beyond DISPATCH_QUEUE_CAPACITY while the worker is blocked.
        for i in 0..(DISPATCH_QUEUE_CAPACITY * 4) {
            notifier.notify(&ActivityNotice::for_bot(&format!("bot-{i}")));
        }
        let _ = release_tx.send(());
    }
}

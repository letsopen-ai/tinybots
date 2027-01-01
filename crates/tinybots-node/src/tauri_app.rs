//! Thin Tauri v2 shell: commands forward to `DesktopApp`, tray menu refreshes
//! from the pure tray model, and window/quit events keep one process alive.

use std::ffi::OsString;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
use objc2_app_kit::NSAppearanceCustomization;
#[cfg(target_os = "macos")]
use tauri::Theme;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WindowEvent};
// The functions below stay intentionally tiny: each one reads arguments, calls
// `DesktopApp`, and returns a fresh snapshot for the settings window.
use crate::autostart::HIDDEN_FLAG;
use crate::client::BotPresence;
use crate::desktop::{AboutInfo, ActivityItem, AppPaths, AppSnapshot, DesktopApp};
use crate::permissions::settings::Settings;
use crate::remote_update::{Capability, InstallFailure, Outcome, Timing, run_update};
use crate::single_instance::SingleInstance;
use crate::tray::{TrayAppearance, TrayModel, TrayState, tray_icon_frame};
use crate::update::{
    AfterInstall, InstallOutcome, OnBeforeExit, RemoteBackend, UpdateController, UpdateView,
};

pub struct AppState {
    pub core: Arc<DesktopApp>,
    pub runtime: tokio::runtime::Handle,
    pub quitting: Arc<AtomicBool>,
    pub pending_notice: Arc<StdMutex<Option<String>>>,
    pub instance: Arc<StdMutex<Option<SingleInstance>>>,
    pub window_check: Option<Arc<WindowCheck>>,
    pub updates: Arc<UpdateController>,
}

/// Optional `--window-check-out` mode for CI. The page calls `page_ready` after
/// it has loaded; tinybots then writes one marker file and, when asked, exits
/// cleanly after a few seconds. It never pairs and changes nothing in a normal
/// launch.
#[derive(Debug)]
pub struct WindowCheck {
    out: PathBuf,
    quit_after: Option<Duration>,
    reported: AtomicBool,
}

#[derive(Debug, PartialEq, Eq)]
struct WindowCheckArgs {
    out: PathBuf,
    quit_after: Option<Duration>,
}

fn parse_window_check_args(args: &[String]) -> Result<Option<WindowCheckArgs>, String> {
    let mut out = None;
    let mut quit_after = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--window-check-out" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--window-check-out needs a file path".to_string())?;
                out = Some(PathBuf::from(value));
            }
            "--window-check-quit-after" => {
                let value = iter
                    .next()
                    .ok_or_else(|| "--window-check-quit-after needs seconds".to_string())?;
                quit_after = Some(parse_quit_after(value)?);
            }
            _ => {
                if let Some(value) = arg.strip_prefix("--window-check-out=") {
                    out = Some(PathBuf::from(value));
                } else if let Some(value) = arg.strip_prefix("--window-check-quit-after=") {
                    quit_after = Some(parse_quit_after(value)?);
                }
            }
        }
    }
    Ok(out.map(|out| WindowCheckArgs { out, quit_after }))
}

fn parse_quit_after(value: &str) -> Result<Duration, String> {
    let seconds: u64 = value.parse().map_err(|_| {
        format!("--window-check-quit-after needs a whole number of seconds, not {value:?}")
    })?;
    if seconds == 0 {
        return Err("--window-check-quit-after needs at least one second".to_string());
    }
    Ok(Duration::from_secs(seconds))
}

#[tauri::command]
fn page_ready(app: AppHandle, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let Some(check) = state.window_check.clone() else {
        return Ok(());
    };
    if check.reported.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    if let Some(parent) = check.out.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)
            .map_err(|err| format!("could not prepare the window check file: {err}"))?;
    }
    fs::write(&check.out, "{\"window_loaded\":true}\n")
        .map_err(|err| format!("could not write the window check file: {err}"))?;
    if let Some(after) = check.quit_after {
        let app_handle = app.clone();
        std::thread::Builder::new()
            .name("tinybots-window-check-quit".to_string())
            .spawn(move || {
                std::thread::sleep(after);
                let handle = app_handle.clone();
                let _ = app_handle.run_on_main_thread(move || handle.exit(0));
            })
            .map_err(|err| format!("could not schedule the clean window-check quit: {err}"))?;
    }
    Ok(())
}

fn take_pending_notice(pending_notice: &Arc<StdMutex<Option<String>>>) -> Option<String> {
    pending_notice
        .lock()
        .ok()
        .and_then(|mut guard| guard.take())
}

fn attach_pending_notice(
    pending_notice: &Arc<StdMutex<Option<String>>>,
    snapshot: &mut AppSnapshot,
) {
    if let Some(message) = take_pending_notice(pending_notice) {
        snapshot.notice = Some(message);
    }
}

#[tauri::command]
async fn get_state(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    let pending_notice = state.pending_notice.clone();
    let mut snapshot = core.snapshot().await;
    attach_pending_notice(&pending_notice, &mut snapshot);
    Ok(snapshot)
}

#[tauri::command]
async fn pair(
    state: tauri::State<'_, AppState>,
    hub_address: String,
    code: String,
) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.pair(&hub_address, &code).await?;
    // A computer that starts unpaired is never asked at launch; once pairing
    // succeeds, the one system prompt can appear without touching any guide.
    request_notification_permission_in_background();
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn unpair(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.unpair().await?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn retry_key(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    let runtime = state.runtime.clone();
    let generation = core.request_key_retry();
    let background = core.clone();
    runtime.spawn(async move {
        let _ = background.finish_key_attempt(generation).await;
    });
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn stop(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.stop().await?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn resume(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.resume().await?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn save_settings(
    state: tauri::State<'_, AppState>,
    settings: Settings,
    overwrite_broken: bool,
) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.save_settings(&settings, overwrite_broken)?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn reload_settings(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.reload_settings();
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn refresh_permissions(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    let pending_notice = state.pending_notice.clone();
    let _ = core.refresh_permissions();
    let mut snapshot = core.snapshot().await;
    attach_pending_notice(&pending_notice, &mut snapshot);
    Ok(snapshot)
}

#[tauri::command]
async fn request_accessibility(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.request_accessibility()?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn request_screen_recording(
    state: tauri::State<'_, AppState>,
) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.request_screen_recording()?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn open_full_disk_access(state: tauri::State<'_, AppState>) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.open_full_disk_access_settings()?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn dismiss_full_disk_access_step(
    state: tauri::State<'_, AppState>,
) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.dismiss_full_disk_access_step();
    Ok(core.snapshot().await)
}

fn update_before_exit_hook(
    app: &AppHandle,
    core: &Arc<DesktopApp>,
    runtime: &tokio::runtime::Handle,
    quitting: &Arc<AtomicBool>,
    instance: &Arc<StdMutex<Option<SingleInstance>>>,
) -> OnBeforeExit {
    let app = app.clone();
    let core = Arc::clone(core);
    let runtime = runtime.clone();
    let quitting = Arc::clone(quitting);
    let instance = Arc::clone(instance);
    Arc::new(move || {
        let core_thread = Arc::clone(&core);
        let runtime_thread = runtime.clone();
        let _ = std::thread::Builder::new()
            .name("tinybots-update-shutdown".to_string())
            .spawn(move || {
                runtime_thread.block_on(core_thread.shutdown());
            })
            .map(|handle| {
                let _ = handle.join();
            });
        if let Ok(mut guard) = instance.lock()
            && let Some(mut current) = guard.take()
        {
            current.release();
        }
        quitting.store(true, Ordering::SeqCst);
        app.cleanup_before_exit();
    })
}

async fn prepare_for_update_restart(
    core: &DesktopApp,
    quitting: &AtomicBool,
    instance: &StdMutex<Option<SingleInstance>>,
) {
    quitting.store(true, Ordering::SeqCst);
    core.shutdown().await;
    if let Ok(mut guard) = instance.lock()
        && let Some(mut current) = guard.take()
    {
        current.release();
    }
}

#[tauri::command]
fn get_update_state(state: tauri::State<'_, AppState>) -> Result<UpdateView, String> {
    Ok(state.updates.view())
}

#[tauri::command]
async fn check_for_updates(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    manual: Option<bool>,
) -> Result<UpdateView, String> {
    let manual = manual.unwrap_or(true);
    let updates = Arc::clone(&state.updates);
    let hook = update_before_exit_hook(
        &app,
        &state.core,
        &state.runtime,
        &state.quitting,
        &state.instance,
    );
    Ok(updates.check(&app, manual, Some(hook)).await)
}

#[tauri::command]
fn dismiss_update(state: tauri::State<'_, AppState>) -> Result<UpdateView, String> {
    Ok(state.updates.dismiss())
}

#[tauri::command]
async fn install_update(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<UpdateView, String> {
    let updates = Arc::clone(&state.updates);
    let InstallOutcome { view, next } = updates.install().await?;
    match next {
        AfterInstall::Stay => return Ok(view),
        AfterInstall::Restart => {}
        AfterInstall::Relaunch(failure) => failure.save(&state.core.update_failure_path()),
    }
    let core = Arc::clone(&state.core);
    let quitting = Arc::clone(&state.quitting);
    let instance = Arc::clone(&state.instance);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        prepare_for_update_restart(&core, &quitting, &instance).await;
        app.restart();
    });
    Ok(view)
}

fn spawn_quit_listener(
    app: &AppHandle,
    quit_rx: std::sync::mpsc::Receiver<()>,
) -> std::io::Result<()> {
    let app_handle = app.clone();
    std::thread::Builder::new()
        .name("tinybots-quit-request".to_string())
        .spawn(move || {
            if quit_rx.recv().is_ok() {
                let handle = app_handle.clone();
                let main_handle = handle.clone();
                let _ = handle.run_on_main_thread(move || main_handle.exit(0));
            }
        })
        .map(|_| ())
}

fn spawn_show_listener(
    app: &AppHandle,
    show_rx: std::sync::mpsc::Receiver<()>,
) -> std::io::Result<()> {
    let app_handle = app.clone();
    std::thread::Builder::new()
        .name("tinybots-show-window".to_string())
        .spawn(move || {
            while show_rx.recv().is_ok() {
                let handle = app_handle.clone();
                let main_handle = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    show_settings_window(&main_handle);
                });
            }
        })
        .map(|_| ())
}

#[tauri::command]
async fn reopen_app(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let core = state.core.clone();
    let instance = state.instance.clone();
    core.shutdown().await;
    {
        let mut guard = instance.lock().map_err(|_| {
            "Could not reopen tinybots. Quit tinybots and open it again.".to_string()
        })?;
        if let Some(mut current) = guard.take() {
            current.release();
        }
    }
    match core.restart_app() {
        Ok(()) => Ok(()),
        Err(err) => {
            let (show_receiver, quit_receiver) = match instance.lock() {
                Ok(mut guard) => match SingleInstance::acquire(default_instance_path()) {
                    Ok(mut new_instance) if new_instance.is_primary() => {
                        let show = new_instance.take_show_receiver();
                        let quit = new_instance.take_quit_receiver();
                        *guard = Some(new_instance);
                        (show, quit)
                    }
                    _ => (None, None),
                },
                Err(_) => (None, None),
            };
            if let Some(show_rx) = show_receiver
                && let Err(spawn_err) = spawn_show_listener(&app, show_rx)
            {
                eprintln!("could not reconnect single-instance show listener: {spawn_err}");
            }
            if let Some(quit_rx) = quit_receiver
                && let Err(spawn_err) = spawn_quit_listener(&app, quit_rx)
            {
                eprintln!("could not reconnect single-instance quit listener: {spawn_err}");
            }
            match core.start().await {
                Ok(()) => Err(err),
                Err(start_err) => Err(format!(
                    "{err} Local work could not restart: {start_err}. Quit tinybots and open it again."
                )),
            }
        }
    }
}

#[tauri::command]
async fn set_autostart(
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<AppSnapshot, String> {
    let core = state.core.clone();
    core.set_autostart(enabled)?;
    Ok(core.snapshot().await)
}

#[tauri::command]
async fn pick_folder(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    let core = state.core.clone();
    core.pick_folder().await
}

#[tauri::command]
fn recent_activity(
    state: tauri::State<'_, AppState>,
    day_starts: Vec<u64>,
) -> Result<Vec<ActivityItem>, String> {
    state.core.recent_activity_with_day_starts(&day_starts)
}

#[tauri::command]
fn bot_presence(state: tauri::State<'_, AppState>) -> Vec<BotPresence> {
    state.core.bot_presence()
}

#[tauri::command]
fn get_version() -> String {
    crate::NODE_VERSION.to_string()
}

#[tauri::command]
fn get_about(state: tauri::State<'_, AppState>) -> Result<AboutInfo, String> {
    Ok(state.core.about())
}

fn menu_status_text(model: &TrayModel) -> String {
    let text = match &model.detail_text {
        Some(detail) => format!("{} — {}", model.status_text, detail),
        None => model.status_text.clone(),
    };
    if crate::IS_TEST_BUILD {
        format!("TEST COPY: {text}")
    } else {
        text
    }
}

#[cfg(target_os = "macos")]
fn status_item_is_dark<R: tauri::Runtime>(tray: &tauri::tray::TrayIcon<R>) -> Option<bool> {
    tray.with_inner_tray_icon(|inner| {
        let item = inner.ns_status_item()?;
        let mtm = objc2::MainThreadMarker::new()?;
        let button = item.button(mtm)?;
        let appearance = button.effectiveAppearance();
        // The status item lives in the menu bar itself, so its effective
        // appearance includes the wallpaper tint and works even when the
        // settings window has never been created (hidden autostart). Ask
        // AppKit to best-match the supported appearances so accessibility
        // variants such as high-contrast dark are classified correctly too.
        let candidates = objc2_foundation::NSArray::from_slice(&[
            unsafe { objc2_app_kit::NSAppearanceNameAqua },
            unsafe { objc2_app_kit::NSAppearanceNameDarkAqua },
        ]);
        let matched = appearance.bestMatchFromAppearancesWithNames(&candidates)?;
        Some(matched.isEqualToString(unsafe { objc2_app_kit::NSAppearanceNameDarkAqua }))
    })
    .ok()
    .flatten()
}

fn current_tray_appearance<R: tauri::Runtime>(
    app: &AppHandle<R>,
    tray: Option<&tauri::tray::TrayIcon<R>>,
) -> TrayAppearance {
    #[cfg(target_os = "macos")]
    {
        if let Some(dark) = tray.and_then(status_item_is_dark) {
            return TrayAppearance::from_dark(dark);
        }
        // Fallback only if the native status item is not available yet.
        let dark = app
            .get_webview_window("main")
            .and_then(|window| window.theme().ok())
            == Some(Theme::Dark);
        TrayAppearance::from_dark(dark)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, tray);
        TrayAppearance::Light
    }
}

fn tray_image_for(
    state: TrayState,
    appearance: TrayAppearance,
    working_dim: bool,
) -> Image<'static> {
    let (rgba, width, height) = tray_icon_frame(state, appearance, working_dim);
    Image::new_owned(rgba, width, height)
}

fn show_settings_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return;
    }
    let builder =
        tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
            .title(if crate::IS_TEST_BUILD {
                "tinybots (test copy)"
            } else {
                "tinybots"
            })
            .inner_size(820.0, 540.0)
            .min_inner_size(720.0, 500.0);
    // Let the state colour run under the real macOS traffic lights. Other
    // systems keep the normal decorated title bar.
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    if let Err(err) = builder.build() {
        eprintln!("could not create the tinybots settings window: {err}");
    }
}

fn shutdown_now(core: &DesktopApp, runtime: &tokio::runtime::Handle, quitting: &AtomicBool) {
    if !quitting.swap(true, Ordering::SeqCst) {
        runtime.block_on(core.shutdown());
    }
}

fn default_instance_path() -> std::path::PathBuf {
    AppPaths::system().instance_path()
}

pub fn should_show_window_on_start(args: &[String], paired: bool) -> bool {
    let hidden = args.iter().any(|arg| arg == HIDDEN_FLAG);
    !hidden || !paired
}

/// Whether closing the main window should hide it in the background instead of
/// quitting the app. macOS can always reopen from the Dock, and any platform
/// with a live tray icon can reopen or quit from the tray. On a non-macOS
/// desktop without a tray host, hiding would strand a background process with
/// no UI way to reopen or quit.
pub fn should_hide_on_close(is_macos: bool, has_tray: bool) -> bool {
    is_macos || has_tray
}

/// Returns `true` when the CLI arguments ask for the app version (`--version`
/// or `-V`), ignoring `argv[0]`.
pub fn is_version_flag(args: &[OsString]) -> bool {
    args.iter()
        .skip(1)
        .any(|arg| arg == "--version" || arg == "-V")
}

/// Returns `true` when either X11 (`DISPLAY`) or Wayland (`WAYLAND_DISPLAY`)
/// is set to a non-empty value.
pub fn has_linux_display(display: Option<&str>, wayland_display: Option<&str>) -> bool {
    let is_non_empty = |value: Option<&str>| value.is_some_and(|v| !v.trim().is_empty());
    is_non_empty(display) || is_non_empty(wayland_display)
}

/// Asks macOS for notification permission once, off the UI thread. This is one
/// system prompt when the answer is still open; it adds no settings row and no
/// step to the Full Disk Access guide, and no call ever waits for it.
fn request_notification_permission_in_background() {
    if let Err(err) = std::thread::Builder::new()
        .name("tinybots-notification-permission".to_string())
        .spawn(crate::notify::request_permission_once)
    {
        eprintln!("could not ask for notification permission: {err}");
    }
}

fn spawn_open_tinybots_action(
    core: Arc<DesktopApp>,
    runtime: tokio::runtime::Handle,
    pending_notice: Arc<StdMutex<Option<String>>>,
    app: AppHandle,
) {
    runtime.spawn(async move {
        if let Err(err) = core.open_hub_url() {
            if let Ok(mut guard) = pending_notice.lock() {
                *guard = Some(err);
            }
            let handle = app.clone();
            let main_handle = handle.clone();
            let _ = handle.run_on_main_thread(move || show_settings_window(&main_handle));
        }
    });
}

fn spawn_pause_action(
    core: Arc<DesktopApp>,
    runtime: tokio::runtime::Handle,
    pending_notice: Arc<StdMutex<Option<String>>>,
    app: AppHandle,
    resume: bool,
) {
    runtime.spawn(async move {
        let result = if resume {
            core.resume().await
        } else {
            core.stop().await
        };
        if let Err(err) = result {
            if let Ok(mut guard) = pending_notice.lock() {
                *guard = Some(err);
            }
            let handle = app.clone();
            let main_handle = handle.clone();
            let _ = handle.run_on_main_thread(move || show_settings_window(&main_handle));
        }
    });
}

pub fn run() {
    #[cfg(target_os = "linux")]
    {
        let display = std::env::var("DISPLAY").ok();
        let wayland_display = std::env::var("WAYLAND_DISPLAY").ok();
        if !has_linux_display(display.as_deref(), wayland_display.as_deref()) {
            eprintln!(
                "tinybots: no display found (DISPLAY and WAYLAND_DISPLAY are unset). Start tinybots inside a desktop session, or run \"tinybots --self-check\" for headless diagnostics."
            );
            std::process::exit(1);
        }
    }

    let mut instance = match SingleInstance::acquire(default_instance_path()) {
        Ok(instance) => Some(instance),
        Err(err) => {
            eprintln!("single-instance guard unavailable: {err}");
            None
        }
    };
    if let Some(instance) = &instance
        && !instance.is_primary()
    {
        return;
    }
    let show_rx = instance
        .as_mut()
        .and_then(|instance| instance.take_show_receiver());
    let quit_rx = instance
        .as_mut()
        .and_then(|instance| instance.take_quit_receiver());
    let instance_state = Arc::new(StdMutex::new(instance));
    let args: Vec<String> = std::env::args().collect();
    let window_check = match parse_window_check_args(&args) {
        Ok(Some(check)) => Some(Arc::new(WindowCheck {
            out: check.out,
            quit_after: check.quit_after,
            reported: AtomicBool::new(false),
        })),
        Ok(None) => None,
        Err(err) => {
            eprintln!("ignoring the window check arguments: {err}");
            None
        }
    };

    let core = Arc::new(DesktopApp::system());
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("tinybots-node")
        .build()
        .expect("create tokio runtime");
    // Prepare state and pause file only; the key store is read in the
    // background after the window is created.
    let start_generation = match core.begin_start() {
        Ok(generation) => Some(generation),
        Err(err) => {
            eprintln!("tinybots node start-up: {err}");
            None
        }
    };
    let runtime_handle = runtime.handle().clone();
    let quitting = Arc::new(AtomicBool::new(false));
    let pending_notice = Arc::new(StdMutex::new(None));
    let updates = Arc::new(UpdateController::system(crate::NODE_VERSION));
    let show_window_on_start = should_show_window_on_start(&args, core.is_paired_now());
    let state = AppState {
        core: Arc::clone(&core),
        runtime: runtime_handle.clone(),
        quitting: Arc::clone(&quitting),
        pending_notice: Arc::clone(&pending_notice),
        instance: Arc::clone(&instance_state),
        window_check,
        updates: Arc::clone(&updates),
    };

    let has_tray = Arc::new(AtomicBool::new(cfg!(target_os = "macos")));
    let setup_core = Arc::clone(&core);
    let setup_runtime = runtime_handle.clone();
    let setup_quitting = Arc::clone(&quitting);
    let setup_notice = Arc::clone(&pending_notice);
    let setup_instance = Arc::clone(&instance_state);
    let setup_updates = Arc::clone(&updates);
    let setup_has_tray = Arc::clone(&has_tray);
    let window_core = Arc::clone(&core);
    let window_runtime = runtime_handle.clone();
    let window_quitting = Arc::clone(&quitting);
    let window_has_tray = Arc::clone(&has_tray);
    let event_core = Arc::clone(&core);
    let event_runtime = runtime_handle.clone();
    let event_quitting = Arc::clone(&quitting);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(state)
        .setup(move |app| {
            if show_window_on_start {
                show_settings_window(app.handle());
            }
            if setup_core.is_paired_now() {
                request_notification_permission_in_background();
            }
            if let Some(generation) = start_generation {
                let start_core = Arc::clone(&setup_core);
                setup_runtime.spawn(async move {
                    if let Err(err) = start_core.finish_key_attempt(generation).await {
                        eprintln!("tinybots node start-up: {err}");
                    }
                });
            }
            let model = setup_core.tray_model();
            let fallback_appearance = current_tray_appearance(app.handle(), None);
            let status_text = menu_status_text(&model);
            let status_item = MenuItem::with_id(app, "status", status_text, false, None::<&str>)?;
            let separator = PredefinedMenuItem::separator(app)?;
            let stop_item =
                MenuItem::with_id(app, "stop", "Stop", model.stop_enabled, None::<&str>)?;
            let resume_item =
                MenuItem::with_id(app, "resume", "Resume", model.resume_enabled, None::<&str>)?;
            let open_item = MenuItem::with_id(
                app,
                "open_tinybots",
                "Open tinybots",
                model.open_enabled,
                None::<&str>,
            )?;
            let settings_item =
                MenuItem::with_id(app, "settings", "Open settings", true, None::<&str>)?;
            let check_updates_item = MenuItem::with_id(
                app,
                "check_updates",
                "Check for updates",
                true,
                None::<&str>,
            )?;
            let separator2 = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &status_item,
                    &separator,
                    &stop_item,
                    &resume_item,
                    &open_item,
                    &settings_item,
                    &check_updates_item,
                    &separator2,
                    &quit_item,
                ],
            )?;

            let menu_core = Arc::clone(&setup_core);
            let menu_runtime = setup_runtime.clone();
            let menu_quitting = Arc::clone(&setup_quitting);
            let menu_notice = Arc::clone(&setup_notice);
            let menu_instance = Arc::clone(&setup_instance);
            let menu_updates = Arc::clone(&setup_updates);
            let tray_result = TrayIconBuilder::with_id("tinybots")
                // macOS uses coloured artwork with a monochrome plush ink matched
                // to the menu-bar appearance and a tiny coloured state badge;
                // Windows/Linux use the solid obsidian artwork.
                .icon(tray_image_for(model.state, fallback_appearance, false))
                .tooltip(model.tooltip.clone())
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "stop" => spawn_pause_action(
                        Arc::clone(&menu_core),
                        menu_runtime.clone(),
                        Arc::clone(&menu_notice),
                        app.clone(),
                        false,
                    ),
                    "resume" => spawn_pause_action(
                        Arc::clone(&menu_core),
                        menu_runtime.clone(),
                        Arc::clone(&menu_notice),
                        app.clone(),
                        true,
                    ),
                    "open_tinybots" => spawn_open_tinybots_action(
                        Arc::clone(&menu_core),
                        menu_runtime.clone(),
                        Arc::clone(&menu_notice),
                        app.clone(),
                    ),
                    "settings" => show_settings_window(app),
                    "check_updates" => {
                        show_settings_window(app);
                        let app_handle = app.clone();
                        let updates = Arc::clone(&menu_updates);
                        let hook = update_before_exit_hook(
                            app,
                            &menu_core,
                            &menu_runtime,
                            &menu_quitting,
                            &menu_instance,
                        );
                        menu_runtime.spawn(async move {
                            let _ = updates.check(&app_handle, true, Some(hook)).await;
                        });
                    }
                    "quit" => {
                        shutdown_now(&menu_core, &menu_runtime, &menu_quitting);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::DoubleClick { .. } = event {
                        show_settings_window(tray.app_handle());
                    }
                })
                .build(app);
            // macOS must keep its tray; on a minimal Linux desktop without a
            // StatusNotifier host the window still works, so a missing tray is
            // reported and the rest of the app keeps running.
            #[cfg(target_os = "macos")]
            let tray = Some(tray_result?);
            #[cfg(not(target_os = "macos"))]
            let tray = match tray_result {
                Ok(tray) => Some(tray),
                Err(err) => {
                    eprintln!("could not create the tinybots tray icon: {err}");
                    None
                }
            };
            // Hidden autostart has no settings window, so prefer the native
            // menu-bar button's effective appearance once the tray exists.
            let initial_appearance = match &tray {
                Some(tray_icon) => {
                    let appearance = current_tray_appearance(app.handle(), Some(tray_icon));
                    if appearance == fallback_appearance {
                        fallback_appearance
                    } else {
                        match tray_icon.set_icon(Some(tray_image_for(
                            model.state,
                            appearance,
                            false,
                        ))) {
                            Ok(()) => appearance,
                            Err(err) => {
                                // The builder installed the fallback icon. Keep that
                                // as the cached key so the poll loop retries the
                                // native-appearance icon on its next tick.
                                eprintln!("could not apply the menu-bar tray appearance: {err}");
                                fallback_appearance
                            }
                        }
                    }
                }
                None => fallback_appearance,
            };
            let tray_available = tray.is_some();
            setup_has_tray.store(tray_available, Ordering::SeqCst);
            if !show_window_on_start
                && !should_hide_on_close(cfg!(target_os = "macos"), tray_available)
            {
                show_settings_window(app.handle());
            }

            let poll_core = Arc::clone(&setup_core);
            let poll_quitting = Arc::clone(&setup_quitting);
            let poll_app = app.handle().clone();
            setup_runtime.spawn(async move {
                let mut last = Some(model.clone());
                let mut last_icon = Some((model.state, initial_appearance, false));
                let mut working_dim = false;
                let mut blink_since = Instant::now();
                let mut icon_error_logged = false;
                loop {
                    if poll_quitting.load(Ordering::SeqCst) {
                        break;
                    }
                    poll_core.reconcile_revocation().await;
                    let next = poll_core.tray_model();
                    let appearance = current_tray_appearance(&poll_app, tray.as_ref());
                    let was_working =
                        last_icon.is_some_and(|(state, _, _)| state == TrayState::Working);
                    if next.state == TrayState::Working {
                        if !was_working {
                            working_dim = false;
                            blink_since = Instant::now();
                        } else if blink_since.elapsed() >= Duration::from_millis(450) {
                            // Polled every 250 ms, so the effective cadence is
                            // one bright/dim swap per ~500 ms.
                            working_dim = !working_dim;
                            blink_since = Instant::now();
                        }
                    } else {
                        working_dim = false;
                    }
                    let icon_key = (next.state, appearance, working_dim);
                    if last_icon != Some(icon_key) {
                        let mut updated = true;
                        if let Some(tray) = &tray {
                            if let Err(err) = tray.set_icon(Some(tray_image_for(
                                next.state,
                                appearance,
                                working_dim,
                            ))) {
                                // Keep the previous key so the next poll retries;
                                // log only the first failure of a retry streak.
                                if !icon_error_logged {
                                    eprintln!("could not update the tinybots tray icon: {err}");
                                    icon_error_logged = true;
                                }
                                updated = false;
                            }
                        }
                        if updated {
                            icon_error_logged = false;
                            last_icon = Some(icon_key);
                        }
                    }
                    if last.as_ref() != Some(&next) {
                        if let Some(tray) = &tray {
                            let _ = tray.set_tooltip(Some(next.tooltip.clone()));
                        }
                        let _ = status_item.set_text(menu_status_text(&next));
                        let _ = stop_item.set_enabled(next.stop_enabled);
                        let _ = resume_item.set_enabled(next.resume_enabled);
                        let _ = open_item.set_enabled(next.open_enabled);
                        last = Some(next);
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            });

            let schedule_app = app.handle().clone();
            let schedule_core = Arc::clone(&setup_core);
            let schedule_runtime = setup_runtime.clone();
            let schedule_quitting = Arc::clone(&setup_quitting);
            let schedule_instance = Arc::clone(&setup_instance);
            let schedule_updates = Arc::clone(&setup_updates);
            setup_runtime.spawn(async move {
                tokio::time::sleep(Duration::from_secs(5)).await;
                loop {
                    if schedule_quitting.load(Ordering::SeqCst) {
                        break;
                    }
                    if schedule_updates.should_run_background_check() {
                        let hook = update_before_exit_hook(
                            &schedule_app,
                            &schedule_core,
                            &schedule_runtime,
                            &schedule_quitting,
                            &schedule_instance,
                        );
                        let view = schedule_updates
                            .check(&schedule_app, false, Some(hook))
                            .await;
                        if view.status == "available" {
                            let handle = schedule_app.clone();
                            let main_handle = handle.clone();
                            let _ = handle.run_on_main_thread(move || {
                                show_settings_window(&main_handle);
                            });
                        }
                    }
                    tokio::time::sleep(Duration::from_secs(4 * 60 * 60)).await;
                }
            });

            // Updates started from the web app. Only the built-in feed and key
            // are used; the request carries nothing else.
            let link = setup_core.update_link();
            // Restore before the capability is set, so the first report to the
            // Hub already carries the failure.
            if let Some(failure) = InstallFailure::take(&setup_core.update_failure_path()) {
                link.restore(&failure);
                setup_updates.restore_failure(&failure);
                show_settings_window(app.handle());
            }
            link.set_capability(Capability::system(crate::update::in_app_updates_supported()));
            if let Some(mut requests) = link.take_requests() {
                let backend = RemoteBackend {
                    controller: Arc::clone(&setup_updates),
                    app: app.handle().clone(),
                    on_before_exit: update_before_exit_hook(
                        app.handle(),
                        &setup_core,
                        &setup_runtime,
                        &setup_quitting,
                        &setup_instance,
                    ),
                };
                let remote_core = Arc::clone(&setup_core);
                let remote_quitting = Arc::clone(&setup_quitting);
                let remote_instance = Arc::clone(&setup_instance);
                setup_runtime.spawn(async move {
                    while let Some(request) = requests.recv().await {
                        remote_core.notify_remote_update();
                        let handle = backend.app.clone();
                        let _ = backend
                            .app
                            .run_on_main_thread(move || show_settings_window(&handle));
                        let outcome = run_update(&link, &backend, request, Timing::default()).await;
                        if outcome == Outcome::Relaunch
                            && let Some(failure) = link.failure()
                        {
                            failure.save(&remote_core.update_failure_path());
                        }
                        if outcome != Outcome::Stayed {
                            prepare_for_update_restart(
                                &remote_core,
                                &remote_quitting,
                                &remote_instance,
                            )
                            .await;
                            backend.app.restart();
                        }
                    }
                });
            }

            if let Some(show_rx) = show_rx {
                spawn_show_listener(app.handle(), show_rx)?;
            }
            if let Some(quit_rx) = quit_rx {
                spawn_quit_listener(app.handle(), quit_rx)?;
            }
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "main"
                && let WindowEvent::CloseRequested { api, .. } = event
                && !window_quitting.load(Ordering::SeqCst)
            {
                if should_hide_on_close(
                    cfg!(target_os = "macos"),
                    window_has_tray.load(Ordering::SeqCst),
                ) {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    shutdown_now(&window_core, &window_runtime, &window_quitting);
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            pair,
            unpair,
            retry_key,
            stop,
            resume,
            save_settings,
            reload_settings,
            refresh_permissions,
            request_accessibility,
            request_screen_recording,
            open_full_disk_access,
            dismiss_full_disk_access_step,
            reopen_app,
            set_autostart,
            pick_folder,
            recent_activity,
            bot_presence,
            get_version,
            get_about,
            get_update_state,
            check_for_updates,
            install_update,
            dismiss_update,
            page_ready,
        ]);

    let app = match builder.build(crate::generate_context()) {
        Ok(app) => app,
        Err(err) => {
            eprintln!("could not start the tinybots window: {err}");
            std::process::exit(1);
        }
    };
    app.run(move |app_handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
            shutdown_now(&event_core, &event_runtime, &event_quitting);
            let _ = app_handle;
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => show_settings_window(app_handle),
        _ => {}
    });

    runtime.shutdown_timeout(Duration::from_millis(300));
    drop(instance_state);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_tray_error_is_delivered_to_the_window_once() {
        let pending = Arc::new(StdMutex::new(Some(
            "Could not clear the paused state. tinybots stays paused.".to_string(),
        )));
        assert_eq!(
            take_pending_notice(&pending).as_deref(),
            Some("Could not clear the paused state. tinybots stays paused.")
        );
        assert_eq!(take_pending_notice(&pending), None);
    }

    #[test]
    fn parses_the_window_check_arguments() {
        let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_window_check_args(&args(&["tinybots-node"])), Ok(None));
        assert_eq!(
            parse_window_check_args(&args(&[
                "tinybots-node",
                "--window-check-out",
                "ready.json",
                "--window-check-quit-after",
                "6"
            ])),
            Ok(Some(WindowCheckArgs {
                out: PathBuf::from("ready.json"),
                quit_after: Some(Duration::from_secs(6)),
            }))
        );
        assert_eq!(
            parse_window_check_args(&args(&[
                "tinybots-node",
                "--window-check-out=ready.json",
                "--window-check-quit-after=2"
            ])),
            Ok(Some(WindowCheckArgs {
                out: PathBuf::from("ready.json"),
                quit_after: Some(Duration::from_secs(2)),
            }))
        );
        assert!(parse_window_check_args(&args(&["tinybots-node", "--window-check-out"])).is_err());
        assert!(
            parse_window_check_args(&args(&[
                "tinybots-node",
                "--window-check-out",
                "ready.json",
                "--window-check-quit-after",
                "0"
            ]))
            .is_err()
        );
    }

    #[test]
    fn version_command_returns_the_crate_version() {
        assert_eq!(get_version(), env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn login_start_flag_hides_only_when_paired() {
        let hidden = vec!["tinybots-node".to_string(), HIDDEN_FLAG.to_string()];
        assert!(!should_show_window_on_start(&hidden, true));
        assert!(should_show_window_on_start(&hidden, false));
        let normal = vec!["tinybots-node".to_string()];
        assert!(should_show_window_on_start(&normal, true));
        assert!(should_show_window_on_start(&normal, false));
    }

    #[test]
    fn close_hides_on_macos_or_with_tray_and_quits_when_trayless_off_macos() {
        assert!(should_hide_on_close(true, true));
        assert!(should_hide_on_close(true, false));
        assert!(should_hide_on_close(false, true));
        assert!(!should_hide_on_close(false, false));
    }

    #[test]
    fn version_flag_matches_long_and_short_forms() {
        let args = |list: &[&str]| list.iter().map(OsString::from).collect::<Vec<_>>();
        assert!(!is_version_flag(&args(&[])));
        assert!(!is_version_flag(&args(&["tinybots"])));
        assert!(!is_version_flag(&args(&["--version"])));
        assert!(!is_version_flag(&args(&["-V"])));
        assert!(is_version_flag(&args(&["tinybots", "--version"])));
        assert!(is_version_flag(&args(&["tinybots", "-V"])));
        assert!(is_version_flag(&args(&[
            "tinybots",
            "--hidden",
            "--version"
        ])));
        assert!(!is_version_flag(&args(&["tinybots", "--hidden"])));
        assert!(!is_version_flag(&args(&["tinybots", "--self-check"])));
        assert!(!is_version_flag(&args(&["tinybots", "-v"])));
    }

    #[test]
    fn linux_display_check_requires_non_empty_x11_or_wayland_env() {
        assert!(!has_linux_display(None, None));
        assert!(!has_linux_display(Some(""), None));
        assert!(!has_linux_display(None, Some("")));
        assert!(!has_linux_display(Some(""), Some("")));
        assert!(!has_linux_display(Some("   "), Some("\t")));
        assert!(has_linux_display(Some(":0"), None));
        assert!(has_linux_display(None, Some("wayland-0")));
        assert!(has_linux_display(Some(":0"), Some("wayland-0")));
        assert!(has_linux_display(Some(""), Some("wayland-0")));
        assert!(has_linux_display(Some(":1"), Some("")));
    }
}

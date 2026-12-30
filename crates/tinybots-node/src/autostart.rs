//! Start at login switch. Off by default because no login item exists until
//! the owner turns it on. The platform implementation writes/removes the
//! standard per-user login item; tests inject the `Autostart` trait instead.

use std::path::PathBuf;
use std::sync::Arc;

/// Passed by login items so a paired computer starts in the tray only.
pub const HIDDEN_FLAG: &str = "--hidden";

pub trait Autostart: Send + Sync {
    fn is_enabled(&self) -> Result<bool, String>;
    fn set_enabled(&self, enabled: bool) -> Result<(), String>;
}

pub fn system_autostart() -> Arc<dyn Autostart> {
    Arc::new(SystemAutostart::default())
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use std::fs;

    pub const LAUNCH_AGENT_LABEL: &str = "ai.letsopen.tinybots";
    /// Label written by a pre-rebrand build. The older plist is removed when
    /// start-at-login is next toggled, and its presence still counts as enabled
    /// so an upgraded app does not silently lose the owner's choice.
    pub const LEGACY_LAUNCH_AGENT_LABEL: &str = "ai.letsopen.tinybot";

    #[derive(Debug, Clone)]
    pub struct SystemAutostart {
        plist_path: PathBuf,
        legacy_plist_path: PathBuf,
        program: PathBuf,
    }

    impl Default for SystemAutostart {
        fn default() -> Self {
            let dir = home_dir()
                .map(|home| home.join("Library").join("LaunchAgents"))
                .unwrap_or_default();
            let plist_path = dir.join(format!("{LAUNCH_AGENT_LABEL}.plist"));
            let legacy_plist_path = dir.join(format!("{LEGACY_LAUNCH_AGENT_LABEL}.plist"));
            let program = std::env::current_exe().unwrap_or_default();
            Self {
                plist_path,
                legacy_plist_path,
                program,
            }
        }
    }

    impl SystemAutostart {
        pub fn with_paths(plist_path: impl Into<PathBuf>, program: impl Into<PathBuf>) -> Self {
            let plist_path = plist_path.into();
            let legacy_plist_path =
                plist_path.with_file_name(format!("{LEGACY_LAUNCH_AGENT_LABEL}.plist"));
            Self {
                plist_path,
                legacy_plist_path,
                program: program.into(),
            }
        }

        fn remove_legacy_plist(&self) {
            match fs::remove_file(&self.legacy_plist_path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {}
            }
        }
    }

    impl Autostart for SystemAutostart {
        fn is_enabled(&self) -> Result<bool, String> {
            Ok(self.plist_path.is_file() || self.legacy_plist_path.is_file())
        }

        fn set_enabled(&self, enabled: bool) -> Result<(), String> {
            if enabled {
                let parent = self
                    .plist_path
                    .parent()
                    .ok_or_else(|| "login item path has no parent directory".to_string())?;
                fs::create_dir_all(parent)
                    .map_err(|err| format!("could not create login item folder: {err}"))?;
                let program = self.program.to_string_lossy();
                let plist = launch_agent_plist(&program);
                let result = fs::write(&self.plist_path, plist)
                    .map_err(|err| format!("could not write login item: {err}"));
                if result.is_ok() {
                    self.remove_legacy_plist();
                }
                result
            } else {
                self.remove_legacy_plist();
                match fs::remove_file(&self.plist_path) {
                    Ok(()) => Ok(()),
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(err) => Err(format!("could not remove login item: {err}")),
                }
            }
        }
    }

    fn home_dir() -> Option<PathBuf> {
        std::env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    }

    fn xml_escape(input: &str) -> String {
        input
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&apos;")
    }

    pub fn launch_agent_plist(program: &str) -> String {
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{label}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{program}</string>\n\
    <string>{hidden}</string>\n\
  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>ProcessType</key>\n\
  <string>Interactive</string>\n\
</dict>\n\
</plist>\n",
            label = LAUNCH_AGENT_LABEL,
            program = xml_escape(program),
            hidden = HIDDEN_FLAG
        )
    }
}

#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) mod linux_autostart {
    use super::HIDDEN_FLAG;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::Arc;

    /// The systemd user unit installed by the Linux `.deb` package.
    pub const UNIT_NAME: &str = "tinybots.service";
    pub const UNIT_PATH: &str = "/usr/lib/systemd/user/tinybots.service";
    pub const UNIT_CONTENT: &str = include_str!("../packaging/linux/tinybots.service");
    pub const DESKTOP_FILENAME: &str = "tinybots.desktop";
    /// Pre-rebrand XDG autostart filename cleaned up on toggle so the node
    /// cannot start twice.
    pub const LEGACY_DESKTOP_FILENAME: &str = "tinybot.desktop";

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub enum LinuxAutostartMode {
        /// Installed `.deb` systemd user unit (`/usr/lib/systemd/user/tinybots.service`).
        SystemdUnit,
        /// Per-user XDG autostart `.desktop` entry launching `program`.
        XdgDesktop { program: PathBuf },
    }

    /// Seam around `systemctl --user` so unit tests never touch host systemd.
    pub trait SystemctlRunner: Send + Sync {
        fn is_enabled(&self, unit: &str) -> Result<bool, String>;
        fn enable(&self, unit: &str) -> Result<(), String>;
        fn disable(&self, unit: &str) -> Result<(), String>;
    }

    #[derive(Debug, Default)]
    pub struct RealSystemctl;

    impl RealSystemctl {
        fn run(&self, args: &[&str]) -> Result<std::process::Output, String> {
            Command::new("systemctl")
                .arg("--user")
                .args(args)
                .output()
                .map_err(|err| {
                    format!(
                        "could not run systemctl --user: {err}. Start at login on Linux needs systemd in this session."
                    )
                })
        }
    }

    impl SystemctlRunner for RealSystemctl {
        fn is_enabled(&self, unit: &str) -> Result<bool, String> {
            let output = self.run(&["is-enabled", unit])?;
            Ok(output.status.success())
        }

        fn enable(&self, unit: &str) -> Result<(), String> {
            let output = self.run(&["enable", unit])?;
            if output.status.success() {
                Ok(())
            } else {
                Err(format!(
                    "could not enable tinybots' systemd user unit: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ))
            }
        }

        fn disable(&self, unit: &str) -> Result<(), String> {
            let output = self.run(&["disable", unit])?;
            if output.status.success() {
                Ok(())
            } else {
                Err(format!(
                    "could not disable tinybots' systemd user unit: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ))
            }
        }
    }

    pub fn xdg_autostart_dir(xdg_config_home: Option<&Path>, home: Option<&Path>) -> Option<PathBuf> {
        let base = xdg_config_home
            .filter(|value| !value.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .or_else(|| {
                home.filter(|value| !value.as_os_str().is_empty())
                    .map(|dir| dir.join(".config"))
            })?;
        Some(base.join("autostart"))
    }

    /// Escapes a single argument for a Freedesktop `.desktop` `Exec` key.
    ///
    /// Per the Freedesktop Desktop Entry Specification:
    /// - Literal `%` is escaped as `%%` so it is not expanded as a field code.
    /// - Arguments containing reserved characters are wrapped in `"..."`.
    /// - Because general `string` unescaping runs before `Exec` tokenization,
    ///   inside quotes `\` becomes `\\\\`, `"` becomes `\\"`, `` ` `` becomes
    ///   `` \\` ``, and `$` becomes `\\$`.
    pub fn escape_desktop_exec_arg(arg: &str) -> Result<String, String> {
        if arg.contains('\n') || arg.contains('\r') || arg.contains('\0') {
            return Err("executable path contains invalid control characters".to_string());
        }
        let needs_quotes = arg.is_empty()
            || arg.chars().any(|ch| {
                matches!(
                    ch,
                    ' ' | '\t'
                        | '"'
                        | '\''
                        | '\\'
                        | '>'
                        | '<'
                        | '~'
                        | '|'
                        | '&'
                        | ';'
                        | '$'
                        | '*'
                        | '?'
                        | '#'
                        | '('
                        | ')'
                        | '`'
                        | '='
                )
            });
        if !needs_quotes {
            return Ok(arg.replace('%', "%%"));
        }
        let mut out = String::with_capacity(arg.len() + 2);
        out.push('"');
        for ch in arg.chars() {
            match ch {
                '\\' => out.push_str(r"\\\\"),
                '"' => out.push_str(r#"\\""#),
                '`' => out.push_str(r"\\`"),
                '$' => out.push_str(r"\\$"),
                '%' => out.push_str("%%"),
                other => out.push(other),
            }
        }
        out.push('"');
        Ok(out)
    }

    pub fn desktop_entry(program: &str) -> Result<String, String> {
        if program.trim().is_empty() {
            return Err(
                "Could not determine the tinybots executable path for Start at login.".to_string(),
            );
        }
        let exec_program = escape_desktop_exec_arg(program)?;
        Ok(format!(
            "[Desktop Entry]\n\
Type=Application\n\
Version=1.0\n\
Name=tinybots\n\
Comment=Your bots. Your machines.\n\
Exec={exec_program} {HIDDEN_FLAG}\n\
Icon=tinybots\n\
Terminal=false\n\
StartupNotify=false\n\
X-GNOME-Autostart-enabled=true\n"
        ))
    }

    fn remove_file_if_exists(path: &Path) -> Result<(), String> {
        if path.as_os_str().is_empty() {
            return Ok(());
        }
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(format!("could not remove login item: {err}")),
        }
    }

    #[derive(Clone)]
    pub struct LinuxAutostartManager {
        desktop_path: PathBuf,
        legacy_desktop_path: PathBuf,
        unit_path: PathBuf,
        appimage: Option<PathBuf>,
        program: PathBuf,
        systemctl: Arc<dyn SystemctlRunner>,
    }

    impl LinuxAutostartManager {
        pub fn system() -> Self {
            let xdg = std::env::var_os("XDG_CONFIG_HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from);
            let home = std::env::var_os("HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from);
            let desktop_path = xdg_autostart_dir(xdg.as_deref(), home.as_deref())
                .map(|dir| dir.join(DESKTOP_FILENAME))
                .unwrap_or_default();
            let appimage = std::env::var_os("APPIMAGE")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from);
            let program = std::env::current_exe().unwrap_or_default();
            Self::with_paths(
                desktop_path,
                PathBuf::from(UNIT_PATH),
                appimage,
                program,
                Arc::new(RealSystemctl),
            )
        }

        pub fn with_paths(
            desktop_path: impl Into<PathBuf>,
            unit_path: impl Into<PathBuf>,
            appimage: Option<PathBuf>,
            program: impl Into<PathBuf>,
            systemctl: Arc<dyn SystemctlRunner>,
        ) -> Self {
            let desktop_path = desktop_path.into();
            let legacy_desktop_path = if desktop_path.as_os_str().is_empty() {
                PathBuf::new()
            } else {
                desktop_path.with_file_name(LEGACY_DESKTOP_FILENAME)
            };
            Self {
                desktop_path,
                legacy_desktop_path,
                unit_path: unit_path.into(),
                appimage,
                program: program.into(),
                systemctl,
            }
        }

        pub fn resolve_mode(&self) -> Result<LinuxAutostartMode, String> {
            if let Some(appimage_path) = &self.appimage
                && !appimage_path.as_os_str().is_empty()
                && appimage_path.is_file()
            {
                return Ok(LinuxAutostartMode::XdgDesktop {
                    program: appimage_path.clone(),
                });
            }
            if self.unit_path.is_file() {
                return Ok(LinuxAutostartMode::SystemdUnit);
            }
            if !self.program.as_os_str().is_empty() {
                return Ok(LinuxAutostartMode::XdgDesktop {
                    program: self.program.clone(),
                });
            }
            Err(
                "Could not determine the tinybots executable path for Start at login.".to_string(),
            )
        }

        fn desktop_enabled(&self) -> bool {
            (!self.desktop_path.as_os_str().is_empty() && self.desktop_path.is_file())
                || (!self.legacy_desktop_path.as_os_str().is_empty()
                    && self.legacy_desktop_path.is_file())
        }

        pub fn is_enabled(&self) -> Result<bool, String> {
            let desktop_enabled = self.desktop_enabled();
            match self.resolve_mode() {
                Ok(LinuxAutostartMode::SystemdUnit) => match self.systemctl.is_enabled(UNIT_NAME) {
                    Ok(true) => Ok(true),
                    Ok(false) => Ok(desktop_enabled),
                    Err(err) => {
                        if desktop_enabled {
                            Ok(true)
                        } else {
                            Err(err)
                        }
                    }
                },
                Ok(LinuxAutostartMode::XdgDesktop { .. }) | Err(_) => {
                    if desktop_enabled {
                        return Ok(true);
                    }
                    if self.unit_path.is_file() {
                        return Ok(self.systemctl.is_enabled(UNIT_NAME).unwrap_or(false));
                    }
                    Ok(false)
                }
            }
        }

        pub fn set_enabled(&self, enabled: bool) -> Result<(), String> {
            if enabled {
                match self.resolve_mode()? {
                    LinuxAutostartMode::SystemdUnit => {
                        self.systemctl.enable(UNIT_NAME)?;
                        let _ = remove_file_if_exists(&self.desktop_path);
                        let _ = remove_file_if_exists(&self.legacy_desktop_path);
                        Ok(())
                    }
                    LinuxAutostartMode::XdgDesktop { program } => {
                        let parent = self
                            .desktop_path
                            .parent()
                            .filter(|dir| !dir.as_os_str().is_empty())
                            .ok_or_else(|| {
                                "could not locate the XDG autostart folder (~/.config/autostart)"
                                    .to_string()
                            })?;
                        fs::create_dir_all(parent).map_err(|err| {
                            format!("could not create login item folder: {err}")
                        })?;
                        let content = desktop_entry(&program.to_string_lossy())?;
                        fs::write(&self.desktop_path, content)
                            .map_err(|err| format!("could not write login item: {err}"))?;
                        let _ = remove_file_if_exists(&self.legacy_desktop_path);
                        if self.unit_path.is_file() {
                            let _ = self.systemctl.disable(UNIT_NAME);
                        }
                        Ok(())
                    }
                }
            } else {
                remove_file_if_exists(&self.legacy_desktop_path)?;
                remove_file_if_exists(&self.desktop_path)?;
                if self.unit_path.is_file() {
                    match self.resolve_mode() {
                        Ok(LinuxAutostartMode::SystemdUnit) => {
                            if let Err(err) = self.systemctl.disable(UNIT_NAME)
                                && self.systemctl.is_enabled(UNIT_NAME)?
                            {
                                return Err(err);
                            }
                        }
                        _ => {
                            let _ = self.systemctl.disable(UNIT_NAME);
                        }
                    }
                }
                Ok(())
            }
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::linux_autostart::{LinuxAutostartManager, RealSystemctl, UNIT_PATH};
    use super::*;

    /// Start-at-login prefers the packaged systemd user unit when installed
    /// from `.deb`, and uses a per-user XDG `.desktop` entry when running as an
    /// AppImage or standalone binary without the `.deb` unit.
    #[derive(Clone)]
    pub struct SystemAutostart {
        inner: LinuxAutostartManager,
    }

    impl Default for SystemAutostart {
        fn default() -> Self {
            Self {
                inner: LinuxAutostartManager::system(),
            }
        }
    }

    impl SystemAutostart {
        pub fn with_paths(desktop_path: impl Into<PathBuf>, program: impl Into<PathBuf>) -> Self {
            Self {
                inner: LinuxAutostartManager::with_paths(
                    desktop_path,
                    PathBuf::from(UNIT_PATH),
                    None,
                    program,
                    Arc::new(RealSystemctl),
                ),
            }
        }
    }

    impl Autostart for SystemAutostart {
        fn is_enabled(&self) -> Result<bool, String> {
            self.inner.is_enabled()
        }

        fn set_enabled(&self, enabled: bool) -> Result<(), String> {
            self.inner.set_enabled(enabled)
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use std::process::Command;

    const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    const VALUE_NAME: &str = "tinybots";
    /// Run value written by the pre-rebrand preview. It is removed when the
    /// start-at-login switch is next toggled so Windows does not start two copies.
    const LEGACY_VALUE_NAME: &str = "tinyBot";

    pub fn windows_run_value(program: &str) -> String {
        format!("\"{program}\" {HIDDEN_FLAG}")
    }

    #[derive(Debug, Clone, Default)]
    pub struct SystemAutostart {
        program: PathBuf,
    }

    impl SystemAutostart {
        pub fn with_paths(_path: impl Into<PathBuf>, program: impl Into<PathBuf>) -> Self {
            Self {
                program: program.into(),
            }
        }
    }

    fn reg_command() -> Command {
        let mut command = Command::new("reg");
        crate::configure_background_std_command(&mut command);
        command
    }

    impl Autostart for SystemAutostart {
        fn is_enabled(&self) -> Result<bool, String> {
            let output = reg_command()
                .args(["query", RUN_KEY, "/v", VALUE_NAME])
                .output()
                .map_err(|err| format!("could not read the Windows login item: {err}"))?;
            if output.status.success() {
                Ok(true)
            } else {
                let legacy = reg_command()
                    .args(["query", RUN_KEY, "/v", LEGACY_VALUE_NAME])
                    .output()
                    .map_err(|err| format!("could not read the Windows login item: {err}"))?;
                Ok(legacy.status.success())
            }
        }

        fn set_enabled(&self, enabled: bool) -> Result<(), String> {
            if enabled {
                let program = self.program.to_string_lossy();
                let value = windows_run_value(&program);
                let status = reg_command()
                    .args([
                        "add", RUN_KEY, "/v", VALUE_NAME, "/t", "REG_SZ", "/d", &value, "/f",
                    ])
                    .status()
                    .map_err(|err| format!("could not write the Windows login item: {err}"))?;
                if status.success() {
                    let _ = reg_command()
                        .args(["delete", RUN_KEY, "/v", LEGACY_VALUE_NAME, "/f"])
                        .status();
                    Ok(())
                } else {
                    Err("could not write the Windows login item".to_string())
                }
            } else {
                let _ = reg_command()
                    .args(["delete", RUN_KEY, "/v", LEGACY_VALUE_NAME, "/f"])
                    .status();
                let status = reg_command()
                    .args(["delete", RUN_KEY, "/v", VALUE_NAME, "/f"])
                    .status()
                    .map_err(|err| format!("could not remove the Windows login item: {err}"))?;
                if status.success() {
                    Ok(())
                } else {
                    // Deleting a value that does not exist is already off.
                    self.is_enabled().and_then(|enabled| {
                        if enabled {
                            Err("could not remove the Windows login item".to_string())
                        } else {
                            Ok(())
                        }
                    })
                }
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
mod platform {
    use super::*;

    #[derive(Debug, Clone, Default)]
    pub struct SystemAutostart;

    impl SystemAutostart {
        pub fn with_paths(_path: impl Into<PathBuf>, _program: impl Into<PathBuf>) -> Self {
            Self
        }
    }

    impl Autostart for SystemAutostart {
        fn is_enabled(&self) -> Result<bool, String> {
            Ok(false)
        }

        fn set_enabled(&self, _enabled: bool) -> Result<(), String> {
            Err("start at login is not supported on this platform".to_string())
        }
    }
}

pub use platform::SystemAutostart;

#[cfg(test)]
mod tests {
    use super::*;

    struct FakeAutostart {
        enabled: std::sync::atomic::AtomicBool,
    }

    impl Autostart for FakeAutostart {
        fn is_enabled(&self) -> Result<bool, String> {
            Ok(self.enabled.load(std::sync::atomic::Ordering::SeqCst))
        }

        fn set_enabled(&self, enabled: bool) -> Result<(), String> {
            self.enabled
                .store(enabled, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn fake_autostart_defaults_off_and_toggles() {
        let fake = FakeAutostart {
            enabled: std::sync::atomic::AtomicBool::new(false),
        };
        assert!(!fake.is_enabled().expect("off"));
        fake.set_enabled(true).expect("enable");
        assert!(fake.is_enabled().expect("on"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launch_agent_file_starts_off_and_round_trips() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir
            .path()
            .join("LaunchAgents")
            .join("ai.letsopen.tinybots.plist");
        let manager = SystemAutostart::with_paths(
            &path,
            "/Applications/tinybots.app/Contents/MacOS/tinybots",
        );
        assert!(!manager.is_enabled().expect("off by default"));
        manager.set_enabled(true).expect("enable");
        assert!(manager.is_enabled().expect("enabled"));
        let content = std::fs::read_to_string(&path).expect("plist");
        assert!(content.contains("ai.letsopen.tinybots"));
        assert!(content.contains("/Applications/tinybots.app/Contents/MacOS/tinybots"));
        assert!(content.contains("--hidden"));
        assert!(content.contains("RunAtLoad"));
        manager.set_enabled(false).expect("disable");
        assert!(!manager.is_enabled().expect("disabled"));
        assert!(!path.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn legacy_launch_agent_counts_as_enabled_and_is_replaced_on_toggle() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir
            .path()
            .join("LaunchAgents")
            .join("ai.letsopen.tinybots.plist");
        let legacy = dir
            .path()
            .join("LaunchAgents")
            .join("ai.letsopen.tinybot.plist");
        std::fs::create_dir_all(legacy.parent().expect("parent")).expect("dir");
        std::fs::write(&legacy, "old plist").expect("legacy plist");
        let manager = SystemAutostart::with_paths(
            &path,
            "/Applications/tinybots.app/Contents/MacOS/tinybots",
        );
        assert!(
            manager.is_enabled().expect("legacy counts as enabled"),
            "an upgraded app must not silently turn the login item off"
        );
        manager.set_enabled(true).expect("enable");
        assert!(path.is_file(), "the new label replaces the legacy plist");
        assert!(!legacy.exists(), "the legacy label is removed");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_run_value_quotes_program_and_passes_hidden() {
        assert_eq!(
            platform::windows_run_value(r"C:\Program Files\tinybots\tinybots.exe"),
            "\"C:\\Program Files\\tinybots\\tinybots.exe\" --hidden"
        );
    }

    #[test]
    fn the_linux_unit_runs_the_packaged_node_at_login() {
        assert_eq!(linux_autostart::UNIT_NAME, "tinybots.service");
        assert!(
            linux_autostart::UNIT_CONTENT
                .contains("ExecStart=/usr/lib/tinybots/tinybots-node --hidden")
        );
        assert!(linux_autostart::UNIT_CONTENT.contains("WantedBy=graphical-session.target"));
        assert!(linux_autostart::UNIT_CONTENT.contains("Restart=on-failure"));
    }

    struct FakeSystemctl {
        enabled: std::sync::atomic::AtomicBool,
        calls: std::sync::Mutex<Vec<String>>,
    }

    impl FakeSystemctl {
        fn new(enabled: bool) -> Self {
            Self {
                enabled: std::sync::atomic::AtomicBool::new(enabled),
                calls: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().expect("calls").clone()
        }
    }

    impl linux_autostart::SystemctlRunner for FakeSystemctl {
        fn is_enabled(&self, unit: &str) -> Result<bool, String> {
            self.calls
                .lock()
                .expect("calls")
                .push(format!("is-enabled:{unit}"));
            Ok(self.enabled.load(std::sync::atomic::Ordering::SeqCst))
        }

        fn enable(&self, unit: &str) -> Result<(), String> {
            self.calls
                .lock()
                .expect("calls")
                .push(format!("enable:{unit}"));
            self.enabled
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }

        fn disable(&self, unit: &str) -> Result<(), String> {
            self.calls
                .lock()
                .expect("calls")
                .push(format!("disable:{unit}"));
            self.enabled
                .store(false, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn linux_desktop_exec_escaping_handles_spaces_percents_quotes_and_backslashes() {
        use linux_autostart::escape_desktop_exec_arg;
        assert_eq!(
            escape_desktop_exec_arg("/home/alice/tinybots.AppImage").expect("plain"),
            "/home/alice/tinybots.AppImage"
        );
        assert_eq!(
            escape_desktop_exec_arg("/home/alice/My Apps/tinybots 0.3.AppImage").expect("spaces"),
            "\"/home/alice/My Apps/tinybots 0.3.AppImage\""
        );
        assert_eq!(
            escape_desktop_exec_arg("/home/alice/100%real/tinybots.AppImage").expect("percent"),
            "/home/alice/100%%real/tinybots.AppImage"
        );
        assert_eq!(
            escape_desktop_exec_arg(r#"/home/alice/My Apps/100% $HOME\dir "a"`b`.AppImage"#)
                .expect("specials"),
            r#""/home/alice/My Apps/100%% \\$HOME\\\\dir \\"a\\"\\`b\\`.AppImage""#
        );
        assert!(escape_desktop_exec_arg("/bad/path\nExec=evil").is_err());
        assert!(escape_desktop_exec_arg("/bad/path\rExec=evil").is_err());
    }

    #[test]
    fn linux_xdg_autostart_dir_prefers_xdg_config_home_then_home() {
        use linux_autostart::xdg_autostart_dir;
        use std::path::Path;
        assert_eq!(
            xdg_autostart_dir(Some(Path::new("/xdg/cfg")), Some(Path::new("/home/alice"))),
            Some(PathBuf::from("/xdg/cfg/autostart"))
        );
        assert_eq!(
            xdg_autostart_dir(Some(Path::new("")), Some(Path::new("/home/alice"))),
            Some(PathBuf::from("/home/alice/.config/autostart"))
        );
        assert_eq!(
            xdg_autostart_dir(None, Some(Path::new("/home/alice"))),
            Some(PathBuf::from("/home/alice/.config/autostart"))
        );
        assert_eq!(xdg_autostart_dir(None, None), None);
    }

    #[test]
    fn linux_appimage_uses_xdg_desktop_and_cleans_legacy_and_systemd() {
        use linux_autostart::{LinuxAutostartManager, LinuxAutostartMode};
        let dir = tempfile::tempdir().expect("tempdir");
        let autostart_dir = dir.path().join("autostart");
        let desktop_path = autostart_dir.join("tinybots.desktop");
        let legacy_path = autostart_dir.join("tinybot.desktop");
        let appimage_dir = dir.path().join("My Apps 100%");
        std::fs::create_dir_all(&appimage_dir).expect("appimage dir");
        let appimage_path = appimage_dir.join("tinybots.AppImage");
        std::fs::write(&appimage_path, b"#!/bin/sh\n").expect("appimage file");

        // Even when a .deb systemd unit also exists on disk, running as an
        // AppImage uses XDG autostart for the AppImage and disables the unit
        // so the node never starts twice.
        let unit_path = dir.path().join("tinybots.service");
        std::fs::write(&unit_path, "unit").expect("unit file");
        std::fs::create_dir_all(&autostart_dir).expect("autostart dir");
        std::fs::write(&legacy_path, "old entry").expect("legacy desktop");

        let systemctl = Arc::new(FakeSystemctl::new(true));
        let manager = LinuxAutostartManager::with_paths(
            &desktop_path,
            &unit_path,
            Some(appimage_path.clone()),
            "/tmp/.mount_tinybots/usr/bin/tinybots-node",
            systemctl.clone(),
        );

        assert_eq!(
            manager.resolve_mode().expect("mode"),
            LinuxAutostartMode::XdgDesktop {
                program: appimage_path.clone(),
            }
        );
        assert!(manager.is_enabled().expect("legacy counts as enabled"));

        manager.set_enabled(true).expect("enable appimage");
        assert!(manager.is_enabled().expect("enabled"));
        assert!(desktop_path.is_file());
        assert!(!legacy_path.exists(), "legacy desktop entry is removed");
        assert!(
            !systemctl.enabled.load(std::sync::atomic::Ordering::SeqCst),
            "competing systemd unit is disabled"
        );

        let content = std::fs::read_to_string(&desktop_path).expect("desktop content");
        assert!(content.contains("[Desktop Entry]"));
        assert!(content.contains("Type=Application"));
        assert!(content.contains("X-GNOME-Autostart-enabled=true"));
        assert!(content.contains("--hidden"));
        assert!(content.contains("My Apps 100%%"));
        assert!(content.contains("Exec=\""));

        manager.set_enabled(false).expect("disable appimage");
        assert!(!manager.is_enabled().expect("disabled"));
        assert!(!desktop_path.exists());
    }

    #[test]
    fn linux_deb_prefers_systemd_unit_and_removes_competing_desktop_files() {
        use linux_autostart::{LinuxAutostartManager, LinuxAutostartMode};
        let dir = tempfile::tempdir().expect("tempdir");
        let autostart_dir = dir.path().join("autostart");
        let desktop_path = autostart_dir.join("tinybots.desktop");
        let legacy_path = autostart_dir.join("tinybot.desktop");
        let unit_path = dir.path().join("tinybots.service");
        std::fs::write(&unit_path, "unit").expect("unit file");
        std::fs::create_dir_all(&autostart_dir).expect("autostart dir");
        std::fs::write(&desktop_path, "old appimage entry").expect("desktop");
        std::fs::write(&legacy_path, "old legacy entry").expect("legacy");

        let systemctl = Arc::new(FakeSystemctl::new(false));
        let manager = LinuxAutostartManager::with_paths(
            &desktop_path,
            &unit_path,
            None,
            "/usr/lib/tinybots/tinybots-node",
            systemctl.clone(),
        );

        assert_eq!(
            manager.resolve_mode().expect("mode"),
            LinuxAutostartMode::SystemdUnit
        );
        // Existing .desktop entry still reports enabled so the switch matches reality.
        assert!(manager.is_enabled().expect("desktop entry counts as enabled"));

        manager.set_enabled(true).expect("enable deb");
        assert!(manager.is_enabled().expect("enabled via systemd"));
        assert!(systemctl.calls().contains(&"enable:tinybots.service".to_string()));
        assert!(!desktop_path.exists(), "competing desktop entry removed");
        assert!(!legacy_path.exists(), "legacy desktop entry removed");

        manager.set_enabled(false).expect("disable deb");
        assert!(!manager.is_enabled().expect("disabled"));
        assert!(systemctl.calls().contains(&"disable:tinybots.service".to_string()));
    }

    #[test]
    fn linux_standalone_without_deb_unit_falls_back_to_xdg_desktop() {
        use linux_autostart::{LinuxAutostartManager, LinuxAutostartMode};
        let dir = tempfile::tempdir().expect("tempdir");
        let desktop_path = dir.path().join("autostart").join("tinybots.desktop");
        let missing_unit = dir.path().join("missing-tinybots.service");
        let program = PathBuf::from("/usr/local/bin/tinybots-node");
        let systemctl = Arc::new(FakeSystemctl::new(false));

        let manager = LinuxAutostartManager::with_paths(
            &desktop_path,
            &missing_unit,
            None,
            &program,
            systemctl.clone(),
        );

        assert_eq!(
            manager.resolve_mode().expect("mode"),
            LinuxAutostartMode::XdgDesktop { program }
        );
        assert!(!manager.is_enabled().expect("off by default"));
        manager.set_enabled(true).expect("enable");
        assert!(manager.is_enabled().expect("enabled"));
        let content = std::fs::read_to_string(&desktop_path).expect("desktop file");
        assert!(content.contains("Exec=/usr/local/bin/tinybots-node --hidden"));
        assert!(content.contains("X-GNOME-Autostart-enabled=true"));
        assert!(
            systemctl.calls().is_empty(),
            "systemctl is never invoked when no systemd unit is installed"
        );

        manager.set_enabled(false).expect("disable");
        assert!(!manager.is_enabled().expect("disabled"));
        assert!(!desktop_path.exists());
    }

    #[test]
    fn linux_nonexistent_appimage_env_falls_back_to_systemd_unit() {
        use linux_autostart::{LinuxAutostartManager, LinuxAutostartMode};
        let dir = tempfile::tempdir().expect("tempdir");
        let desktop_path = dir.path().join("autostart").join("tinybots.desktop");
        let unit_path = dir.path().join("tinybots.service");
        std::fs::write(&unit_path, "unit").expect("unit");

        let manager = LinuxAutostartManager::with_paths(
            &desktop_path,
            &unit_path,
            Some(dir.path().join("does-not-exist.AppImage")),
            "/usr/lib/tinybots/tinybots-node",
            Arc::new(FakeSystemctl::new(false)),
        );
        assert_eq!(
            manager.resolve_mode().expect("mode"),
            LinuxAutostartMode::SystemdUnit
        );
    }
}

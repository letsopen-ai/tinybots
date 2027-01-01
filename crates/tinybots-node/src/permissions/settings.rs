//! Local `settings.toml` schema, fail-closed loader, one-time old-format
//! migration, and the safe writer used only by the local settings window
//! (design v7 §5.2, §9.1; v1-local-permissions 19 December 2026).
//!
//! The loader is intentionally cache-free: every call re-reads the file from
//! disk. A missing, unreadable or unparseable file closes every group. A
//! damaged section closes that group only, unless the blocked places cannot be
//! read: then every group that relies on them closes too. Harmless mistakes
//! are ignored with a note. There is no path from a Hub frame to the writer in this
//! module; the writer exists only for the local settings window.

use std::collections::BTreeSet;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

pub const DEFAULT_CONCURRENCY: usize = 64;
pub const MAX_CONCURRENCY: usize = 64;
/// Current `settings.toml` schema version. Files without `schema_version` (or
/// `< 2`) were written before `DEFAULT_CONCURRENCY` was raised from `1` to `16`
/// and receive a one-time silent migration on load/startup. Version 3 raised
/// the default time limits the same way. Version 4 raised the concurrency
/// default from `16` to `64` and the ceiling from `32` to `64` (an old default
/// of `16` in a version 2 or 3 file becomes `64` once).
pub const SETTINGS_SCHEMA_VERSION: u32 = 4;
pub const DEFAULT_RUN_TIMEOUT_MIN: u32 = 30;
pub const DEFAULT_AGENT_TIMEOUT_MIN: u32 = 120;
/// Defaults written by apps before schema version 3.
const OLD_DEFAULT_RUN_TIMEOUT_MIN: u32 = 10;
const OLD_DEFAULT_AGENT_TIMEOUT_MIN: u32 = 30;

/// Clamps a positive concurrency limit into the supported `[1, MAX_CONCURRENCY]`
/// (`1..=64`) safety range.
pub fn clamp_concurrency(value: usize) -> usize {
    value.clamp(1, MAX_CONCURRENCY)
}

const SETTINGS_FILE_NAME: &str = "settings.toml";
/// Current and pre-rebrand per-user data folder names.
const APP_DIR: &str = "tinybots";
const LEGACY_APP_DIR: &str = "tinyBot";

/// Credential folders that start on the visible deny list. The user can
/// remove any of them in the settings window; only tinybots' own data folder
/// is a fixed rule outside this list. Each platform gets the credential
/// locations that exist there, so every default entry is a valid absolute or
/// `~/` path on that platform.
#[cfg(target_os = "macos")]
pub const DEFAULT_FILES_DENY: &[&str] = &[
    "~/.ssh",
    "~/.codex",
    "~/.claude",
    "~/.claude.json",
    "~/.gemini/antigravity",
    "~/.config/opencode",
    "~/.local/share/opencode",
    "~/.pi/agent",
    "~/.grok",
    "~/.aws",
    "~/.gnupg",
    "~/.kube",
    "~/.docker",
    "~/.config/gh",
    "~/.config/gcloud",
    "~/.config/op",
    "~/Library/Keychains",
    "~/Library/Application Support/1Password",
    "/Library/Keychains",
    "/etc/ssh",
];

#[cfg(windows)]
pub const DEFAULT_FILES_DENY: &[&str] = &[
    "~/.ssh",
    "~/.codex",
    "~/.claude",
    "~/.claude.json",
    "~/.gemini/antigravity",
    "~/.config/opencode",
    "~/.pi/agent",
    "~/.grok",
    "~/.aws",
    "~/.azure",
    "~/.kube",
    "~/.docker",
    "~/AppData/Roaming/GitHub CLI",
    "~/AppData/Roaming/gcloud",
    "~/AppData/Roaming/gnupg",
    "~/AppData/Local/1Password",
    "~/AppData/Roaming/1Password",
    "~/AppData/Local/Microsoft/Vault",
    "~/AppData/Roaming/Microsoft/Credentials",
];

#[cfg(all(unix, not(target_os = "macos")))]
pub const DEFAULT_FILES_DENY: &[&str] = &[
    "~/.ssh",
    "~/.codex",
    "~/.claude",
    "~/.claude.json",
    "~/.gemini/antigravity",
    "~/.config/opencode",
    "~/.local/share/opencode",
    "~/.pi/agent",
    "~/.grok",
    "~/.aws",
    "~/.gnupg",
    "~/.kube",
    "~/.docker",
    "~/.config/gh",
    "~/.config/gcloud",
    "~/.config/op",
    "~/.local/share/keyrings",
    "/etc/ssh",
];

#[cfg(not(any(unix, windows)))]
pub const DEFAULT_FILES_DENY: &[&str] = &["~/.ssh", "~/.aws"];

/// Top-level `settings.toml`. Unknown keys and wrong types are rejected by
/// serde so the fail-closed loader can close every group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Settings {
    pub schema_version: u32,
    pub limits: LimitsSettings,
    pub screen: ScreenSettings,
    pub files: FilesSettings,
    pub commands: CommandsSettings,
    pub agents: AgentsSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            limits: LimitsSettings::default(),
            screen: ScreenSettings::default(),
            files: FilesSettings::default(),
            commands: CommandsSettings::default(),
            agents: AgentsSettings::default(),
        }
    }
}

impl Settings {
    /// Safe baseline when a settings file is missing, unreadable or invalid:
    /// every group is off.
    pub fn all_off() -> Self {
        Self {
            schema_version: SETTINGS_SCHEMA_VERSION,
            limits: LimitsSettings::default(),
            screen: ScreenSettings { enabled: false },
            files: FilesSettings {
                enabled: false,
                deny: Vec::new(),
            },
            commands: CommandsSettings {
                enabled: false,
                deny: Vec::new(),
                timeout_min: DEFAULT_RUN_TIMEOUT_MIN,
            },
            agents: AgentsSettings::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct LimitsSettings {
    pub concurrency: usize,
}

impl Default for LimitsSettings {
    fn default() -> Self {
        Self {
            concurrency: DEFAULT_CONCURRENCY,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct ScreenSettings {
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct FilesSettings {
    pub enabled: bool,
    pub deny: Vec<String>,
}

impl Default for FilesSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            deny: DEFAULT_FILES_DENY
                .iter()
                .map(|path| (*path).to_string())
                .collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct CommandsSettings {
    pub enabled: bool,
    pub deny: Vec<String>,
    pub timeout_min: u32,
}

impl Default for CommandsSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            deny: Vec::new(),
            timeout_min: DEFAULT_RUN_TIMEOUT_MIN,
        }
    }
}

/// How a local agent call runs on this computer. Defaults to the legacy
/// one-shot CLI so upgrading never changes behaviour silently.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AgentRuntimeSetting {
    /// One-shot headless CLI subprocess (the existing behaviour).
    Cli,
    /// ACP when a local entrypoint and the Hub support it, otherwise legacy.
    #[default]
    Auto,
    /// ACP stdio session; an unavailable entrypoint is an error, never a
    /// silent fallback.
    Acp,
}

/// Machine-local approval policy for ACP permission requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AgentApprovalSetting {
    /// Answer permission requests locally: allow once, never allow always.
    #[default]
    Auto,
    /// Ask the owner through the Hub; deny when unavailable or timed out.
    Ask,
    /// Refuse agent runs outright.
    Deny,
}

/// Default local approval timeout in minutes.
pub const DEFAULT_APPROVAL_TIMEOUT_MIN: u32 = 10;

fn is_default_runtime(value: &AgentRuntimeSetting) -> bool {
    *value == AgentRuntimeSetting::Auto
}

fn is_default_approval(value: &AgentApprovalSetting) -> bool {
    *value == AgentApprovalSetting::Auto
}

fn is_default_approval_timeout(value: &u32) -> bool {
    *value == DEFAULT_APPROVAL_TIMEOUT_MIN
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct AgentsSettings {
    pub codex: bool,
    pub claude: bool,
    pub antigravity: bool,
    pub opencode: bool,
    pub pi: bool,
    pub grok: bool,
    /// Local agents load the owner's own config, MCP servers and skills.
    /// Left out of the file while on, so older apps still read the file.
    #[serde(skip_serializing_if = "is_true")]
    pub use_own_setup: bool,
    pub timeout_min: u32,
    /// Auto (ACP when available and the Hub supports it, else legacy), ACP, or
    /// CLI. The default Auto is omitted from the file so older apps can read it.
    #[serde(skip_serializing_if = "is_default_runtime")]
    pub runtime: AgentRuntimeSetting,
    #[serde(skip_serializing_if = "is_default_approval")]
    pub approval: AgentApprovalSetting,
    #[serde(skip_serializing_if = "is_default_approval_timeout")]
    pub approval_timeout_min: u32,
}

fn is_true(value: &bool) -> bool {
    *value
}

impl Default for AgentsSettings {
    fn default() -> Self {
        Self {
            codex: false,
            claude: false,
            antigravity: false,
            opencode: false,
            pi: false,
            grok: false,
            use_own_setup: true,
            timeout_min: DEFAULT_AGENT_TIMEOUT_MIN,
            runtime: AgentRuntimeSetting::Auto,
            approval: AgentApprovalSetting::Auto,
            approval_timeout_min: DEFAULT_APPROVAL_TIMEOUT_MIN,
        }
    }
}

/// Plain-language status for the settings window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsStatus {
    pub valid: bool,
    pub reason: Option<String>,
}

/// Result of a fail-closed settings read. `settings` is always safe to use:
/// the parsed file with damaged groups off, or `Settings::all_off()`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsState {
    pub settings: Settings,
    /// False when the whole file is unusable and everything is off.
    pub valid: bool,
    /// True when the file is usable but a damaged section turned a group off.
    pub damaged: bool,
    /// What is wrong, in plain words. Also set for ignored, harmless mistakes.
    pub reason: Option<String>,
}

impl SettingsState {
    pub fn closed(reason: impl Into<String>) -> Self {
        Self {
            settings: Settings::all_off(),
            valid: false,
            damaged: false,
            reason: Some(reason.into()),
        }
    }

    pub fn status(&self) -> SettingsStatus {
        SettingsStatus {
            valid: self.valid,
            reason: self.reason.clone(),
        }
    }
}

/// Full load result, including a one-time notice when an old-format file was
/// backed up and converted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettingsLoad {
    pub state: SettingsState,
    pub notice: Option<String>,
}

/// Returns the standard per-OS config path for `settings.toml`.
///
/// This does not create or read anything; tests and the window can inject a
/// different path through `EngineOptions::settings_path`.
pub fn default_settings_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let current = path_from_home(
            &["Library", "Application Support", APP_DIR],
            SETTINGS_FILE_NAME,
        )?;
        let legacy = path_from_home(
            &["Library", "Application Support", LEGACY_APP_DIR],
            SETTINGS_FILE_NAME,
        )?;
        Some(prefer_existing_settings(current, legacy))
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            let base = PathBuf::from(appdata);
            return Some(prefer_existing_settings(
                base.join(APP_DIR).join(SETTINGS_FILE_NAME),
                base.join(LEGACY_APP_DIR).join(SETTINGS_FILE_NAME),
            ));
        }
        let current = path_from_home(&["AppData", "Roaming", APP_DIR], SETTINGS_FILE_NAME)?;
        let legacy = path_from_home(&["AppData", "Roaming", LEGACY_APP_DIR], SETTINGS_FILE_NAME)?;
        Some(prefer_existing_settings(current, legacy))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|xdg| !xdg.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|value| !value.is_empty())
                    .map(|home| PathBuf::from(home).join(".config"))
            })?;
        Some(prefer_existing_settings(
            base.join(APP_DIR).join(SETTINGS_FILE_NAME),
            base.join(LEGACY_APP_DIR).join(SETTINGS_FILE_NAME),
        ))
    }
}

/// Keeps an upgraded installation in its existing pre-rebrand data folder in
/// place, so settings, audit log, pause marker and key fallback stay together.
/// Nothing is moved or copied; a new installation always uses `APP_DIR`.
fn prefer_existing_settings(current: PathBuf, legacy: PathBuf) -> PathBuf {
    if data_dir_has_files(&current) {
        current
    } else if data_dir_has_files(&legacy) {
        legacy
    } else {
        current
    }
}

/// Any of these files means the folder belongs to an existing installation.
/// Checking more than `settings.toml` keeps a paired computer paired when the
/// owner deleted only the settings file before upgrading.
fn data_dir_has_files(settings_path: &Path) -> bool {
    if settings_path.is_file() {
        return true;
    }
    let Some(dir) = settings_path.parent() else {
        return false;
    };
    [
        "credentials.json",
        "node.key",
        "audit.jsonl",
        "provider-errors.jsonl",
        "paused",
    ]
    .iter()
    .any(|name| dir.join(name).exists())
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn path_from_home(segments: &[&str], file_name: &str) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    let mut path = PathBuf::from(home);
    for segment in segments {
        path.push(segment);
    }
    path.push(file_name);
    Some(path)
}

/// A usable settings file. Damaged groups are already off in `settings`.
struct ParsedSettings {
    settings: Settings,
    /// Damaged sections and the groups they turned off.
    damage: Vec<String>,
    /// Harmless mistakes that were ignored.
    notes: Vec<String>,
}

impl ParsedSettings {
    fn is_clean(&self) -> bool {
        self.damage.is_empty() && self.notes.is_empty()
    }

    fn into_state(self) -> SettingsState {
        let damaged = !self.damage.is_empty();
        let messages: Vec<String> = self.damage.into_iter().chain(self.notes).collect();
        SettingsState {
            settings: self.settings,
            valid: true,
            damaged,
            reason: (!messages.is_empty()).then(|| messages.join(" ")),
        }
    }
}

fn section<T: serde::de::DeserializeOwned + Default>(
    table: &toml::Table,
    name: &str,
) -> Result<T, String> {
    match table.get(name) {
        None => Ok(T::default()),
        Some(value) => value
            .clone()
            .try_into()
            .map_err(|err: toml::de::Error| err.message().to_string()),
    }
}

/// Removes repeated entries, keeping the first of each.
fn remove_repeats(entries: &mut Vec<String>) -> bool {
    let before = entries.len();
    let mut seen = BTreeSet::new();
    entries.retain(|entry| seen.insert(entry.clone()));
    entries.len() != before
}

/// Reads a new-format settings document. Only an unusable document is an
/// error; a damaged section turns off its own group.
fn read_settings(input: &str) -> Result<ParsedSettings, String> {
    let table: toml::Table =
        toml::from_str(input).map_err(|err| format!("settings file is invalid: {err}"))?;
    let schema_version = match table.get("schema_version") {
        None => SETTINGS_SCHEMA_VERSION,
        Some(value) => value
            .as_integer()
            .and_then(|version| u32::try_from(version).ok())
            .filter(|version| *version >= 1)
            .ok_or_else(|| {
                "settings file is invalid: schema_version must be at least 1".to_string()
            })?,
    };
    let mut damage = Vec::new();
    let mut notes = Vec::new();

    for key in table.keys() {
        if ![
            "schema_version",
            "limits",
            "screen",
            "files",
            "commands",
            "agents",
        ]
        .contains(&key.as_str())
        {
            notes.push(format!("Ignored unknown setting {key:?}."));
        }
    }

    let mut limits = LimitsSettings::default();
    match table.get("limits") {
        None => {}
        Some(toml::Value::Table(values)) => {
            for (key, value) in values {
                if key != "concurrency" {
                    notes.push(format!("Ignored unknown setting \"limits.{key}\"."));
                    continue;
                }
                match value.as_integer().and_then(|n| usize::try_from(n).ok()) {
                    Some(n) if n >= 1 => limits.concurrency = clamp_concurrency(n),
                    _ => notes.push(format!(
                        "limits.concurrency is not a whole number above 0, so {DEFAULT_CONCURRENCY} is used."
                    )),
                }
            }
        }
        Some(_) => {
            notes.push("Ignored the limits section because it is not a section.".to_string())
        }
    }

    let screen = section::<ScreenSettings>(&table, "screen").unwrap_or_else(|reason| {
        damage.push(format!("Screen is off: its section is damaged ({reason})."));
        ScreenSettings { enabled: false }
    });

    let mut commands = section::<CommandsSettings>(&table, "commands")
        .and_then(|commands| validate_commands(&commands).map(|()| commands))
        .unwrap_or_else(|reason| {
            damage.push(format!(
                "Commands are off: the section is damaged ({reason})."
            ));
            CommandsSettings {
                enabled: false,
                ..CommandsSettings::default()
            }
        });
    if remove_repeats(&mut commands.deny) {
        notes.push("Ignored repeated blocked commands.".to_string());
    }

    let mut agents = section::<AgentsSettings>(&table, "agents")
        .and_then(|agents| validate_agents(&agents).map(|()| agents))
        .unwrap_or_else(|reason| {
            damage.push(format!(
                "AI Agents are off: the section is damaged ({reason})."
            ));
            AgentsSettings::default()
        });

    let mut files = match section::<FilesSettings>(&table, "files")
        .and_then(|files| validate_files(&files).map(|()| files))
    {
        Ok(files) => files,
        Err(reason) => {
            damage.push(format!("Files are off: the section is damaged ({reason})."));
            let deny = readable_deny_list(table.get("files"));
            if deny.is_none() {
                // Commands and agents check the same list, so without it they
                // could open a place the owner blocked.
                commands.enabled = false;
                agents = AgentsSettings {
                    use_own_setup: agents.use_own_setup,
                    timeout_min: agents.timeout_min,
                    ..AgentsSettings::default()
                };
                damage.push(
                    "Commands and AI Agents are off too, because the blocked places could not be read."
                        .to_string(),
                );
            }
            FilesSettings {
                enabled: false,
                deny: deny.unwrap_or_else(|| FilesSettings::default().deny),
            }
        }
    };
    if remove_repeats(&mut files.deny) {
        notes.push("Ignored repeated blocked places.".to_string());
    }

    Ok(ParsedSettings {
        settings: Settings {
            schema_version,
            limits,
            screen,
            files,
            commands,
            agents,
        },
        damage,
        notes,
    })
}

/// The blocked places of a damaged Files section, only if every entry is
/// present and usable. A missing list is unknown, not empty.
fn readable_deny_list(files: Option<&toml::Value>) -> Option<Vec<String>> {
    files?
        .get("deny")?
        .as_array()?
        .iter()
        .map(|entry| {
            let entry = entry.as_str()?;
            validate_denied_folder_path(entry).ok()?;
            Some(entry.to_string())
        })
        .collect()
}

/// Parses a complete, undamaged settings document.
pub fn parse_settings(input: &str) -> Result<Settings, String> {
    let parsed = read_settings(input)?;
    if parsed.damage.is_empty() {
        Ok(parsed.settings)
    } else {
        Err(format!(
            "settings file is invalid: {}",
            parsed.damage.join(" ")
        ))
    }
}

/// Raises time limits that still have the old default. Before version 3 the
/// app had no control for them, so an old default is not the owner's choice.
/// Only called for version < 3 files; version 3 already wrote the new defaults
/// as real choices.
fn raise_old_default_timeouts(settings: &mut Settings) {
    if settings.commands.timeout_min == OLD_DEFAULT_RUN_TIMEOUT_MIN {
        settings.commands.timeout_min = DEFAULT_RUN_TIMEOUT_MIN;
    }
    if settings.agents.timeout_min == OLD_DEFAULT_AGENT_TIMEOUT_MIN {
        settings.agents.timeout_min = DEFAULT_AGENT_TIMEOUT_MIN;
    }
}

enum Classified {
    New(Result<ParsedSettings, String>),
    /// Pre-schema_version (or older `schema_version < SETTINGS_SCHEMA_VERSION`)
    /// settings file needing a one-time silent in-place upgrade.
    NeedsSchemaMigration(ParsedSettings),
    Legacy(Result<Settings, String>),
}

fn classify_settings(raw: &str) -> Classified {
    let Ok(table) = toml::from_str::<toml::Table>(raw) else {
        return Classified::New(read_settings(raw));
    };
    if table.contains_key("folders") || table.contains_key("run") {
        return Classified::Legacy(parse_legacy_settings(raw));
    }
    let version = table
        .get("schema_version")
        .map_or(1, |value| value.as_integer().unwrap_or(0));
    match read_settings(raw) {
        Ok(mut parsed) if version < i64::from(SETTINGS_SCHEMA_VERSION) => {
            let settings = &mut parsed.settings;
            if version < 2 && settings.limits.concurrency == 1 {
                settings.limits.concurrency = DEFAULT_CONCURRENCY;
            } else if version >= 2 && settings.limits.concurrency == 16 {
                // Versions 2 and 3 defaulted concurrency to 16.
                settings.limits.concurrency = DEFAULT_CONCURRENCY;
            }
            if version < 3 {
                raise_old_default_timeouts(settings);
            }
            settings.schema_version = SETTINGS_SCHEMA_VERSION;
            Classified::NeedsSchemaMigration(parsed)
        }
        result => Classified::New(result),
    }
}

/// The old v1 schema, parsed only to convert it once.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
struct LegacySettings {
    limits: LimitsSettings,
    screen: ScreenSettings,
    folders: Vec<LegacyFolder>,
    run: LegacyRun,
    agents: AgentsSettings,
}

impl Default for LegacySettings {
    fn default() -> Self {
        Self {
            limits: LimitsSettings::default(),
            screen: ScreenSettings::default(),
            folders: Vec::new(),
            run: LegacyRun::default(),
            agents: AgentsSettings::default(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyFolder {
    #[allow(dead_code)]
    alias: String,
    #[allow(dead_code)]
    path: String,
    #[allow(dead_code)]
    mode: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
struct LegacyRun {
    #[allow(dead_code)]
    enabled: bool,
    #[allow(dead_code)]
    allow: Vec<String>,
    timeout_min: u32,
}

impl Default for LegacyRun {
    fn default() -> Self {
        Self {
            enabled: false,
            allow: Vec::new(),
            timeout_min: DEFAULT_RUN_TIMEOUT_MIN,
        }
    }
}

fn parse_legacy_settings(raw: &str) -> Result<Settings, String> {
    let legacy: LegacySettings =
        toml::from_str(raw).map_err(|err| format!("settings file is invalid: {err}"))?;
    if legacy.limits.concurrency == 0 {
        return Err("settings file is invalid: limits.concurrency must be at least 1".to_string());
    }
    if legacy.run.timeout_min == 0 {
        return Err("settings file is invalid: run.timeout_min must be at least 1".to_string());
    }
    if legacy.agents.timeout_min == 0 {
        return Err("settings file is invalid: agents.timeout_min must be at least 1".to_string());
    }
    let concurrency = if legacy.limits.concurrency == 1 {
        DEFAULT_CONCURRENCY
    } else {
        clamp_concurrency(legacy.limits.concurrency)
    };
    let mut settings = Settings {
        schema_version: SETTINGS_SCHEMA_VERSION,
        limits: LimitsSettings { concurrency },
        screen: legacy.screen,
        files: FilesSettings::default(),
        commands: CommandsSettings {
            enabled: true,
            deny: Vec::new(),
            timeout_min: legacy.run.timeout_min,
        },
        agents: legacy.agents,
    };
    raise_old_default_timeouts(&mut settings);
    Ok(settings)
}

/// Reads and parses `path` fail-closed, migrating an old-format file once.
/// A missing, unreadable or unparseable file closes everything; a damaged
/// section closes its own group.
pub fn load_settings_full(path: &Path) -> SettingsLoad {
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return SettingsLoad {
                state: SettingsState::closed("settings file not found; all groups are off"),
                notice: None,
            };
        }
        Err(err) => {
            return SettingsLoad {
                state: SettingsState::closed(format!(
                    "settings file could not be read: {err}; all groups are off"
                )),
                notice: None,
            };
        }
    };

    match classify_settings(&raw) {
        Classified::New(Ok(parsed)) => SettingsLoad {
            state: parsed.into_state(),
            notice: None,
        },
        Classified::New(Err(reason)) | Classified::Legacy(Err(reason)) => SettingsLoad {
            state: SettingsState::closed(format!("{reason}; all groups are off")),
            notice: None,
        },
        Classified::NeedsSchemaMigration(_) => migrate_schema_locked(path),
        Classified::Legacy(Ok(_)) => migrate_legacy_locked(path),
    }
}

static MIGRATION_LOCK: Mutex<()> = Mutex::new(());

fn migrate_schema_locked(path: &Path) -> SettingsLoad {
    let _guard = match MIGRATION_LOCK.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return SettingsLoad {
                state: SettingsState::closed("settings file not found; all groups are off"),
                notice: None,
            };
        }
        Err(err) => {
            return SettingsLoad {
                state: SettingsState::closed(format!(
                    "settings file could not be read: {err}; all groups are off"
                )),
                notice: None,
            };
        }
    };
    match classify_settings(&raw) {
        Classified::New(Ok(parsed)) => SettingsLoad {
            state: parsed.into_state(),
            notice: None,
        },
        Classified::New(Err(reason)) | Classified::Legacy(Err(reason)) => SettingsLoad {
            state: SettingsState::closed(format!("{reason}; all groups are off")),
            notice: None,
        },
        Classified::NeedsSchemaMigration(migrated) => {
            // Best-effort persistence: even on a read-only config folder, a
            // valid settings file stays usable with the upgraded defaults. A
            // file with mistakes is never rewritten without the owner.
            if migrated.is_clean() {
                let _ = write_settings_atomic(path, &migrated.settings);
            }
            SettingsLoad {
                state: migrated.into_state(),
                notice: None,
            }
        }
        Classified::Legacy(Ok(_)) => {
            drop(_guard);
            migrate_legacy_locked(path)
        }
    }
}

fn migrate_legacy_locked(path: &Path) -> SettingsLoad {
    let _guard = match MIGRATION_LOCK.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return SettingsLoad {
                state: SettingsState::closed("settings file not found; all groups are off"),
                notice: None,
            };
        }
        Err(err) => {
            return SettingsLoad {
                state: SettingsState::closed(format!(
                    "settings file could not be read: {err}; all groups are off"
                )),
                notice: None,
            };
        }
    };
    match classify_settings(&raw) {
        Classified::New(Ok(parsed)) | Classified::NeedsSchemaMigration(parsed) => SettingsLoad {
            state: parsed.into_state(),
            notice: None,
        },
        Classified::New(Err(reason)) | Classified::Legacy(Err(reason)) => SettingsLoad {
            state: SettingsState::closed(format!("{reason}; all groups are off")),
            notice: None,
        },
        Classified::Legacy(Ok(converted)) => {
            let backup_name = match write_backup(path, raw.as_bytes()) {
                Ok(name) => name,
                Err(reason) => {
                    return SettingsLoad {
                        state: SettingsState::closed(format!(
                            "could not back up old settings.toml: {reason}; all groups are off"
                        )),
                        notice: None,
                    };
                }
            };
            if let Err(err) = write_settings_atomic(path, &converted) {
                return SettingsLoad {
                    state: SettingsState::closed(format!(
                        "could not convert old settings.toml: {err}; all groups are off"
                    )),
                    notice: None,
                };
            }
            let notice = format!(
                "Bots can now use all files and commands on this computer except the ones listed below. Your old folder and command lists no longer apply. A copy was saved as {backup_name}."
            );
            SettingsLoad {
                state: SettingsState {
                    settings: converted,
                    valid: true,
                    damaged: false,
                    reason: None,
                },
                notice: Some(notice),
            }
        }
    }
}

fn write_backup(path: &Path, bytes: &[u8]) -> Result<String, String> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "settings path has no file name".to_string())?;
    for suffix in 1..1000 {
        let candidate_name = if suffix == 1 {
            format!("{file_name}.v1.bak")
        } else {
            format!("{file_name}.v1-{suffix}.bak")
        };
        let candidate = parent.join(&candidate_name);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&candidate) {
            Ok(mut file) => {
                file.write_all(bytes)
                    .and_then(|_| file.flush())
                    .and_then(|_| file.sync_all())
                    .map_err(|err| err.to_string())?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
                }
                return Ok(candidate_name);
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.to_string()),
        }
    }
    Err("too many existing backup files".to_string())
}

/// Reads and parses `path` fail-closed (migrating an old file if needed).
pub fn load_settings(path: &Path) -> SettingsState {
    load_settings_full(path).state
}

/// Fresh-install startup: writes the default `settings.toml` when it does not
/// exist yet, or converts an old-format file once. Returns the one-time
/// conversion notice when a file was migrated.
pub fn ensure_settings_at_startup(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(load_settings_full(path).notice),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            write_settings_atomic(path, &Settings::default()).map_err(|err| err.to_string())?;
            Ok(None)
        }
        Err(_) => Ok(None),
    }
}

fn validate_files(files: &FilesSettings) -> Result<(), String> {
    for (index, folder) in files.deny.iter().enumerate() {
        validate_denied_folder_path(folder)
            .map_err(|reason| format!("files.deny[{index}] {reason}"))?;
    }
    Ok(())
}

fn validate_commands(commands: &CommandsSettings) -> Result<(), String> {
    if commands.timeout_min == 0 {
        return Err("commands.timeout_min must be at least 1".to_string());
    }
    for command in &commands.deny {
        validate_denied_command_entry(command)
            .map_err(|reason| format!("commands.deny entry {command:?} {reason}"))?;
    }
    Ok(())
}

fn validate_agents(agents: &AgentsSettings) -> Result<(), String> {
    if agents.timeout_min == 0 {
        return Err("agents.timeout_min must be at least 1".to_string());
    }
    Ok(())
}

/// Strict check used before writing: the app never saves a file it would have
/// to complain about later.
pub fn validate_settings(settings: &Settings) -> Result<(), String> {
    let check = || -> Result<(), String> {
        if settings.schema_version == 0 {
            return Err("schema_version must be at least 1".to_string());
        }
        if settings.limits.concurrency == 0 {
            return Err("limits.concurrency must be at least 1".to_string());
        }
        validate_commands(&settings.commands)?;
        validate_agents(&settings.agents)?;
        validate_files(&settings.files)?;
        if remove_repeats(&mut settings.files.deny.clone()) {
            return Err("a denied folder is listed twice".to_string());
        }
        if remove_repeats(&mut settings.commands.deny.clone()) {
            return Err("a denied command is listed twice".to_string());
        }
        Ok(())
    };
    check().map_err(|reason| format!("settings file is invalid: {reason}"))
}

pub fn validate_denied_folder_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.trim() != path {
        return Err("must be a non-empty path without outer whitespace".to_string());
    }
    if path.contains('\0') || path.chars().any(char::is_control) {
        return Err("must not contain control characters".to_string());
    }
    let tilde = path == "~" || path.starts_with("~/") || path.starts_with("~\\");
    if !tilde && !Path::new(path).is_absolute() {
        return Err("must be an absolute path or start with ~/".to_string());
    }
    Ok(())
}

pub fn validate_denied_command_entry(entry: &str) -> Result<(), String> {
    if entry.is_empty() || entry.trim() != entry {
        return Err("must be a non-empty name without outer whitespace".to_string());
    }
    let path_like = entry == "~"
        || entry.starts_with("~/")
        || entry.starts_with("~\\")
        || Path::new(entry).is_absolute();
    if path_like {
        validate_denied_folder_path(entry)
    } else {
        validate_command_name(entry)
    }
}

/// Shell/path characters that must never appear in a plain command name.
/// Arguments are separate argv elements and are never interpreted by a shell.
pub fn is_shell_metachar(ch: char) -> bool {
    matches!(
        ch,
        ';' | '&'
            | '|'
            | '$'
            | '`'
            | '<'
            | '>'
            | '('
            | ')'
            | '{'
            | '}'
            | '['
            | ']'
            | '*'
            | '?'
            | '!'
            | '\''
            | '"'
            | '#'
            | '~'
            | '%'
            | '\0'
            | '\n'
            | '\r'
    )
}

/// A plain command name (not a path) must not contain whitespace, path
/// separators or shell metacharacters.
pub fn validate_command_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("command name is empty".to_string());
    }
    if name.trim() != name || name.chars().any(char::is_whitespace) {
        return Err("command name contains whitespace".to_string());
    }
    if name.contains('/') || name.contains('\\') {
        return Err("command name must not contain path separators".to_string());
    }
    if name.chars().any(char::is_control) || name.chars().any(is_shell_metachar) {
        return Err("command name contains shell metacharacters".to_string());
    }
    Ok(())
}

/// Error returned by the local settings writer.
#[derive(Debug)]
pub enum SettingsWriteError {
    Invalid(String),
    Serialize(String),
    Io(io::Error),
}

impl fmt::Display for SettingsWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(reason) => write!(f, "refusing to write invalid settings: {reason}"),
            Self::Serialize(reason) => write!(f, "could not serialize settings: {reason}"),
            Self::Io(err) => write!(f, "could not write settings: {err}"),
        }
    }
}

impl std::error::Error for SettingsWriteError {}

impl From<io::Error> for SettingsWriteError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Atomically replaces `path` with `settings`, creating the file with mode
/// `0600` on Unix.
///
/// This is the settings window's writer. No Hub frame or `LocalPolicy` method
/// calls it; the permission engine only ever reads.
pub fn write_settings_atomic(path: &Path, settings: &Settings) -> Result<(), SettingsWriteError> {
    validate_settings(settings).map_err(SettingsWriteError::Invalid)?;
    let serialized = toml::to_string_pretty(settings)
        .map_err(|err| SettingsWriteError::Serialize(err.to_string()))?;

    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            SettingsWriteError::Invalid("settings path has no parent directory".to_string())
        })?;
    fs::create_dir_all(parent)?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| SettingsWriteError::Invalid("settings path has no file name".to_string()))?;
    let nonce = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(".{file_name}.tmp-{}-{nonce}", std::process::id());
    let temp_path = parent.join(temp_name);

    let write_result = (|| -> Result<(), SettingsWriteError> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp_path)?;
        file.write_all(serialized.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        drop(file);
        fs::rename(&temp_path, path)?;
        #[cfg(unix)]
        {
            if let Ok(dir) = fs::File::open(parent) {
                let _ = dir.sync_all();
            }
        }
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_upgraded_install_keeps_using_its_existing_settings_folder() {
        let dir = tempfile::tempdir().expect("tempdir");
        let current = dir.path().join("tinybots").join("settings.toml");
        let legacy = dir.path().join("tinyBot").join("settings.toml");
        fs::create_dir_all(legacy.parent().expect("parent")).expect("dir");
        fs::write(&legacy, "legacy").expect("legacy settings");

        assert_eq!(
            prefer_existing_settings(current.clone(), legacy.clone()),
            legacy.clone(),
            "existing settings keep the old folder in place"
        );
        fs::create_dir_all(current.parent().expect("parent")).expect("dir");
        fs::write(&current, "current").expect("current settings");
        assert_eq!(
            prefer_existing_settings(current.clone(), legacy),
            current,
            "a current settings file always wins"
        );
    }

    #[test]
    fn a_fresh_install_uses_the_new_settings_folder() {
        let dir = tempfile::tempdir().expect("tempdir");
        let current = dir.path().join("tinybots").join("settings.toml");
        let legacy = dir.path().join("tinyBot").join("settings.toml");
        assert_eq!(prefer_existing_settings(current.clone(), legacy), current);
    }

    #[test]
    fn legacy_credentials_or_key_fallback_also_keep_the_old_folder() {
        for name in ["credentials.json", "node.key"] {
            let dir = tempfile::tempdir().expect("tempdir");
            let current = dir.path().join("tinybots").join("settings.toml");
            let legacy = dir.path().join("tinyBot").join("settings.toml");
            fs::create_dir_all(legacy.parent().expect("parent")).expect("dir");
            fs::write(legacy.parent().expect("parent").join(name), "old").expect("legacy file");
            assert_eq!(
                prefer_existing_settings(current.clone(), legacy.clone()),
                legacy,
                "{name} in the old folder must keep the pairing"
            );
        }
    }

    #[test]
    fn fresh_install_gets_default_concurrency_64_and_current_schema_version() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.toml");
        assert_eq!(ensure_settings_at_startup(&path).expect("ensure"), None);
        let loaded = load_settings_full(&path);
        assert!(loaded.state.valid, "{:?}", loaded.state.reason);
        assert_eq!(loaded.notice, None);
        assert_eq!(
            loaded.state.settings.schema_version,
            SETTINGS_SCHEMA_VERSION
        );
        assert_eq!(SETTINGS_SCHEMA_VERSION, 4);
        assert_eq!(
            loaded.state.settings.limits.concurrency,
            DEFAULT_CONCURRENCY
        );
        assert_eq!(DEFAULT_CONCURRENCY, 64);
        assert_eq!(MAX_CONCURRENCY, 64);
    }

    #[test]
    fn pre_migration_concurrency_1_upgrades_once_and_preserves_post_migration_choices() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.toml");
        // Pre-migration file written by an older tinybots version (no schema_version).
        let legacy_default = r#"[limits]
concurrency = 1

[screen]
enabled = false

[files]
enabled = true
deny = ["~/.ssh"]

[commands]
enabled = true
deny = []
timeout_min = 10

[agents]
codex = true
claude = false
antigravity = false
opencode = false
pi = false
timeout_min = 30
"#;
        fs::write(&path, legacy_default).expect("write legacy settings");

        // First load/startup migrates untouched concurrency=1 -> 64 once without a banner or backup.
        assert_eq!(ensure_settings_at_startup(&path).expect("ensure"), None);
        assert!(!dir.path().join("settings.toml.v1.bak").exists());
        let first = load_settings_full(&path);
        assert!(first.state.valid, "{:?}", first.state.reason);
        assert_eq!(first.notice, None);
        assert_eq!(first.state.settings.schema_version, SETTINGS_SCHEMA_VERSION);
        assert_eq!(first.state.settings.limits.concurrency, DEFAULT_CONCURRENCY);
        assert!(first.state.settings.agents.codex);

        let persisted = fs::read_to_string(&path).expect("read migrated settings");
        assert!(
            persisted.contains(&format!("schema_version = {SETTINGS_SCHEMA_VERSION}")),
            "expected schema_version on disk: {persisted}"
        );
        assert!(
            persisted.contains(&format!("concurrency = {DEFAULT_CONCURRENCY}")),
            "expected upgraded concurrency on disk: {persisted}"
        );

        // Post-migration explicit choice of concurrency = 1 is preserved.
        let mut explicit_one = first.state.settings.clone();
        explicit_one.limits.concurrency = 1;
        write_settings_atomic(&path, &explicit_one).expect("write explicit 1");
        let reloaded_one = load_settings(&path);
        assert!(reloaded_one.valid, "{:?}", reloaded_one.reason);
        assert_eq!(reloaded_one.settings.limits.concurrency, 1);

        // Post-migration explicit choice of concurrency = 4 is preserved.
        let mut explicit_four = first.state.settings.clone();
        explicit_four.limits.concurrency = 4;
        write_settings_atomic(&path, &explicit_four).expect("write explicit 4");
        let reloaded_four = load_settings(&path);
        assert!(reloaded_four.valid, "{:?}", reloaded_four.reason);
        assert_eq!(reloaded_four.settings.limits.concurrency, 4);

        // Post-migration explicit choice of the old default 16 is preserved.
        let mut explicit_sixteen = first.state.settings.clone();
        explicit_sixteen.limits.concurrency = 16;
        write_settings_atomic(&path, &explicit_sixteen).expect("write explicit 16");
        let reloaded_sixteen = load_settings(&path);
        assert!(reloaded_sixteen.valid, "{:?}", reloaded_sixteen.reason);
        assert_eq!(reloaded_sixteen.settings.limits.concurrency, 16);
    }

    #[test]
    fn v3_old_default_concurrency_16_upgrades_once_without_rewriting_timeouts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.toml");
        fs::write(
            &path,
            "schema_version = 3\n[limits]\nconcurrency = 16\n[commands]\ntimeout_min = 10\n[agents]\ntimeout_min = 30\n",
        )
        .expect("write v3 settings");
        let first = load_settings_full(&path);
        assert!(first.state.valid, "{:?}", first.state.reason);
        assert_eq!(first.notice, None);
        assert_eq!(first.state.settings.schema_version, SETTINGS_SCHEMA_VERSION);
        assert_eq!(first.state.settings.limits.concurrency, DEFAULT_CONCURRENCY);
        assert_eq!(first.state.settings.limits.concurrency, 64);
        // Version 3 already wrote 30/120 defaults, so its explicit 10/30 are choices.
        assert_eq!(first.state.settings.commands.timeout_min, 10);
        assert_eq!(first.state.settings.agents.timeout_min, 30);

        let persisted = fs::read_to_string(&path).expect("read migrated settings");
        assert!(persisted.contains("schema_version = 4"), "{persisted}");
        assert!(persisted.contains("concurrency = 64"), "{persisted}");
        assert!(persisted.contains("timeout_min = 10"), "{persisted}");
        assert!(persisted.contains("timeout_min = 30"), "{persisted}");

        // Explicit 16/10/30 chosen after migration stay as written.
        let reloaded = load_settings(&path);
        assert!(reloaded.valid, "{:?}", reloaded.reason);
        assert_eq!(reloaded.settings.limits.concurrency, 64);
        assert_eq!(reloaded.settings.commands.timeout_min, 10);
        assert_eq!(reloaded.settings.agents.timeout_min, 30);

        let mut explicit = reloaded.settings.clone();
        explicit.limits.concurrency = 16;
        write_settings_atomic(&path, &explicit).expect("write explicit 16");
        let after = load_settings(&path);
        assert!(after.valid, "{:?}", after.reason);
        assert_eq!(after.settings.limits.concurrency, 16);
    }

    #[test]
    fn pre_migration_custom_concurrency_is_preserved_and_clamped_to_max() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.toml");
        fs::write(&path, "[limits]\nconcurrency = 4\n").expect("write custom");
        let loaded = load_settings(&path);
        assert!(loaded.valid, "{:?}", loaded.reason);
        assert_eq!(loaded.settings.schema_version, SETTINGS_SCHEMA_VERSION);
        assert_eq!(loaded.settings.limits.concurrency, 4);

        // Values above MAX_CONCURRENCY are clamped safely to 64.
        fs::write(
            &path,
            format!("schema_version = {SETTINGS_SCHEMA_VERSION}\n[limits]\nconcurrency = 100\n"),
        )
        .expect("write over-max");
        let clamped = load_settings(&path);
        assert!(clamped.valid, "{:?}", clamped.reason);
        assert_eq!(clamped.settings.limits.concurrency, MAX_CONCURRENCY);
        assert_eq!(MAX_CONCURRENCY, 64);
        assert_eq!(
            parse_settings("[limits]\nconcurrency = 999")
                .expect("parse over-max")
                .limits
                .concurrency,
            MAX_CONCURRENCY
        );

        // Pre-v2 files defaulted to 1, so concurrency 16 there was an explicit choice.
        fs::write(&path, "[limits]\nconcurrency = 16\n").expect("write old explicit 16");
        let old_explicit = load_settings(&path);
        assert!(old_explicit.valid, "{:?}", old_explicit.reason);
        assert_eq!(old_explicit.settings.limits.concurrency, 16);
        assert_eq!(
            old_explicit.settings.schema_version,
            SETTINGS_SCHEMA_VERSION
        );
    }

    #[test]
    fn v1_legacy_file_with_default_concurrency_1_upgrades_to_64() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("settings.toml");
        let v1 = r#"[limits]
concurrency = 1

[screen]
enabled = false

[[folders]]
alias = "proj"
path = "/tmp/proj"
mode = "rw"

[run]
enabled = true
allow = []
timeout_min = 10

[agents]
codex = false
claude = false
timeout_min = 30
"#;
        fs::write(&path, v1).expect("write v1");
        let loaded = load_settings_full(&path);
        assert!(loaded.state.valid, "{:?}", loaded.state.reason);
        assert!(loaded.notice.is_some());
        assert_eq!(
            loaded.state.settings.schema_version,
            SETTINGS_SCHEMA_VERSION
        );
        assert_eq!(
            loaded.state.settings.limits.concurrency,
            DEFAULT_CONCURRENCY
        );
    }

    #[test]
    fn acp_agent_settings_defaults_round_trip_and_omit_defaults() {
        let defaults = AgentsSettings::default();
        assert_eq!(defaults.runtime, AgentRuntimeSetting::Auto);
        assert_eq!(defaults.approval, AgentApprovalSetting::Auto);
        assert_eq!(defaults.approval_timeout_min, DEFAULT_APPROVAL_TIMEOUT_MIN);

        let text = toml::to_string(&Settings::default()).expect("serialize defaults");
        assert!(!text.contains("runtime"), "default runtime must be omitted: {text}");
        assert!(!text.contains("approval"), "default approval must be omitted: {text}");

        let mut configured = Settings::default();
        configured.agents.runtime = AgentRuntimeSetting::Acp;
        configured.agents.approval = AgentApprovalSetting::Ask;
        configured.agents.approval_timeout_min = 3;
        let text = toml::to_string(&configured).expect("serialize configured");
        assert!(text.contains("runtime = \"acp\""), "{text}");
        assert!(text.contains("approval = \"ask\""), "{text}");
        assert!(text.contains("approval_timeout_min = 3"), "{text}");
        let parsed: Settings = toml::from_str(&text).expect("parse configured");
        assert_eq!(parsed.agents.runtime, AgentRuntimeSetting::Acp);
        assert_eq!(parsed.agents.approval, AgentApprovalSetting::Ask);
        assert_eq!(parsed.agents.approval_timeout_min, 3);

        // Older settings files without the new keys stay valid and pick defaults.
        let old: Settings = toml::from_str("[agents]\nantigravity = true\ntimeout_min = 30\n").expect("parse old");
        assert!(old.agents.antigravity);
        assert_eq!(old.agents.runtime, AgentRuntimeSetting::Auto);
        assert_eq!(old.agents.approval, AgentApprovalSetting::Auto);
        assert_eq!(old.agents.approval_timeout_min, DEFAULT_APPROVAL_TIMEOUT_MIN);
    }
}

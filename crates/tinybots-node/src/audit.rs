//! Local JSONL audit log (design v7 §5.4, §9.1). Kept for up to 30 days or
//! 300 MB total (evicting oldest records first), never uploaded.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tinybots_protocol::{Origin, ResultStatus};

use crate::clock::Clock;
use crate::fsutil::{open_private_append, write_private_file};
use crate::history::{DEFAULT_HISTORY_MAX_AGE_MS, DEFAULT_HISTORY_MAX_BYTES, HistoryRetention};

pub const AUDIT_RETENTION_MS: u64 = DEFAULT_HISTORY_MAX_AGE_MS;
pub const AUDIT_MAX_TOTAL_BYTES: u64 = DEFAULT_HISTORY_MAX_BYTES;
pub const MAX_ARGUMENT_SUMMARY_CHARS: usize = 200;
const PRUNE_INTERVAL_MS: u64 = 60 * 60 * 1000;
/// When an append pushes the log over its size budget, evict down to 90% of
/// the budget so the next appends do not each rewrite the whole log at capacity.
const SIZE_PRUNE_HEADROOM_DIVISOR: u64 = 10;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditRecord {
    /// Milliseconds since the Unix epoch.
    pub timestamp: u64,
    pub bot: String,
    pub origin: Origin,
    pub call_id: String,
    pub tool: String,
    pub argument_summary: String,
    pub local_decision: String,
    pub result: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Safe, allowlisted metadata parsed from `AuditRecord::argument_summary` for
/// display in the desktop activity list. Never contains file contents, command
/// arguments, typed text, stdin, env, or agent prompts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivityDetail {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_chars: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_sent: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
}

impl ActivityDetail {
    pub fn is_empty(&self) -> bool {
        self.path.is_none()
            && self.cmd.is_none()
            && self.cwd.is_none()
            && self.background.is_none()
            && self.args_count.is_none()
            && self.content_bytes.is_none()
            && self.task_chars.is_none()
            && self.app.is_none()
            && self.bundle_id.is_none()
            && self.file_id.is_none()
            && self.mime.is_none()
            && self.size.is_none()
            && self.bytes_sent.is_none()
            && self.http_status.is_none()
    }

    fn merge_missing_from(&mut self, other: &ActivityDetail) {
        if self.app.is_none() {
            self.app = other.app.clone();
        }
        if self.bundle_id.is_none() {
            self.bundle_id = other.bundle_id.clone();
        }
        if self.path.is_none() {
            self.path = other.path.clone();
        }
        if self.cwd.is_none() {
            self.cwd = other.cwd.clone();
        }
    }
}

/// One display row after consecutive identical actions are merged.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedActivity {
    pub call_id: String,
    pub timestamp: u64,
    pub bot: String,
    pub origin: Origin,
    pub tool: String,
    pub result: String,
    pub duration_ms: u64,
    pub error: Option<String>,
    pub count: usize,
    pub detail: Option<ActivityDetail>,
    pub tools: Vec<String>,
}

/// Per-tool allowlist for argument fields that are safe to keep in the local
/// audit log. Values that are content rather than metadata are reduced to a
/// length or count; fields not listed here keep only their name.
#[derive(Clone, Copy)]
enum FieldSummary {
    Value,
    Chars,
    Bytes,
    Count,
    Key,
}

fn normalized_key_name(value: &str) -> String {
    value
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|ch| !matches!(ch, '_' | '-' | ' '))
        .collect()
}

fn is_chord_modifier(token: &str) -> bool {
    matches!(
        normalized_key_name(token).as_str(),
        "cmd"
            | "command"
            | "meta"
            | "super"
            | "win"
            | "windows"
            | "ctrl"
            | "control"
            | "ctl"
            | "alt"
            | "option"
            | "opt"
    )
}

fn is_shift(token: &str) -> bool {
    matches!(
        normalized_key_name(token).as_str(),
        "shift" | "lshift" | "rshift"
    )
}

fn is_function_key(name: &str) -> bool {
    let Some(rest) = name.strip_prefix('f') else {
        return false;
    };
    !rest.is_empty()
        && rest.chars().all(|ch| ch.is_ascii_digit())
        && rest
            .parse::<u8>()
            .is_ok_and(|number| (1..=24).contains(&number))
}

fn is_named_nonprinting_key(token: &str) -> bool {
    let name = normalized_key_name(token);
    is_function_key(&name)
        || matches!(
            name.as_str(),
            "return"
                | "enter"
                | "escape"
                | "esc"
                | "tab"
                | "backspace"
                | "delete"
                | "del"
                | "forwarddelete"
                | "insert"
                | "home"
                | "end"
                | "pageup"
                | "pagedown"
                | "up"
                | "down"
                | "left"
                | "right"
                | "arrowup"
                | "arrowdown"
                | "arrowleft"
                | "arrowright"
                | "space"
                | "spacebar"
                | "capslock"
                | "numlock"
                | "scrolllock"
                | "printscreen"
                | "pause"
                | "break"
                | "contextmenu"
                | "menu"
                | "clear"
                | "help"
                | "fn"
        )
}

fn string_tokens(input: &str) -> Vec<&str> {
    input
        .split('+')
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .collect()
}

fn value_tokens(value: &Value) -> Option<Vec<&str>> {
    match value {
        Value::String(text) => Some(string_tokens(text)),
        Value::Array(items) => {
            let mut tokens = Vec::new();
            for item in items {
                let text = item.as_str()?;
                tokens.extend(string_tokens(text));
            }
            Some(tokens)
        }
        _ => None,
    }
}

fn value_has_chord_modifier(value: &Value) -> bool {
    value_tokens(value).is_some_and(|tokens| tokens.into_iter().any(is_chord_modifier))
}

fn key_value_is_safe(value: &Value, modifiers_have_chord: bool) -> bool {
    let Some(tokens) = value_tokens(value) else {
        return false;
    };
    if tokens.is_empty() {
        return false;
    }
    if modifiers_have_chord || tokens.iter().any(|token| is_chord_modifier(token)) {
        return true;
    }
    tokens
        .iter()
        .all(|token| is_shift(token) || is_named_nonprinting_key(token))
        && tokens.iter().any(|token| is_named_nonprinting_key(token))
}

fn screen_safe_field(key: &str) -> Option<FieldSummary> {
    match key {
        "key" | "keys" => Some(FieldSummary::Key),
        // Positions, sizes and target identifiers are metadata, not content.
        "x"
        | "y"
        | "from_x"
        | "from_y"
        | "to_x"
        | "to_y"
        | "x1"
        | "x2"
        | "y1"
        | "y2"
        | "delta_x"
        | "delta_y"
        | "width"
        | "height"
        | "pid"
        | "window_id"
        | "display"
        | "include_screenshot"
        | "max_image_dimension"
        | "sleep_ms"
        | "duration_ms"
        | "direction"
        | "amount"
        | "button"
        | "click_count"
        | "count"
        | "modifiers"
        | "app"
        | "bundle_id"
        | "bundle"
        | "path"
        | "cwd"
        | "session"
        | "session_id"
        | "include" => Some(FieldSummary::Value),
        _ => None,
    }
}

fn is_known_screen_tool(tool: &str) -> bool {
    matches!(
        tool,
        "click"
            | "double_click"
            | "right_click"
            | "drag"
            | "type_text"
            | "browser_type"
            | "press_key"
            | "hotkey"
            | "scroll"
            | "move_cursor"
            | "set_window_frame"
            | "run_script"
            | "run_steps"
            | "get_desktop_state"
            | "get_window_state"
            | "get_browser_state"
            | "get_accessibility_tree"
            | "verify_state"
            | "zoom"
            | "screenshot"
            | "launch_app"
            | "kill_app"
            | "list_apps"
            | "list_windows"
            | "bring_to_front"
            | "invoke_menu"
            | "set_value"
            | "clipboard_read"
            | "clipboard_write"
            | "clipboard_clear"
            | "browser_click"
            | "browser_navigate"
            | "browser_select"
            | "browser_dialog"
            | "browser_set_input_files"
            | "browser_download"
            | "browser_pointer"
            | "browser_prepare"
            | "page"
            | "get_screen_size"
            | "get_cursor_position"
            | "get_agent_cursor_state"
            | "health_report"
            | "check_permissions"
            | "get_config"
            | "get_recording_state"
            | "start_recording"
            | "stop_recording"
            | "get_session"
            | "list_sessions"
            | "start_session"
            | "end_session"
            | "get_guide"
            | "parse_visual_regions"
            | "set_agent_cursor_enabled"
            | "set_agent_cursor_motion"
            | "set_agent_cursor_theme"
            | "set_agent_cursor_badge"
    )
}

fn field_summary(tool: &str, key: &str) -> Option<FieldSummary> {
    match tool {
        "fs_list" | "fs_read" => match key {
            "path" => Some(FieldSummary::Value),
            _ => None,
        },
        "share_file" => match key {
            "path" => Some(FieldSummary::Value),
            "title" => Some(FieldSummary::Chars),
            _ => None,
        },
        "fs_write" => match key {
            "path" => Some(FieldSummary::Value),
            "content" => Some(FieldSummary::Bytes),
            _ => None,
        },
        "run_exec" => match key {
            "cmd" | "cwd" | "background" => Some(FieldSummary::Value),
            "args" => Some(FieldSummary::Count),
            _ => None,
        },
        "agent_codex" | "agent_claude" | "agent_antigravity" | "agent_opencode" | "agent_pi"
        | "agent_grok" => match key {
            "cwd" => Some(FieldSummary::Value),
            "task" | "prompt" => Some(FieldSummary::Chars),
            _ => None,
        },
        "type_text" | "browser_type" | "clipboard_write" => match key {
            "text" | "content" => Some(FieldSummary::Chars),
            _ => screen_safe_field(key),
        },
        "set_value" => match key {
            "value" => Some(FieldSummary::Chars),
            _ => screen_safe_field(key),
        },
        "run_script" => match key {
            "script" => Some(FieldSummary::Chars),
            _ => screen_safe_field(key),
        },
        other if is_known_screen_tool(other) => screen_safe_field(key),
        _ => None,
    }
}

fn summarize_field(
    out: &mut Map<String, Value>,
    key: &str,
    value: &Value,
    rule: Option<FieldSummary>,
    modifiers_have_chord: bool,
) {
    let omitted = || Value::String("<omitted>".to_string());
    match rule {
        Some(FieldSummary::Value) => {
            let safe = matches!(
                value,
                Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Null
            );
            out.insert(
                key.to_string(),
                if safe { value.clone() } else { omitted() },
            );
        }
        Some(FieldSummary::Chars) => {
            let summary = value
                .as_str()
                .map(|text| Value::from(text.chars().count() as u64))
                .unwrap_or_else(omitted);
            out.insert(format!("{key}_chars"), summary);
        }
        Some(FieldSummary::Bytes) => {
            let summary = value
                .as_str()
                .map(|text| Value::from(text.len() as u64))
                .unwrap_or_else(omitted);
            out.insert(format!("{key}_bytes"), summary);
        }
        Some(FieldSummary::Count) => {
            let summary = value
                .as_array()
                .map(|items| Value::from(items.len() as u64))
                .unwrap_or_else(omitted);
            out.insert(format!("{key}_count"), summary);
        }
        Some(FieldSummary::Key) => {
            let summary = if key_value_is_safe(value, modifiers_have_chord) {
                value.clone()
            } else {
                omitted()
            };
            out.insert(key.to_string(), summary);
        }
        None => {
            out.insert(key.to_string(), omitted());
        }
    }
}

/// Serializes a content-free summary of tool arguments using a safe allowlist
/// per tool, then truncates to 200 Unicode scalar values (always on a valid
/// UTF-8 boundary). Unknown tools and fields keep only their names.
pub fn argument_summary(tool: &str, arguments: Option<&Map<String, Value>>) -> String {
    let mut out = Map::new();
    if let Some(args) = arguments {
        let modifiers_have_chord = args.get("modifiers").is_some_and(value_has_chord_modifier);
        for (key, value) in args {
            summarize_field(
                &mut out,
                key,
                value,
                field_summary(tool, key),
                modifiers_have_chord,
            );
        }
    }
    let raw = serde_json::to_string(&Value::Object(out)).unwrap_or_else(|_| "{}".to_string());
    truncate_chars(&raw, MAX_ARGUMENT_SUMMARY_CHARS)
}

pub fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        input.to_string()
    } else {
        input.chars().take(max_chars).collect()
    }
}

pub fn status_label(status: ResultStatus) -> &'static str {
    match status {
        ResultStatus::Ok => "ok",
        ResultStatus::RejectedLocal => "rejected_local",
        ResultStatus::Paused => "paused",
        ResultStatus::Busy => "busy",
        ResultStatus::TooLarge => "too_large",
        ResultStatus::Cancelled => "cancelled",
        ResultStatus::Timeout => "timeout",
    }
}

const MAX_MERGED_SCREEN_TOOLS: usize = 12;

fn clean_display_string(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() || text == "<omitted>" {
        return None;
    }
    Some(text.to_string())
}

fn parse_http_status_label(label: &str) -> Option<u16> {
    let code = label
        .strip_prefix("ok_")
        .or_else(|| label.strip_prefix("http_"))?;
    if code.len() == 3 && code.bytes().all(|b| b.is_ascii_digit()) {
        code.parse::<u16>().ok()
    } else {
        None
    }
}

fn parse_json_string_prefix(bytes: &[u8], start: usize) -> Option<(String, usize, bool)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut i = start + 1;
    let mut out = String::new();
    while i < bytes.len() {
        let byte = bytes[i];
        if byte == b'"' {
            return Some((out, i + 1, false));
        }
        if byte == b'\\' {
            i += 1;
            if i >= bytes.len() {
                // Truncated mid-escape; drop the partial escape cleanly.
                return Some((out, i, true));
            }
            match bytes[i] {
                b'"' => {
                    out.push('"');
                    i += 1;
                }
                b'\\' => {
                    out.push('\\');
                    i += 1;
                }
                b'/' => {
                    out.push('/');
                    i += 1;
                }
                b'b' => {
                    out.push('\u{0008}');
                    i += 1;
                }
                b'f' => {
                    out.push('\u{000C}');
                    i += 1;
                }
                b'n' => {
                    out.push('\n');
                    i += 1;
                }
                b'r' => {
                    out.push('\r');
                    i += 1;
                }
                b't' => {
                    out.push('\t');
                    i += 1;
                }
                b'u' => {
                    if i + 4 >= bytes.len() {
                        return Some((out, bytes.len(), true));
                    }
                    let hex = std::str::from_utf8(&bytes[i + 1..i + 5]).ok()?;
                    let code = u16::from_str_radix(hex, 16).ok()?;
                    i += 5;
                    if (0xD800..=0xDBFF).contains(&code) {
                        // UTF-16 surrogate pair
                        if i + 5 < bytes.len() && bytes[i] == b'\\' && bytes[i + 1] == b'u' {
                            if let Ok(low_hex) = std::str::from_utf8(&bytes[i + 2..i + 6])
                                && let Ok(low) = u16::from_str_radix(low_hex, 16)
                                && (0xDC00..=0xDFFF).contains(&low)
                            {
                                let combined = 0x10000
                                    + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                if let Some(ch) = char::from_u32(combined) {
                                    out.push(ch);
                                }
                                i += 6;
                            }
                        } else if i >= bytes.len() || bytes[i] == b'\\' {
                            return Some((out, bytes.len(), true));
                        }
                    } else if let Some(ch) = char::from_u32(code as u32) {
                        out.push(ch);
                    }
                }
                _ => return None,
            }
        } else {
            let rest = std::str::from_utf8(&bytes[i..]).ok()?;
            let ch = rest.chars().next()?;
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    Some((out, i, true))
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

fn skip_nested(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    let mut depth = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                let (_, next, truncated) = parse_json_string_prefix(bytes, i)?;
                if truncated {
                    return None;
                }
                i = next;
            }
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth = depth.checked_sub(1)?;
                i += 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => i += 1,
        }
    }
    None
}

/// Best-effort recovery for legacy `argument_summary` strings that were
/// truncated at `MAX_ARGUMENT_SUMMARY_CHARS` (200 chars), producing invalid
/// JSON. Recovers complete fields and truncated string values (marked with
/// `…`), while refusing half-truncated numbers or non-object input.
fn parse_truncated_json_object(raw: &str) -> Map<String, Value> {
    let mut map = Map::new();
    let bytes = raw.as_bytes();
    let mut i = skip_ws(bytes, 0);
    if bytes.get(i) != Some(&b'{') {
        return map;
    }
    i += 1;
    loop {
        i = skip_ws(bytes, i);
        if i >= bytes.len() || bytes[i] == b'}' {
            break;
        }
        let Some((key, next, key_truncated)) = parse_json_string_prefix(bytes, i) else {
            break;
        };
        if key_truncated {
            break;
        }
        i = skip_ws(bytes, next);
        if bytes.get(i) != Some(&b':') {
            break;
        }
        i = skip_ws(bytes, i + 1);
        if i >= bytes.len() {
            break;
        }
        match bytes[i] {
            b'"' => {
                let Some((mut text, next, val_truncated)) = parse_json_string_prefix(bytes, i)
                else {
                    break;
                };
                if val_truncated {
                    if !text.trim().is_empty() && text.trim() != "<omitted>" {
                        text.push('…');
                        map.insert(key, Value::String(text));
                    }
                    break;
                }
                map.insert(key, Value::String(text));
                i = next;
            }
            b't' if bytes[i..].starts_with(b"true") => {
                map.insert(key, Value::Bool(true));
                i += 4;
            }
            b'f' if bytes[i..].starts_with(b"false") => {
                map.insert(key, Value::Bool(false));
                i += 5;
            }
            b'n' if bytes[i..].starts_with(b"null") => {
                map.insert(key, Value::Null);
                i += 4;
            }
            b'0'..=b'9' | b'-' => {
                let start = i;
                while i < bytes.len()
                    && matches!(bytes[i], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
                {
                    i += 1;
                }
                // If the number runs all the way to EOF, it may have been truncated mid-digits.
                if i >= bytes.len() {
                    break;
                }
                if let Ok(token) = std::str::from_utf8(&bytes[start..i])
                    && let Ok(val) = serde_json::from_str::<Value>(token)
                {
                    map.insert(key, val);
                }
            }
            b'{' | b'[' => {
                let Some(next) = skip_nested(bytes, i) else {
                    break;
                };
                i = next;
            }
            _ => break,
        }
        i = skip_ws(bytes, i);
        if bytes.get(i) == Some(&b',') {
            i += 1;
        } else {
            break;
        }
    }
    map
}

/// Extracts only safe, allowlisted display metadata from an audit record's
/// `argument_summary`. Gracefully handles truncated >200-char legacy JSON
/// lines and never exposes raw unparsed JSON or non-allowlisted fields.
pub fn parse_activity_detail(tool: &str, raw_summary: &str) -> Option<ActivityDetail> {
    let trimmed = raw_summary.trim();
    if trimmed.is_empty() || trimmed == "{}" {
        return None;
    }
    let map = match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Object(map)) => map,
        Ok(_) => return None,
        Err(_) => parse_truncated_json_object(trimmed),
    };
    if map.is_empty() {
        return None;
    }

    let mut detail = ActivityDetail::default();
    match tool {
        "fs_list" | "fs_read" | "share_file" => {
            detail.path = clean_display_string(map.get("path"));
        }
        "fs_write" => {
            detail.path = clean_display_string(map.get("path"));
            detail.content_bytes = map.get("content_bytes").and_then(Value::as_u64);
        }
        "run_exec" => {
            detail.cmd = clean_display_string(map.get("cmd"));
            detail.cwd = clean_display_string(map.get("cwd"));
            detail.background = map.get("background").and_then(Value::as_bool);
            detail.args_count = map.get("args_count").and_then(Value::as_u64);
        }
        "agent_codex" | "agent_claude" | "agent_antigravity" | "agent_opencode" | "agent_pi"
        | "agent_grok" => {
            detail.cwd = clean_display_string(map.get("cwd"));
            detail.task_chars = map
                .get("task_chars")
                .or_else(|| map.get("prompt_chars"))
                .and_then(Value::as_u64);
        }
        "file_relay" => {
            detail.file_id = clean_display_string(map.get("file_id"));
            detail.mime = clean_display_string(map.get("mime"));
            detail.size = map.get("size").and_then(Value::as_u64);
            detail.bytes_sent = map.get("bytes_sent").and_then(Value::as_u64);
            detail.http_status = map
                .get("http_status")
                .and_then(Value::as_u64)
                .and_then(|v| u16::try_from(v).ok())
                .or_else(|| {
                    map.get("status")
                        .and_then(Value::as_str)
                        .and_then(parse_http_status_label)
                });
        }
        other if is_known_screen_tool(other) => {
            detail.app = clean_display_string(map.get("app"));
            detail.bundle_id = clean_display_string(map.get("bundle_id").or_else(|| map.get("bundle")));
            detail.path = clean_display_string(map.get("path"));
            detail.cwd = clean_display_string(map.get("cwd"));
        }
        _ => return None,
    }

    if detail.is_empty() {
        None
    } else {
        Some(detail)
    }
}

/// A safe key that keeps different files, commands and agent tasks apart while
/// letting repeated screen actions merge.
fn activity_merge_detail(record: &AuditRecord) -> String {
    if is_known_screen_tool(&record.tool) {
        String::new()
    } else {
        record.argument_summary.clone()
    }
}

/// The UI passes local-midnight boundaries (oldest first), so merging uses the
/// same calendar-day boundary as `localDayKey`, including DST shifts.
fn local_day_index(timestamp: u64, day_starts: &[u64]) -> Option<usize> {
    match day_starts.binary_search(&timestamp) {
        Ok(index) => Some(index),
        Err(0) => None,
        Err(index) => Some(index - 1),
    }
}

type ActivityMergeKey = (
    String,
    Origin,
    String,
    String,
    Option<String>,
    String,
    Option<usize>,
);

/// Collapses consecutive rows with the same bot, origin, visible action,
/// detail, result and local day. Repeated screen work merges; blocked, failed,
/// different native calls and different days stay separate. The newest row
/// supplies the time and `call_id`, durations are summed, equal timestamps
/// keep newest-first order, and the limit is applied only after merging.
pub fn merge_activity(
    records: Vec<AuditRecord>,
    limit: usize,
    day_starts: &[u64],
) -> Vec<MergedActivity> {
    let mut records: Vec<(usize, AuditRecord)> = records.into_iter().enumerate().collect();
    // Later log lines are newer, so equal timestamps sort by descending index.
    records.sort_by(|(left_index, left), (right_index, right)| {
        right
            .timestamp
            .cmp(&left.timestamp)
            .then_with(|| right_index.cmp(left_index))
    });
    let mut merged: Vec<MergedActivity> = Vec::new();
    let mut last_key: Option<ActivityMergeKey> = None;
    for (_, record) in records {
        let is_screen = is_known_screen_tool(&record.tool);
        let action = if is_screen {
            "screen".to_string()
        } else {
            record.tool.clone()
        };
        let mut parsed_detail = parse_activity_detail(&record.tool, &record.argument_summary);
        let normalized_result = if record.tool == "file_relay" && record.result.starts_with("ok_") {
            if let Some(code) = parse_http_status_label(&record.result) {
                let d = parsed_detail.get_or_insert_with(ActivityDetail::default);
                if d.http_status.is_none() {
                    d.http_status = Some(code);
                }
            }
            "ok".to_string()
        } else {
            record.result.clone()
        };
        let merge_detail = activity_merge_detail(&record);
        let key = (
            record.bot.clone(),
            record.origin,
            action,
            normalized_result.clone(),
            record.error.clone(),
            merge_detail,
            local_day_index(record.timestamp, day_starts),
        );
        if last_key.as_ref() == Some(&key)
            && let Some(row) = merged.last_mut()
        {
            row.count += 1;
            row.duration_ms = row.duration_ms.saturating_add(record.duration_ms);
            if is_screen {
                if row.tools.len() < MAX_MERGED_SCREEN_TOOLS && !row.tools.contains(&record.tool) {
                    row.tools.push(record.tool);
                }
                if let Some(extra) = parsed_detail {
                    match &mut row.detail {
                        Some(existing) => existing.merge_missing_from(&extra),
                        None => row.detail = Some(extra),
                    }
                }
            }
            continue;
        }
        last_key = Some(key);
        let tools = if is_screen {
            vec![record.tool.clone()]
        } else {
            Vec::new()
        };
        merged.push(MergedActivity {
            call_id: record.call_id,
            timestamp: record.timestamp,
            bot: record.bot,
            origin: record.origin,
            tool: record.tool,
            result: normalized_result,
            duration_ms: record.duration_ms,
            error: record.error,
            count: 1,
            detail: parsed_detail,
            tools,
        });
    }
    merged.truncate(limit);
    merged
}

struct AuditCache {
    len: u64,
    modified: Option<SystemTime>,
    records: Vec<AuditRecord>,
}

pub struct AuditLog {
    path: PathBuf,
    clock: Arc<dyn Clock>,
    policy: HistoryRetention,
    last_prune_ms: AtomicU64,
    /// Serializes the append / size-check / rewrite sequence and explicit prunes.
    io_lock: Mutex<()>,
    cache: Mutex<Option<AuditCache>>,
    #[cfg(test)]
    content_reads: AtomicU64,
}

impl std::fmt::Debug for AuditLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuditLog")
            .field("path", &self.path)
            .field("policy", &self.policy)
            .finish_non_exhaustive()
    }
}

impl AuditLog {
    pub fn new(path: impl Into<PathBuf>, clock: Arc<dyn Clock>) -> Self {
        Self::with_policy(path, clock, HistoryRetention::default())
    }

    pub fn with_retention(
        path: impl Into<PathBuf>,
        clock: Arc<dyn Clock>,
        retention_ms: u64,
    ) -> Self {
        Self::with_policy(
            path,
            clock,
            HistoryRetention::new(retention_ms, AUDIT_MAX_TOTAL_BYTES),
        )
    }

    pub fn with_policy(
        path: impl Into<PathBuf>,
        clock: Arc<dyn Clock>,
        policy: HistoryRetention,
    ) -> Self {
        Self {
            path: path.into(),
            clock,
            policy,
            last_prune_ms: AtomicU64::new(0),
            io_lock: Mutex::new(()),
            cache: Mutex::new(None),
            #[cfg(test)]
            content_reads: AtomicU64::new(0),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    fn lock_io(&self) -> io::Result<std::sync::MutexGuard<'_, ()>> {
        self.io_lock
            .lock()
            .map_err(|_| io::Error::other("audit log lock poisoned"))
    }

    /// The size budget after evicting a little headroom, so appends at capacity
    /// do not each rewrite the whole log.
    fn size_prune_target(&self) -> u64 {
        let max = self.policy.max_total_bytes;
        max.saturating_sub(max / SIZE_PRUNE_HEADROOM_DIVISOR)
    }

    /// Appends one JSON line. Creates the file with mode 0600 on Unix.
    ///
    /// The append, the hourly prune check and any size-triggered rewrite run
    /// under one lock, so concurrent callers cannot lose each other's lines.
    /// If this append pushes the log over its total-size budget, the oldest
    /// records are evicted immediately (with 10% headroom); a pruning failure
    /// is returned to the caller.
    pub fn append(&self, record: &AuditRecord) -> io::Result<()> {
        let _guard = self.lock_io()?;
        let now = self.clock.now_ms();
        let last = self.last_prune_ms.load(Ordering::SeqCst);
        if last == 0 || now.saturating_sub(last) >= PRUNE_INTERVAL_MS {
            let _ = self.prune_locked(now, self.policy, self.policy.max_total_bytes);
            self.last_prune_ms.store(now, Ordering::SeqCst);
        }
        let line = serde_json::to_string(record)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        let mut file = open_private_append(&self.path)?;
        file.write_all(line.as_bytes())?;
        file.write_all(b"\n")?;
        file.flush()?;
        drop(file);
        if fs::metadata(&self.path)?.len() > self.policy.max_total_bytes {
            let target = self.size_prune_target();
            self.prune_locked(now, self.policy, target)?;
        }
        Ok(())
    }

    /// Deletes lines outside the retention window (default 30 days) or over the
    /// total-size budget (default 300 MB), evicting oldest records first, and
    /// drops malformed lines. Rewrites atomically while preserving 0600
    /// permissions on Unix.
    pub fn prune(&self) -> io::Result<()> {
        let _guard = self.lock_io()?;
        self.prune_locked(self.clock.now_ms(), self.policy, self.policy.max_total_bytes)
    }

    /// Rewrites the log under the caller's `io_lock`, evicting down to
    /// `target_bytes` (which is clamped to the policy budget) while keeping the
    /// newest record whenever it fits the hard budget.
    fn prune_locked(
        &self,
        now_ms: u64,
        policy: HistoryRetention,
        target_bytes: u64,
    ) -> io::Result<()> {
        let content = match fs::read_to_string(&self.path) {
            Ok(content) => content,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
        };
        let entries = content.lines().filter_map(|line| {
            serde_json::from_str::<AuditRecord>(line)
                .ok()
                .map(|record| (record.timestamp, line))
        });
        let kept = policy.retain_jsonl_to_target(entries, now_ms, target_bytes);
        if kept == content {
            return Ok(());
        }
        write_private_file(&self.path, kept.as_bytes())?;
        if let Ok(mut cache) = self.cache.lock() {
            *cache = None;
        }
        Ok(())
    }

    /// Reads and parses the log once per file version. The cache is keyed by
    /// the file length and modified time, so an unchanged log costs two
    /// metadata calls and no full read. Appends, prunes and replaced files
    /// change one of those keys and are read again.
    pub fn read_all(&self) -> io::Result<Vec<AuditRecord>> {
        let before = match fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                if let Ok(mut cache) = self.cache.lock() {
                    *cache = None;
                }
                return Ok(Vec::new());
            }
            Err(err) => return Err(err),
        };
        let before_len = before.len();
        let before_modified = before.modified().ok();
        if let Ok(cache) = self.cache.lock()
            && let Some(cached) = cache.as_ref()
            && cached.len == before_len
            && cached.modified == before_modified
        {
            return Ok(cached.records.clone());
        }

        #[cfg(test)]
        self.content_reads.fetch_add(1, Ordering::SeqCst);
        let content = match fs::read_to_string(&self.path) {
            Ok(content) => content,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                if let Ok(mut cache) = self.cache.lock() {
                    *cache = None;
                }
                return Ok(Vec::new());
            }
            Err(err) => return Err(err),
        };
        let mut records = Vec::new();
        for line in content.lines() {
            if let Ok(record) = serde_json::from_str::<AuditRecord>(line) {
                records.push(record);
            }
        }
        let after = match fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                if let Ok(mut cache) = self.cache.lock() {
                    *cache = None;
                }
                return Ok(records);
            }
            Err(err) => return Err(err),
        };
        let after_len = after.len();
        let after_modified = after.modified().ok();
        // If the file changed while it was read, do not cache a mixed version.
        if before_len == after_len && before_modified == after_modified {
            if let Ok(mut cache) = self.cache.lock() {
                *cache = Some(AuditCache {
                    len: after_len,
                    modified: after_modified,
                    records: records.clone(),
                });
            }
        }
        Ok(records)
    }

    #[cfg(test)]
    fn content_reads(&self) -> u64 {
        self.content_reads.load(Ordering::SeqCst)
    }

    /// Newest-first records for the tray/settings "Recent activity" list.
    /// Equal timestamps keep the later log line first. Damaged lines are
    /// skipped and the result is capped at `limit`.
    pub fn recent(&self, limit: usize) -> io::Result<Vec<AuditRecord>> {
        let mut records: Vec<(usize, AuditRecord)> =
            self.read_all()?.into_iter().enumerate().collect();
        records.sort_by(|(left_index, left), (right_index, right)| {
            right
                .timestamp
                .cmp(&left.timestamp)
                .then_with(|| right_index.cmp(left_index))
        });
        records.truncate(limit);
        Ok(records.into_iter().map(|(_, record)| record).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::clock::ManualClock;

    fn sample_record(ts: u64, decision: &str, result: &str) -> AuditRecord {
        AuditRecord {
            timestamp: ts,
            bot: "bot_main".to_string(),
            origin: Origin::Chat,
            call_id: "run_1:tc_1".to_string(),
            tool: "click".to_string(),
            argument_summary: "{\"x\":1}".to_string(),
            local_decision: decision.to_string(),
            result: result.to_string(),
            duration_ms: 12,
            error: None,
        }
    }

    #[test]
    fn argument_summary_truncates_on_utf8_boundary_to_200_chars() {
        let mut args = Map::new();
        let long = "汉🙂".repeat(150);
        args.insert("path".to_string(), Value::String(long));
        let summary = argument_summary("fs_read", Some(&args));
        assert_eq!(summary.chars().count(), 200);
        assert!(summary.is_char_boundary(summary.len()));
        assert!(serde_json::to_string(&args).expect("json").chars().count() > 200);
    }

    #[test]
    fn argument_summary_logs_fs_write_path_and_size_not_content() {
        let mut args = Map::new();
        args.insert("path".to_string(), Value::String("~/notes.txt".to_string()));
        let content = "file-body-value";
        args.insert("content".to_string(), Value::String(content.to_string()));
        let summary = argument_summary("fs_write", Some(&args));
        assert!(summary.contains("~/notes.txt"), "{summary}");
        assert!(summary.contains(&content.len().to_string()), "{summary}");
        assert!(!summary.contains(content), "{summary}");
        assert!(summary.contains("content_bytes"), "{summary}");
    }

    #[test]
    fn argument_summary_keeps_only_lengths_for_typed_text_and_agent_prompts() {
        let mut type_args = Map::new();
        type_args.insert("x".to_string(), Value::from(10));
        type_args.insert("y".to_string(), Value::from(20));
        let typed_input = "typed-input-123";
        type_args.insert("text".to_string(), Value::String(typed_input.to_string()));
        let typed = argument_summary("type_text", Some(&type_args));
        assert!(!typed.contains(typed_input), "{typed}");
        assert!(typed.contains("10") && typed.contains("20"), "{typed}");
        assert!(typed.contains("text_chars"), "{typed}");
        assert!(typed.contains(&typed_input.len().to_string()), "{typed}");

        let mut agent_args = Map::new();
        agent_args.insert(
            "cwd".to_string(),
            Value::String("/work/project".to_string()),
        );
        let prompt = "agent-prompt-body";
        agent_args.insert("task".to_string(), Value::String(prompt.to_string()));
        let agent = argument_summary("agent_codex", Some(&agent_args));
        assert!(agent.contains("/work/project"), "{agent}");
        assert!(!agent.contains(prompt), "{agent}");
        assert!(agent.contains("task_chars"), "{agent}");
        assert!(agent.contains(&prompt.len().to_string()), "{agent}");
    }

    #[test]
    fn argument_summary_run_exec_keeps_program_and_count_but_no_arguments_stdin_or_env() {
        let mut args = Map::new();
        args.insert("cmd".to_string(), Value::String("curl".to_string()));
        args.insert("cwd".to_string(), Value::String("/tmp".to_string()));
        args.insert(
            "args".to_string(),
            serde_json::json!(["-H", "Authorization: Bearer arg-value-one"]),
        );
        args.insert(
            "stdin".to_string(),
            Value::String("stdin-value-two".to_string()),
        );
        args.insert(
            "env".to_string(),
            serde_json::json!({"API_KEY": "env-value-three"}),
        );
        let summary = argument_summary("run_exec", Some(&args));
        assert!(summary.contains("curl"), "{summary}");
        assert!(summary.contains("/tmp"), "{summary}");
        assert!(summary.contains("2"), "{summary}");
        assert!(summary.contains("args_count"), "{summary}");
        assert!(!summary.contains("arg-value-one"), "{summary}");
        assert!(!summary.contains("stdin-value-two"), "{summary}");
        assert!(!summary.contains("env-value-three"), "{summary}");
    }

    #[test]
    fn argument_summary_keeps_only_safe_named_keys_and_modifier_chords() {
        let summary = |tool: &str, key: &str, value: Value, modifiers: Option<Value>| {
            let mut args = Map::new();
            args.insert(key.to_string(), value);
            if let Some(modifiers) = modifiers {
                args.insert("modifiers".to_string(), modifiers);
            }
            argument_summary(tool, Some(&args))
        };

        let printable = summary("press_key", "key", Value::String("a".to_string()), None);
        assert!(printable.contains("\"key\":\"<omitted>\""), "{printable}");
        assert!(!printable.contains("\"a\""), "{printable}");

        let shifted_upper = summary(
            "press_key",
            "key",
            Value::String("A".to_string()),
            Some(serde_json::json!(["shift"])),
        );
        assert!(
            shifted_upper.contains("\"key\":\"<omitted>\""),
            "{shifted_upper}"
        );
        assert!(!shifted_upper.contains("\"A\""), "{shifted_upper}");

        let named = summary(
            "press_key",
            "key",
            Value::String("Return".to_string()),
            None,
        );
        assert!(named.contains("\"key\":\"Return\""), "{named}");
        for name in ["Escape", "Tab", "ArrowUp", "F12", "Delete"] {
            let safe = summary("press_key", "key", Value::String(name.to_string()), None);
            assert!(safe.contains(&format!("\"key\":\"{name}\"")), "{safe}");
        }

        let chord = summary("hotkey", "keys", serde_json::json!(["cmd", "s"]), None);
        assert!(chord.contains("\"keys\":[\"cmd\",\"s\"]"), "{chord}");

        let shift_a = summary("hotkey", "keys", serde_json::json!(["shift", "a"]), None);
        assert!(shift_a.contains("\"keys\":\"<omitted>\""), "{shift_a}");
        assert!(!shift_a.contains("\"a\""), "{shift_a}");

        let chord_string = summary("press_key", "key", Value::String("cmd+s".to_string()), None);
        assert!(chord_string.contains("\"key\":\"cmd+s\""), "{chord_string}");

        let modifier_chord = summary(
            "press_key",
            "key",
            Value::String("s".to_string()),
            Some(serde_json::json!(["ctrl"])),
        );
        assert!(modifier_chord.contains("\"key\":\"s\""), "{modifier_chord}");

        let unknown = summary("hotkey", "keys", serde_json::json!(["HyperModifier"]), None);
        assert!(unknown.contains("\"keys\":\"<omitted>\""), "{unknown}");
        assert!(!unknown.contains("HyperModifier"), "{unknown}");
    }

    #[test]
    fn argument_summary_unknown_tools_and_fields_log_only_names() {
        let mut unknown = Map::new();
        unknown.insert(
            "mystery_field".to_string(),
            Value::String("value-one".to_string()),
        );
        unknown.insert(
            "other_field".to_string(),
            Value::String("value-two".to_string()),
        );
        let summary = argument_summary("mystery_tool", Some(&unknown));
        assert!(summary.contains("mystery_field"), "{summary}");
        assert!(summary.contains("other_field"), "{summary}");
        assert!(!summary.contains("value-one"), "{summary}");
        assert!(!summary.contains("value-two"), "{summary}");

        let mut known = Map::new();
        known.insert("path".to_string(), Value::String("~/a.txt".to_string()));
        known.insert(
            "extra_field".to_string(),
            Value::String("do-not-log".to_string()),
        );
        let known_summary = argument_summary("fs_read", Some(&known));
        assert!(known_summary.contains("~/a.txt"), "{known_summary}");
        assert!(known_summary.contains("extra_field"), "{known_summary}");
        assert!(!known_summary.contains("do-not-log"), "{known_summary}");
    }

    #[test]
    fn append_prunes_old_entries_and_sets_0600() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config").join("audit.jsonl");
        let clock = Arc::new(ManualClock::new(1_800_000_000_000));
        let log = AuditLog::new(&path, clock.clone());

        let old = sample_record(
            1_800_000_000_000 - AUDIT_RETENTION_MS - 1_000,
            "allow",
            "ok",
        );
        let fresh = sample_record(clock.now_ms(), "reject", "rejected_local");
        // Write both directly first, then append triggers pruning.
        std::fs::create_dir_all(path.parent().expect("parent")).expect("dir");
        std::fs::write(
            &path,
            format!(
                "{}\n{}\n",
                serde_json::to_string(&old).expect("json"),
                serde_json::to_string(&fresh).expect("json")
            ),
        )
        .expect("seed");

        log.append(&sample_record(clock.now_ms(), "allow", "ok"))
            .expect("append");
        let records = log.read_all().expect("read");
        assert_eq!(records.len(), 2);
        assert!(
            records
                .iter()
                .all(|r| r.timestamp >= clock.now_ms() - AUDIT_RETENTION_MS)
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn prune_enforces_size_budget_evicting_oldest_records_first() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("audit.jsonl");
        let now = 1_800_000_000_000u64;
        let clock = Arc::new(ManualClock::new(now));

        let fresh_records: Vec<AuditRecord> = (1..=5u64)
            .map(|i| {
                let mut rec = sample_record(now - (6 - i) * 1_000, "allow", "ok");
                rec.call_id = format!("run_1:tc_{i}");
                rec
            })
            .collect();
        let lines: Vec<String> = fresh_records
            .iter()
            .map(|r| serde_json::to_string(r).expect("json"))
            .collect();
        let line_bytes = (lines[0].len() + 1) as u64;
        assert!(lines.iter().all(|l| (l.len() + 1) as u64 == line_bytes));

        // Seed 5 fresh records, enforce a budget of exactly 3 lines.
        std::fs::write(&path, format!("{}\n", lines.join("\n"))).expect("seed");
        let budget = line_bytes * 3;
        let log = AuditLog::with_policy(
            &path,
            clock.clone(),
            HistoryRetention::new(AUDIT_RETENTION_MS, budget),
        );
        log.prune().expect("prune");

        let file_len = std::fs::metadata(&path).expect("metadata").len();
        assert!(file_len <= budget, "file_len={file_len} > budget={budget}");
        let kept = log.read_all().expect("read_all");
        assert_eq!(kept, fresh_records[2..5].to_vec());

        // Age + size together: an expired record is dropped even when it would
        // fit within the size budget, while excess fresh records are evicted
        // oldest-first.
        let mut expired = sample_record(now - AUDIT_RETENTION_MS - 1_000, "allow", "ok");
        expired.call_id = "run_1:tc_0".to_string();
        let expired_line = serde_json::to_string(&expired).expect("json");
        assert_eq!((expired_line.len() + 1) as u64, line_bytes);

        // First: expired + 1 fresh with budget for 3 -> expired still dropped.
        std::fs::write(&path, format!("{expired_line}\n{}\n", lines[4])).expect("seed age");
        log.prune().expect("prune age");
        assert_eq!(
            log.read_all().expect("read age"),
            vec![fresh_records[4].clone()]
        );

        // Second: expired + 4 fresh with budget for 2 -> expired dropped and
        // oldest 2 fresh records evicted, leaving newest 2 in order.
        let combined = format!(
            "{expired_line}\n{}\n{}\n{}\n{}\n",
            lines[0], lines[1], lines[2], lines[3]
        );
        std::fs::write(&path, combined).expect("seed combined");
        let tighter = AuditLog::with_policy(
            &path,
            clock,
            HistoryRetention::new(AUDIT_RETENTION_MS, line_bytes * 2),
        );
        tighter.prune().expect("prune combined");
        assert!(std::fs::metadata(&path).expect("metadata").len() <= line_bytes * 2);
        assert_eq!(
            tighter.read_all().expect("read combined"),
            fresh_records[2..4].to_vec()
        );
    }

    #[test]
    fn append_keeps_history_within_size_budget() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config").join("audit.jsonl");
        let base_ts = 1_800_000_000_000u64;
        let clock = Arc::new(ManualClock::new(base_ts));

        // Twelve equal-sized records; the budget holds ten lines. When the
        // eleventh append crosses the budget, append prunes to 90% (nine
        // lines) so the following appends do not each rewrite the whole log.
        let records: Vec<AuditRecord> = (1..=12u64)
            .map(|i| {
                let mut rec = sample_record(base_ts + i * 1_000, "allow", "ok");
                rec.call_id = format!("run_1:tc_{i:02}");
                rec
            })
            .collect();
        let line_bytes = (serde_json::to_string(&records[0]).expect("json").len() + 1) as u64;
        assert!(
            records
                .iter()
                .all(|r| (serde_json::to_string(r).expect("json").len() + 1) as u64 == line_bytes)
        );

        let budget = line_bytes * 10;
        let log = AuditLog::with_policy(
            &path,
            clock.clone(),
            HistoryRetention::new(AUDIT_RETENTION_MS, budget),
        );

        for (idx, record) in records.iter().enumerate() {
            // Stay well inside the hourly PRUNE_INTERVAL_MS window.
            clock.set(record.timestamp);
            log.append(record).expect("append");
            let file_len = std::fs::metadata(&path).expect("metadata").len();
            assert!(
                file_len <= budget,
                "after append #{idx}: file_len={file_len} > budget={budget}"
            );
            if idx == 0 {
                assert_eq!(
                    log.read_all().expect("read after first"),
                    vec![record.clone()]
                );
            }
            if idx == 9 {
                // Ten records fill the budget exactly; nothing is evicted yet.
                assert_eq!(file_len, budget);
                assert_eq!(log.read_all().expect("read full").len(), 10);
            }
            if idx == 10 {
                // The eleventh append crosses the limit and prunes to 90%,
                // keeping the nine newest records (oldest two evicted first).
                assert_eq!(file_len, line_bytes * 9);
                assert_eq!(
                    log.read_all().expect("read after headroom prune"),
                    records[2..=10].to_vec()
                );
            }
        }

        // The twelfth append fills the headroom again without another rewrite.
        let final_records = log.read_all().expect("read final");
        assert_eq!(final_records, records[2..].to_vec());
        assert_eq!(
            std::fs::metadata(&path).expect("metadata").len(),
            budget
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn append_preserves_a_newest_record_that_fits_the_full_budget_above_headroom() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("audit.jsonl");
        let base_ts = 1_800_000_000_000u64;
        let clock = Arc::new(ManualClock::new(base_ts));

        let small = sample_record(base_ts, "allow", "ok");
        let mut large = sample_record(base_ts + 1_000, "allow", "ok");
        large.bot = "b".repeat(700);
        let small_bytes = (serde_json::to_string(&small).expect("json").len() + 1) as u64;
        let large_bytes = (serde_json::to_string(&large).expect("json").len() + 1) as u64;
        assert!(large_bytes > small_bytes);
        // Budget fits the large newest record plus a little room, not both; the
        // 90% headroom target is smaller than the large record itself.
        let budget = large_bytes + 20;
        assert!(small_bytes + large_bytes > budget);
        assert!(large_bytes > budget - budget / SIZE_PRUNE_HEADROOM_DIVISOR);
        assert!(large_bytes <= budget);

        let log = AuditLog::with_policy(
            &path,
            clock,
            HistoryRetention::new(AUDIT_RETENTION_MS, budget),
        );
        log.append(&small).expect("append small");
        log.append(&large).expect("append large");

        let records = log.read_all().expect("read");
        assert_eq!(records, vec![large]);
        let file_len = std::fs::metadata(&path).expect("metadata").len();
        assert_eq!(file_len, large_bytes);
        assert!(file_len <= budget);
    }

    #[test]
    fn concurrent_appends_are_serialized_and_all_survive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("audit.jsonl");
        let base_ts = 1_800_000_000_000u64;
        let clock = Arc::new(ManualClock::new(base_ts));
        let log = Arc::new(AuditLog::new(&path, clock));
        let threads = 8usize;
        let per_thread = 25usize;

        std::thread::scope(|scope| {
            for thread in 0..threads {
                let log = Arc::clone(&log);
                scope.spawn(move || {
                    for item in 0..per_thread {
                        let mut record = sample_record(base_ts, "allow", "ok");
                        record.call_id = format!("t{thread}-{item}");
                        log.append(&record).expect("concurrent append");
                    }
                });
            }
        });

        let records = log.read_all().expect("read concurrent log");
        assert_eq!(records.len(), threads * per_thread);
        let mut ids: Vec<String> = records.iter().map(|r| r.call_id.clone()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), threads * per_thread, "a concurrent append was lost");
    }

    fn activity_record(
        timestamp: u64,
        bot: &str,
        tool: &str,
        result: &str,
        argument_summary: &str,
        error: Option<&str>,
    ) -> AuditRecord {
        AuditRecord {
            timestamp,
            bot: bot.to_string(),
            origin: Origin::Chat,
            call_id: format!("call_{timestamp}"),
            tool: tool.to_string(),
            argument_summary: argument_summary.to_string(),
            local_decision: "allow".to_string(),
            result: result.to_string(),
            duration_ms: 1,
            error: error.map(str::to_string),
        }
    }

    #[test]
    fn recent_keeps_equal_timestamps_newest_first() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("audit.jsonl");
        let clock = Arc::new(ManualClock::new(1_800_000_000_000));
        let log = AuditLog::new(&path, clock);
        let first = sample_record(1_800_000_000_000, "allow", "ok");
        let second = sample_record(1_800_000_000_000, "allow", "ok");
        log.append(&first).expect("append first");
        log.append(&second).expect("append second");
        let recent = log.recent(10).expect("recent");
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0], second);
        assert_eq!(recent[1], first);
    }

    #[test]
    fn merge_activity_collapses_consecutive_screen_work_and_keeps_details() {
        let records = vec![
            activity_record(50, "Atlas", "click", "ok", "{\"x\":1}", None),
            activity_record(49, "Atlas", "screenshot", "ok", "{}", None),
            activity_record(48, "Atlas", "type_text", "ok", "{\"text_chars\":4}", None),
            activity_record(47, "Atlas", "fs_read", "ok", "{\"path\":\"~/a.txt\"}", None),
            activity_record(46, "Atlas", "fs_read", "ok", "{\"path\":\"~/b.txt\"}", None),
            activity_record(
                45,
                "Atlas",
                "run_exec",
                "rejected_local",
                "{\"cmd\":\"rm\"}",
                Some("blocked"),
            ),
            activity_record(44, "Atlas", "run_exec", "ok", "{\"cmd\":\"rm\"}", None),
        ];
        let merged = merge_activity(records, 200, &[0]);
        assert_eq!(merged.len(), 5);
        assert_eq!(merged[0].tool, "click");
        assert_eq!(merged[0].count, 3);
        assert_eq!(merged[0].timestamp, 50);
        assert_eq!(merged[1].tool, "fs_read");
        assert_eq!(merged[1].count, 1);
        assert_eq!(merged[2].tool, "fs_read");
        assert_eq!(merged[2].count, 1);
        assert_eq!(merged[3].result, "rejected_local");
        assert_eq!(merged[3].count, 1);
        assert_eq!(merged[4].result, "ok");
        assert_eq!(merged[4].count, 1);
    }

    #[test]
    fn merge_activity_does_not_cross_the_supplied_local_day_boundary() {
        // A 23-hour day models a daylight-saving change and is not UTC midnight.
        let day_one = 1_700_000_123_456u64;
        let day_two = day_one + 23 * 60 * 60 * 1000;
        let records = vec![
            activity_record(day_two + 100, "Atlas", "screenshot", "ok", "{}", None),
            activity_record(day_two - 100, "Atlas", "click", "ok", "{}", None),
            activity_record(day_one + 100, "Atlas", "click", "ok", "{}", None),
        ];
        let merged = merge_activity(records, 200, &[day_one, day_two]);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].timestamp, day_two + 100);
        assert_eq!(merged[0].count, 1);
        assert_eq!(merged[1].timestamp, day_two - 100);
        assert_eq!(merged[1].count, 2);
    }

    #[test]
    fn merge_activity_handles_a_25_hour_day() {
        let day_one = 1_700_100_000_000u64;
        let day_two = day_one + 25 * 60 * 60 * 1000;
        let records = vec![
            activity_record(day_two + 100, "Atlas", "screenshot", "ok", "{}", None),
            activity_record(day_two - 100, "Atlas", "screenshot", "ok", "{}", None),
        ];
        let merged = merge_activity(records, 200, &[day_one, day_two]);
        assert_eq!(merged.len(), 2);
        assert!(merged.iter().all(|row| row.count == 1));
    }

    #[test]
    fn merge_activity_keeps_equal_timestamps_newest_first() {
        let records = vec![
            activity_record(
                100,
                "Atlas",
                "fs_read",
                "ok",
                "{\"path\":\"~/a.txt\"}",
                None,
            ),
            activity_record(100, "Atlas", "fs_list", "ok", "{}", None),
        ];
        let merged = merge_activity(records, 200, &[0]);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].tool, "fs_list");
        assert_eq!(merged[1].tool, "fs_read");
    }

    #[test]
    fn merge_activity_keeps_different_files_and_commands_apart() {
        let records = vec![
            activity_record(40, "Atlas", "fs_read", "ok", "{\"path\":\"~/a.txt\"}", None),
            activity_record(39, "Atlas", "fs_read", "ok", "{\"path\":\"~/b.txt\"}", None),
            activity_record(38, "Atlas", "run_exec", "ok", "{\"cmd\":\"ls\"}", None),
            activity_record(37, "Atlas", "run_exec", "ok", "{\"cmd\":\"git\"}", None),
        ];
        let merged = merge_activity(records, 200, &[0]);
        assert_eq!(merged.len(), 4);
        assert!(merged.iter().all(|row| row.count == 1));
    }

    #[test]
    fn merge_activity_resets_on_a_different_row_and_applies_the_limit_afterwards() {
        let records = vec![
            activity_record(9, "Atlas", "click", "ok", "{}", None),
            activity_record(8, "Atlas", "click", "ok", "{}", None),
            activity_record(7, "Nova", "click", "ok", "{}", None),
            activity_record(6, "Nova", "click", "ok", "{}", None),
            activity_record(5, "Nova", "click", "ok", "{}", None),
        ];
        let merged = merge_activity(records, 2, &[0]);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].bot, "Atlas");
        assert_eq!(merged[0].count, 2);
        assert_eq!(merged[1].bot, "Nova");
        assert_eq!(merged[1].count, 3);
    }

    #[test]
    fn unchanged_log_reuses_the_cache_and_changes_are_picked_up() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("audit.jsonl");
        let clock = Arc::new(ManualClock::new(1_800_000_000_000));
        let log = AuditLog::new(&path, clock.clone());

        log.append(&sample_record(clock.now_ms(), "allow", "ok"))
            .expect("append first");
        let first = log.read_all().expect("first read");
        assert_eq!(first.len(), 1);
        let reads = log.content_reads();

        let unchanged = log.read_all().expect("cached read");
        assert_eq!(unchanged, first);
        assert_eq!(
            log.content_reads(),
            reads,
            "an unchanged log was read again"
        );

        log.append(&sample_record(clock.now_ms() + 1, "allow", "ok"))
            .expect("append second");
        let grown = log.read_all().expect("read after append");
        assert_eq!(grown.len(), 2);
        assert!(log.content_reads() > reads, "an appended log stayed cached");

        let old = sample_record(
            clock.now_ms().saturating_sub(AUDIT_RETENTION_MS + 1_000),
            "allow",
            "ok",
        );
        let fresh = sample_record(clock.now_ms() + 2, "allow", "ok");
        std::fs::write(
            &path,
            format!(
                "{}\n{}\n",
                serde_json::to_string(&old).expect("json"),
                serde_json::to_string(&fresh).expect("json")
            ),
        )
        .expect("seed old record");
        log.prune().expect("prune");
        let pruned = log.read_all().expect("read after prune");
        assert_eq!(pruned, vec![fresh], "a pruned log stayed cached");

        let replaced = sample_record(clock.now_ms() + 3, "reject", "rejected_local");
        std::fs::write(
            &path,
            format!("{}\n", serde_json::to_string(&replaced).expect("json")),
        )
        .expect("replace log");
        assert_eq!(
            log.read_all().expect("read after replace"),
            vec![replaced],
            "a replaced log stayed cached"
        );
    }

    #[test]
    fn logging_rejected_calls_keeps_all_fields() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("audit.jsonl");
        let clock = Arc::new(ManualClock::new(12345));
        let log = AuditLog::new(&path, clock);
        let record = sample_record(12345, "reject", "rejected_local");
        log.append(&record).expect("append");
        let records = log.read_all().expect("read");
        assert_eq!(records, vec![record]);
    }

    #[test]
    fn merge_activity_preserves_call_id_origin_duration_detail_and_screen_tools() {
        let mut launch = activity_record(
            100,
            "nauty",
            "launch_app",
            "ok",
            "{\"bundle_id\":\"com.apple.Preview\",\"urls\":\"<omitted>\"}",
            None,
        );
        launch.duration_ms = 2716;
        let mut desktop = activity_record(101, "nauty", "get_desktop_state", "ok", "{}", None);
        desktop.duration_ms = 400;
        let mut click = activity_record(102, "nauty", "click", "ok", "{\"x\":10,\"y\":20}", None);
        click.duration_ms = 84;
        let mut read = activity_record(
            99,
            "nauty",
            "fs_read",
            "ok",
            "{\"path\":\"/Users/cnie/work-queue-repro.test.ts\"}",
            None,
        );
        read.duration_ms = 7;
        let mut exec = activity_record(
            98,
            "nauty",
            "run_exec",
            "ok",
            "{\"args_count\":3,\"background\":false,\"cmd\":\"rg\",\"cwd\":\"/Users/cnie/repo\"}",
            None,
        );
        exec.duration_ms = 24;
        let mut agent = activity_record(
            97,
            "nauty",
            "agent_codex",
            "ok",
            "{\"cwd\":\"/Users/cnie/GitHub/tinybot\",\"task_chars\":3401}",
            None,
        );
        agent.origin = Origin::Routine;
        agent.duration_ms = 375_980;

        let merged = merge_activity(vec![launch, desktop, click, read, exec, agent], 200, &[0]);
        assert_eq!(merged.len(), 4);

        // Merged screen row sums duration, keeps newest call_id, tracks distinct sub-tools,
        // and backfills app/bundle_id from earlier calls in the run.
        assert_eq!(merged[0].call_id, "call_102");
        assert_eq!(merged[0].count, 3);
        assert_eq!(merged[0].duration_ms, 2716 + 400 + 84);
        assert_eq!(merged[0].origin, Origin::Chat);
        assert_eq!(
            merged[0].tools,
            vec!["click", "get_desktop_state", "launch_app"]
        );
        assert_eq!(
            merged[0].detail.as_ref().and_then(|d| d.bundle_id.as_deref()),
            Some("com.apple.Preview")
        );

        assert_eq!(merged[1].call_id, "call_99");
        assert_eq!(merged[1].duration_ms, 7);
        assert_eq!(
            merged[1].detail.as_ref().and_then(|d| d.path.as_deref()),
            Some("/Users/cnie/work-queue-repro.test.ts")
        );
        assert!(merged[1].tools.is_empty());

        assert_eq!(merged[2].call_id, "call_98");
        assert_eq!(merged[2].duration_ms, 24);
        let exec_detail = merged[2].detail.as_ref().expect("exec detail");
        assert_eq!(exec_detail.cmd.as_deref(), Some("rg"));
        assert_eq!(exec_detail.cwd.as_deref(), Some("/Users/cnie/repo"));
        assert_eq!(exec_detail.args_count, Some(3));
        assert_eq!(exec_detail.background, Some(false));

        assert_eq!(merged[3].call_id, "call_97");
        assert_eq!(merged[3].origin, Origin::Routine);
        assert_eq!(merged[3].duration_ms, 375_980);
        let agent_detail = merged[3].detail.as_ref().expect("agent detail");
        assert_eq!(agent_detail.cwd.as_deref(), Some("/Users/cnie/GitHub/tinybot"));
        assert_eq!(agent_detail.task_chars, Some(3401));
    }

    #[test]
    fn merge_activity_keeps_chat_and_routine_origins_separate() {
        let mut chat = activity_record(20, "Atlas", "click", "ok", "{}", None);
        chat.origin = Origin::Chat;
        chat.duration_ms = 10;
        let mut routine = activity_record(19, "Atlas", "click", "ok", "{}", None);
        routine.origin = Origin::Routine;
        routine.duration_ms = 20;
        let merged = merge_activity(vec![chat, routine], 200, &[0]);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].origin, Origin::Chat);
        assert_eq!(merged[1].origin, Origin::Routine);
    }

    #[test]
    fn parse_activity_detail_handles_truncated_legacy_json_safely() {
        // Long path truncated at 200 chars by argument_summary().
        let mut args = Map::new();
        let long_path = format!("/Users/cnie/{}/report.txt", "nested-folder/".repeat(20));
        args.insert("path".to_string(), Value::String(long_path));
        args.insert("content".to_string(), Value::String("hello world".to_string()));
        let summary = argument_summary("fs_write", Some(&args));
        assert_eq!(summary.chars().count(), MAX_ARGUMENT_SUMMARY_CHARS);
        assert!(serde_json::from_str::<Value>(&summary).is_err());

        let detail = parse_activity_detail("fs_write", &summary).expect("recovered detail");
        assert_eq!(detail.content_bytes, Some(11));
        let path = detail.path.expect("recovered truncated path");
        assert!(path.starts_with("/Users/cnie/nested-folder/"), "{path}");
        assert!(path.ends_with('…'), "{path}");
        assert!(!path.contains("{\"content_bytes\""), "{path}");

        // Truncated right inside a number must NOT invent a partial number.
        let cut_number = "{\"cmd\":\"rg\",\"args_count\":12";
        let detail = parse_activity_detail("run_exec", cut_number).expect("cmd recovered");
        assert_eq!(detail.cmd.as_deref(), Some("rg"));
        assert_eq!(detail.args_count, None);

        // Trailing incomplete escape sequence in truncated string must not fail.
        let cut_escape = "{\"path\":\"/Users/cnie/dir\\";
        let detail = parse_activity_detail("fs_read", cut_escape).expect("path recovered");
        assert_eq!(detail.path.as_deref(), Some("/Users/cnie/dir…"));

        // Non-JSON garbage never leaks raw text or panics.
        assert_eq!(parse_activity_detail("fs_read", "not json at all"), None);
        assert_eq!(parse_activity_detail("fs_read", "{}"), None);
    }

    #[test]
    fn parse_activity_detail_enforces_privacy_allowlist() {
        // Even if a hand-edited or legacy log line contains forbidden fields,
        // parse_activity_detail only extracts allowlisted display metadata.
        let exec_raw = r#"{"cmd":"curl","args":["-H","Bearer secret-token"],"args_count":2,"stdin":"secret-stdin","env":{"TOKEN":"secret-env"}}"#;
        let exec = parse_activity_detail("run_exec", exec_raw).expect("exec detail");
        let serialized = serde_json::to_string(&exec).expect("json");
        assert!(serialized.contains("curl"));
        assert!(serialized.contains("\"args_count\":2"));
        assert!(!serialized.contains("secret-token"));
        assert!(!serialized.contains("secret-stdin"));
        assert!(!serialized.contains("secret-env"));

        let write_raw = r#"{"path":"~/notes.txt","content":"private-file-body","content_bytes":17}"#;
        let write = parse_activity_detail("fs_write", write_raw).expect("write detail");
        let serialized = serde_json::to_string(&write).expect("json");
        assert!(serialized.contains("~/notes.txt"));
        assert!(!serialized.contains("private-file-body"));

        let agent_raw = r#"{"cwd":"/work/repo","task":"secret-agent-prompt","prompt":"also-secret","task_chars":19}"#;
        let agent = parse_activity_detail("agent_claude", agent_raw).expect("agent detail");
        let serialized = serde_json::to_string(&agent).expect("json");
        assert!(serialized.contains("/work/repo"));
        assert!(!serialized.contains("secret-agent-prompt"));
        assert!(!serialized.contains("also-secret"));

        // Unknown tools never expose field values.
        assert_eq!(
            parse_activity_detail("mystery_tool", r#"{"path":"/etc/passwd","cmd":"sh"}"#),
            None
        );

        // "<omitted>" placeholder values are never surfaced.
        assert_eq!(
            parse_activity_detail("fs_read", r#"{"path":"<omitted>"}"#),
            None
        );

        // file_relay never exposes local path even if injected.
        let relay = parse_activity_detail(
            "file_relay",
            r#"{"file_id":"fl_1","mime":"audio/mpeg","size":1024,"bytes_sent":512,"http_status":206,"path":"/Users/cnie/secret.mp3"}"#,
        )
        .expect("relay detail");
        assert_eq!(relay.path, None);
        assert_eq!(relay.file_id.as_deref(), Some("fl_1"));
        assert_eq!(relay.mime.as_deref(), Some("audio/mpeg"));
        assert_eq!(relay.size, Some(1024));
        assert_eq!(relay.bytes_sent, Some(512));
        assert_eq!(relay.http_status, Some(206));
    }

    #[test]
    fn merge_activity_normalizes_legacy_file_relay_ok_status_labels() {
        let record = activity_record(
            55,
            "nauty",
            "file_relay",
            "ok_206",
            r#"{"file_id":"fl_abc","mime":"video/mp4","size":2048,"bytes_sent":512,"status":"ok_206"}"#,
            None,
        );
        let merged = merge_activity(vec![record], 200, &[0]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].result, "ok");
        assert_eq!(
            merged[0].detail.as_ref().and_then(|d| d.http_status),
            Some(206)
        );
    }
}

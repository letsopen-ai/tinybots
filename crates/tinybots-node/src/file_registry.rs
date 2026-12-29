//! Persistent local `file_id` registry and lightweight MIME detection.
//!
//! Shared files stay on this computer. Only opaque random IDs and cloud-safe
//! metadata (name, MIME, size, mtime, kind) are returned to callers; real
//! filesystem paths never leave this module.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::fsutil::write_private_file;

pub const SHARED_FILES_FILENAME: &str = "shared_files.json";
const FILE_ID_RANDOM_BYTES: usize = 16;
const FILE_ID_PREFIX: &str = "fl_";
const MAX_DISPLAY_NAME_CHARS: usize = 200;
const REGISTRY_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SharedFileKind {
    Audio,
    Video,
    Image,
    Pdf,
    Html,
    Markdown,
    Text,
    Other,
}

impl SharedFileKind {
    pub fn from_mime(mime: &str) -> Self {
        let base = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
        if base.starts_with("audio/") {
            Self::Audio
        } else if base.starts_with("video/") {
            Self::Video
        } else if base.starts_with("image/") {
            Self::Image
        } else if base == "application/pdf" {
            Self::Pdf
        } else if base == "text/html" {
            Self::Html
        } else if base == "text/markdown" {
            Self::Markdown
        } else if base.starts_with("text/")
            || base == "application/json"
            || base == "application/xml"
        {
            Self::Text
        } else {
            Self::Other
        }
    }
}

/// Persisted node-local entry mapping an opaque `file_id` to a real local path.
/// Never serialize this directly across the wire; use [`SharedFileMeta`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SharedFileRecord {
    pub file_id: String,
    pub path: PathBuf,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub created_at: u64,
    pub kind: SharedFileKind,
    #[serde(default)]
    pub revoked: bool,
}

/// Cloud-safe metadata returned by `share_file`.
/// Contains no filesystem path and no file bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SharedFileMeta {
    pub file_id: String,
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub kind: SharedFileKind,
}

impl From<&SharedFileRecord> for SharedFileMeta {
    fn from(record: &SharedFileRecord) -> Self {
        Self {
            file_id: record.file_id.clone(),
            name: record.name.clone(),
            mime: record.mime.clone(),
            size: record.size,
            mtime_ms: record.mtime_ms,
            kind: record.kind,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedRegistry {
    version: u32,
    files: BTreeMap<String, SharedFileRecord>,
}

impl Default for PersistedRegistry {
    fn default() -> Self {
        Self {
            version: REGISTRY_SCHEMA_VERSION,
            files: BTreeMap::new(),
        }
    }
}

/// Thread-safe, atomically persisted registry of shared files.
pub struct FileRegistry {
    storage_path: Option<PathBuf>,
    state: Mutex<PersistedRegistry>,
}

impl std::fmt::Debug for FileRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileRegistry")
            .field("storage_path", &self.storage_path)
            .finish_non_exhaustive()
    }
}

impl FileRegistry {
    /// Opens or initializes the registry at `storage_path`.
    /// Missing files start empty; unreadable/corrupt JSON starts empty with a
    /// warning on stderr so node startup is never blocked.
    pub fn load(storage_path: impl Into<PathBuf>) -> Self {
        let storage_path = storage_path.into();
        let state = match fs::read(&storage_path) {
            Ok(bytes) => match serde_json::from_slice::<PersistedRegistry>(&bytes) {
                Ok(parsed) => parsed,
                Err(err) => {
                    eprintln!(
                        "shared_files registry at {} is unreadable ({err}); starting empty",
                        storage_path.display()
                    );
                    PersistedRegistry::default()
                }
            },
            Err(err) if err.kind() == io::ErrorKind::NotFound => PersistedRegistry::default(),
            Err(err) => {
                eprintln!(
                    "could not read shared_files registry at {} ({err}); starting empty",
                    storage_path.display()
                );
                PersistedRegistry::default()
            }
        };
        Self {
            storage_path: Some(storage_path),
            state: Mutex::new(state),
        }
    }

    /// Convenience helper for `<config_dir>/shared_files.json`.
    pub fn in_dir(config_dir: impl AsRef<Path>) -> Self {
        Self::load(config_dir.as_ref().join(SHARED_FILES_FILENAME))
    }

    /// In-memory registry (used by tests or when no persistence path is configured).
    pub fn in_memory() -> Self {
        Self {
            storage_path: None,
            state: Mutex::new(PersistedRegistry::default()),
        }
    }

    pub fn storage_path(&self) -> Option<&Path> {
        self.storage_path.as_deref()
    }

    /// Registers a canonical local regular file under a fresh opaque `file_id`
    /// and persists the updated registry atomically.
    pub fn register(
        &self,
        canonical_path: PathBuf,
        name: String,
        mime: String,
        size: u64,
        mtime_ms: u64,
    ) -> io::Result<SharedFileMeta> {
        let kind = SharedFileKind::from_mime(&mime);
        let safe_name = sanitize_display_name(&name, &canonical_path);
        let now_ms = unix_now_ms();
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let file_id = loop {
            let candidate = generate_file_id();
            if !guard.files.contains_key(&candidate) {
                break candidate;
            }
        };
        let record = SharedFileRecord {
            file_id: file_id.clone(),
            path: canonical_path,
            name: safe_name,
            mime,
            size,
            mtime_ms,
            created_at: now_ms,
            kind,
            revoked: false,
        };
        let meta = SharedFileMeta::from(&record);
        guard.files.insert(file_id, record);
        self.save_locked(&guard)?;
        Ok(meta)
    }

    pub fn get(&self, file_id: &str) -> Option<SharedFileRecord> {
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.files.get(file_id).cloned()
    }

    /// Marks `file_id` revoked and persists. Returns `Ok(true)` if the entry
    /// existed and transitioned or was already present, `Ok(false)` if unknown.
    pub fn revoke(&self, file_id: &str) -> io::Result<bool> {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entry) = guard.files.get_mut(file_id) else {
            return Ok(false);
        };
        entry.revoked = true;
        self.save_locked(&guard)?;
        Ok(true)
    }

    pub fn list(&self) -> Vec<SharedFileRecord> {
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.files.values().cloned().collect()
    }

    fn save_locked(&self, state: &PersistedRegistry) -> io::Result<()> {
        let Some(path) = &self.storage_path else {
            return Ok(());
        };
        let bytes = serde_json::to_vec_pretty(state)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        write_private_file(path, &bytes)
    }
}

pub fn generate_file_id() -> String {
    let mut bytes = [0u8; FILE_ID_RANDOM_BYTES];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut id = String::with_capacity(FILE_ID_PREFIX.len() + bytes.len() * 2);
    id.push_str(FILE_ID_PREFIX);
    for byte in bytes {
        let _ = write!(&mut id, "{byte:02x}");
    }
    id
}

pub fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn metadata_mtime_ms(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Ensures display names never leak directory paths or control characters.
pub fn sanitize_display_name(raw: &str, fallback_path: &Path) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let basename = cleaned
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let chosen = if basename.is_empty() {
        fallback_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "file".to_string())
    } else {
        basename
    };
    chosen.chars().take(MAX_DISPLAY_NAME_CHARS).collect()
}

/// Detects MIME type from up to the first 32 magic bytes, falling back to
/// the file extension and finally `application/octet-stream`.
pub fn detect_mime(path: &Path, header: &[u8]) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());

    // Magic-byte sniffing for common audio, video, image and PDF formats.
    if header.starts_with(b"%PDF-") {
        return "application/pdf";
    }
    if header.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return "image/png";
    }
    if header.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        return "image/gif";
    }
    if header.len() >= 12 && &header[0..4] == b"RIFF" {
        return match &header[8..12] {
            b"WAVE" => "audio/wav",
            b"WEBP" => "image/webp",
            b"AVI " => "video/x-msvideo",
            _ => mime_from_extension(ext.as_deref()),
        };
    }
    if header.starts_with(b"fLaC") {
        return "audio/flac";
    }
    if header.starts_with(b"OggS") {
        return match ext.as_deref() {
            Some("ogv") => "video/ogg",
            Some("opus") => "audio/opus",
            _ => "audio/ogg",
        };
    }
    if header.starts_with(b"ID3") {
        return "audio/mpeg";
    }
    if header.len() >= 2 && header[0] == 0xFF {
        match header[1] {
            0xFB | 0xF3 | 0xF2 => return "audio/mpeg",
            0xF1 | 0xF9 => return "audio/aac",
            _ => {}
        }
    }
    if header.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return match ext.as_deref() {
            Some("mkv") => "video/x-matroska",
            Some("weba") => "audio/webm",
            _ => "video/webm",
        };
    }
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        return match &header[8..12] {
            b"M4A " | b"M4B " | b"mp4a" => "audio/mp4",
            b"qt  " => "video/quicktime",
            b"isom" | b"iso2" | b"mp41" | b"mp42" | b"avc1" | b"M4V " => "video/mp4",
            _ => mime_from_extension(ext.as_deref()),
        };
    }

    mime_from_extension(ext.as_deref())
}

fn mime_from_extension(ext: Option<&str>) -> &'static str {
    match ext {
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("m4a") | Some("m4b") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("ogg") | Some("oga") => "audio/ogg",
        Some("opus") => "audio/opus",
        Some("flac") => "audio/flac",
        Some("weba") => "audio/webm",
        Some("mp4") | Some("m4v") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        Some("ogv") => "video/ogg",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("md") | Some("markdown") => "text/markdown; charset=utf-8",
        Some("txt") | Some("log") => "text/plain; charset=utf-8",
        Some("json") => "application/json",
        Some("csv") => "text/csv; charset=utf-8",
        Some("xml") => "application/xml",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_persists_reloads_revokes_and_hides_path_from_meta() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("shared_files.json");
        let secret_file = dir.path().join("notes").join("demo.mp3");

        let reg = FileRegistry::load(&path);
        let meta = reg
            .register(
                secret_file.clone(),
                "demo.mp3".to_string(),
                "audio/mpeg".to_string(),
                42_000,
                1_700_000_000_000,
            )
            .expect("register");

        assert!(meta.file_id.starts_with("fl_"));
        assert_eq!(meta.file_id.len(), 3 + FILE_ID_RANDOM_BYTES * 2);
        assert_eq!(meta.kind, SharedFileKind::Audio);

        let meta_json = serde_json::to_value(&meta).expect("serialize meta");
        assert!(meta_json.get("path").is_none(), "meta must never leak path");
        assert!(meta_json.get("revoked").is_none());

        // Distinct registrations produce distinct opaque IDs.
        let meta2 = reg
            .register(
                secret_file.clone(),
                "demo.mp3".to_string(),
                "audio/mpeg".to_string(),
                42_000,
                1_700_000_000_000,
            )
            .expect("register second");
        assert_ne!(meta.file_id, meta2.file_id);

        // Reload from disk and verify persistence.
        let reloaded = FileRegistry::load(&path);
        let entry = reloaded.get(&meta.file_id).expect("persisted record");
        assert_eq!(entry.path, secret_file);
        assert!(!entry.revoked);

        assert!(reloaded.revoke(&meta.file_id).expect("revoke"));
        assert!(!reloaded.revoke("fl_missing").expect("revoke missing"));

        let after_revoke = FileRegistry::load(&path);
        assert!(after_revoke.get(&meta.file_id).expect("entry").revoked);
        assert!(!after_revoke.get(&meta2.file_id).expect("entry2").revoked);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("meta").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "shared_files.json must be 0600");
        }
    }

    #[test]
    fn corrupt_registry_starts_empty() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("shared_files.json");
        fs::write(&path, b"{not valid json").expect("write");
        let reg = FileRegistry::load(&path);
        assert!(reg.list().is_empty());
    }

    #[test]
    fn mime_sniffing_and_extension_fallback() {
        assert_eq!(detect_mime(Path::new("x.bin"), b"%PDF-1.7\n"), "application/pdf");
        assert_eq!(
            detect_mime(Path::new("x.bin"), &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(detect_mime(Path::new("x.bin"), &[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(detect_mime(Path::new("x.bin"), b"GIF89a"), "image/gif");
        assert_eq!(detect_mime(Path::new("x.bin"), b"RIFF\x00\x00\x00\x00WAVEfmt "), "audio/wav");
        assert_eq!(detect_mime(Path::new("x.bin"), b"RIFF\x00\x00\x00\x00WEBPVP8 "), "image/webp");
        assert_eq!(detect_mime(Path::new("x.bin"), b"fLaC\x00\x00"), "audio/flac");
        assert_eq!(detect_mime(Path::new("x.ogg"), b"OggS\x00"), "audio/ogg");
        assert_eq!(detect_mime(Path::new("x.ogv"), b"OggS\x00"), "video/ogg");
        assert_eq!(detect_mime(Path::new("x.bin"), b"ID3\x04\x00"), "audio/mpeg");
        assert_eq!(detect_mime(Path::new("x.bin"), &[0xFF, 0xFB, 0x90, 0x00]), "audio/mpeg");
        assert_eq!(detect_mime(Path::new("x.bin"), &[0xFF, 0xF1, 0x50, 0x00]), "audio/aac");
        assert_eq!(detect_mime(Path::new("x.bin"), b"\x00\x00\x00\x18ftypM4A "), "audio/mp4");
        assert_eq!(detect_mime(Path::new("x.bin"), b"\x00\x00\x00\x18ftypisom"), "video/mp4");
        assert_eq!(detect_mime(Path::new("x.bin"), b"\x00\x00\x00\x18ftypqt  "), "video/quicktime");
        assert_eq!(detect_mime(Path::new("clip.webm"), &[0x1A, 0x45, 0xDF, 0xA3]), "video/webm");

        // Extension fallback
        assert_eq!(detect_mime(Path::new("track.MP3"), b""), "audio/mpeg");
        assert_eq!(detect_mime(Path::new("page.html"), b"<html>"), "text/html; charset=utf-8");
        assert_eq!(detect_mime(Path::new("README.md"), b"# hi"), "text/markdown; charset=utf-8");
        assert_eq!(detect_mime(Path::new("data.csv"), b"a,b\n"), "text/csv; charset=utf-8");
        assert_eq!(detect_mime(Path::new("unknown.xyz"), b"\x01\x02"), "application/octet-stream");

        assert_eq!(SharedFileKind::from_mime("text/html; charset=utf-8"), SharedFileKind::Html);
        assert_eq!(SharedFileKind::from_mime("text/markdown; charset=utf-8"), SharedFileKind::Markdown);
        assert_eq!(SharedFileKind::from_mime("application/json"), SharedFileKind::Text);
        assert_eq!(SharedFileKind::from_mime("application/octet-stream"), SharedFileKind::Other);
    }

    #[test]
    fn sanitize_display_name_strips_directories_and_control_chars() {
        assert_eq!(
            sanitize_display_name("/Users/alice/secret/song.mp3", Path::new("/tmp/a.mp3")),
            "song.mp3"
        );
        assert_eq!(
            sanitize_display_name("C:\\Users\\alice\\demo.wav", Path::new("/tmp/a.wav")),
            "demo.wav"
        );
        assert_eq!(
            sanitize_display_name("   \n  ", Path::new("/tmp/fallback.pdf")),
            "fallback.pdf"
        );
    }
}

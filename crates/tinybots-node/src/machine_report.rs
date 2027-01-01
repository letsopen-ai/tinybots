//! Machine inventory and system-stats probing for the desktop node.
//!
//! Probes:
//! 1. Which local coding-agent CLIs are actually installed on the user's PATH
//!    (presence check only; never executes the agents).
//! 2. Optional compact system stats from TinyStats (`TinyStats --diagnose`)
//!    when installed. Never launches TinyStats without `--diagnose`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tinybots_protocol::{
    AgentUsageId, Frame, MachineCpuStats, MachineGpuStats, MachineMemoryStats, MachineNetworkStats,
    MachineSensorStats, MachineSmartDiskStats, MachineStatsSource, MachineSystemStats,
};

use crate::agent_usage::now_unix_ms;
use crate::executors::ProgramResolver;

/// Default periodic refresh interval for `machine_report` frames.
pub const DEFAULT_MACHINE_REPORT_INTERVAL: Duration = Duration::from_secs(45);
/// Maximum time allowed for `TinyStats --diagnose` before aborting it.
pub const DEFAULT_TINY_STATS_TIMEOUT: Duration = Duration::from_secs(10);

const AGENT_PROBES: &[(AgentUsageId, &str)] = &[
    (AgentUsageId::Codex, "codex"),
    (AgentUsageId::Claude, "claude"),
    (AgentUsageId::Antigravity, "agy"),
    (AgentUsageId::Opencode, "opencode"),
    (AgentUsageId::Pi, "pi"),
    (AgentUsageId::Grok, "grok"),
];

const TINY_STATS_PATH_NAMES: &[&str] = &["tiny-stats", "tinystats", "TinyStats"];

/// Snapshot returned by probing this computer.
#[derive(Debug, Clone, PartialEq)]
pub struct MachineReportSnapshot {
    pub agents: Vec<AgentUsageId>,
    pub stats: Option<MachineSystemStats>,
}

/// Shared prober handle owned by desktop/service and used by the WS client.
#[derive(Clone)]
pub struct MachineReportLink {
    resolver: ProgramResolver,
    tiny_stats_override: Option<PathBuf>,
    refresh_interval: Duration,
    tiny_stats_timeout: Duration,
}

impl std::fmt::Debug for MachineReportLink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MachineReportLink")
            .field("tiny_stats_override", &self.tiny_stats_override)
            .field("refresh_interval", &self.refresh_interval)
            .field("tiny_stats_timeout", &self.tiny_stats_timeout)
            .finish()
    }
}

impl Default for MachineReportLink {
    fn default() -> Self {
        Self::new()
    }
}

impl MachineReportLink {
    pub fn new() -> Self {
        let resolver = ProgramResolver::login_default();
        resolver.start_warmup();
        Self::with_resolver(resolver)
    }

    pub fn with_resolver(resolver: ProgramResolver) -> Self {
        Self {
            resolver,
            tiny_stats_override: None,
            refresh_interval: DEFAULT_MACHINE_REPORT_INTERVAL,
            tiny_stats_timeout: DEFAULT_TINY_STATS_TIMEOUT,
        }
    }

    pub fn with_tiny_stats_path(mut self, path: impl Into<PathBuf>) -> Self {
        self.tiny_stats_override = Some(path.into());
        self
    }

    pub fn with_refresh_interval(mut self, interval: Duration) -> Self {
        self.refresh_interval = interval;
        self
    }

    pub fn with_tiny_stats_timeout(mut self, timeout: Duration) -> Self {
        self.tiny_stats_timeout = timeout;
        self
    }

    pub fn refresh_interval(&self) -> Duration {
        self.refresh_interval
    }

    /// Probes which local coding agent CLIs exist on PATH (fixed order; never runs them).
    pub async fn probe_agents(&self) -> Vec<AgentUsageId> {
        let mut found = Vec::with_capacity(AGENT_PROBES.len());
        for &(agent_id, binary) in AGENT_PROBES {
            if self.resolver.resolve_async(binary).await.is_some() {
                found.push(agent_id);
            }
        }
        found
    }

    async fn resolve_tiny_stats(&self) -> Option<PathBuf> {
        if let Some(override_path) = &self.tiny_stats_override {
            return is_executable_file(override_path).then(|| override_path.clone());
        }

        #[cfg(target_os = "macos")]
        {
            let system_app = PathBuf::from("/Applications/TinyStats.app/Contents/MacOS/TinyStats");
            if is_executable_file(&system_app) {
                return Some(system_app);
            }
            if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
                let user_app =
                    PathBuf::from(home).join("Applications/TinyStats.app/Contents/MacOS/TinyStats");
                if is_executable_file(&user_app) {
                    return Some(user_app);
                }
            }
        }

        for &name in TINY_STATS_PATH_NAMES {
            if let Some(path) = self.resolver.resolve_async(name).await {
                return Some(path);
            }
        }
        None
    }

    /// Runs `TinyStats --diagnose` with a bounded timeout and parses its summary lines.
    /// Returns `None` when TinyStats is absent, fails, times out, or emits no stats.
    pub async fn probe_tiny_stats(&self) -> Option<MachineSystemStats> {
        let binary = self.resolve_tiny_stats().await?;
        let mut cmd = tokio::process::Command::new(&binary);
        // TinyStats launches its GUI and hangs if run without `--diagnose`.
        cmd.arg("--diagnose")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        crate::configure_background_tokio_command(&mut cmd);

        let child = cmd.spawn().ok()?;
        let output = tokio::time::timeout(self.tiny_stats_timeout, child.wait_with_output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_tiny_stats_diagnose_at(&stdout, now_unix_ms())
    }

    pub async fn probe(&self) -> MachineReportSnapshot {
        let (agents, stats) = tokio::join!(self.probe_agents(), self.probe_tiny_stats());
        MachineReportSnapshot { agents, stats }
    }

    pub async fn build_frame(&self, machine_id: &str) -> Frame {
        let snapshot = self.probe().await;
        Frame::MachineReport {
            m: machine_id.to_string(),
            agents: snapshot.agents,
            stats: snapshot.stats,
        }
    }
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && (meta.permissions().mode() & 0o111 != 0),
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// Parses `TinyStats --diagnose` stdout into a compact `MachineSystemStats` summary,
/// using the current wall-clock timestamp for `measured_at`.
pub fn parse_tiny_stats_diagnose(output: &str) -> Option<MachineSystemStats> {
    parse_tiny_stats_diagnose_at(output, now_unix_ms())
}

/// Deterministic variant of `parse_tiny_stats_diagnose` with an explicit `measured_at` timestamp.
pub fn parse_tiny_stats_diagnose_at(output: &str, measured_at: u64) -> Option<MachineSystemStats> {
    let mut cpu: Option<MachineCpuStats> = None;
    let mut memory: Option<MachineMemoryStats> = None;
    let mut gpus: Vec<MachineGpuStats> = Vec::new();
    let mut network: Option<MachineNetworkStats> = None;
    let mut volumes: Option<u32> = None;
    let mut physical_disks: Option<u32> = None;
    let mut smart: Vec<MachineSmartDiskStats> = Vec::new();
    let mut processes: Option<u32> = None;
    let mut sensors: Option<MachineSensorStats> = None;
    let mut sampler_ms: Option<f64> = None;

    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        // Ignore empty lines and indented per-core / per-sensor detail lines.
        if line.is_empty() || line.starts_with(char::is_whitespace) {
            continue;
        }
        if let Some(rest) = line.strip_prefix("CPU:") {
            if let Some(parsed) = parse_cpu_line(rest) {
                cpu = Some(parsed);
            }
        } else if let Some(rest) = line.strip_prefix("Memory:") {
            if let Some(parsed) = parse_memory_line(rest) {
                memory = Some(parsed);
            }
        } else if let Some(rest) = line.strip_prefix("GPU:") {
            if let Some(parsed) = parse_gpu_line(rest) {
                gpus.push(parsed);
            }
        } else if let Some(rest) = line.strip_prefix("Network:") {
            if let Some(parsed) = parse_network_line(rest) {
                network = Some(parsed);
            }
        } else if let Some(rest) = line.strip_prefix("Volumes:") {
            let (v, d) = parse_volumes_line(rest);
            if v.is_some() {
                volumes = v;
            }
            if d.is_some() {
                physical_disks = d;
            }
        } else if let Some(rest) = line.strip_prefix("SMART:") {
            if let Some(parsed) = parse_smart_line(rest) {
                smart.push(parsed);
            }
        } else if let Some(rest) = line.strip_prefix("Processes:") {
            if let Some(n) = parse_leading_u32(rest) {
                processes = Some(n);
            }
        } else if let Some(rest) = line.strip_prefix("Sensors:") {
            if let Some(parsed) = parse_sensors_line(rest) {
                sensors = Some(parsed);
            }
        } else if let Some(rest) = line.strip_prefix("Sampler:")
            && let Some(ms) = parse_duration_ms(rest)
        {
            sampler_ms = Some(ms);
        }
    }

    let has_any = cpu.is_some()
        || memory.is_some()
        || !gpus.is_empty()
        || network.is_some()
        || volumes.is_some()
        || physical_disks.is_some()
        || !smart.is_empty()
        || processes.is_some()
        || sensors.is_some()
        || sampler_ms.is_some();

    if !has_any {
        return None;
    }

    Some(MachineSystemStats {
        source: MachineStatsSource::TinyStats,
        measured_at,
        cpu,
        memory,
        gpu: (!gpus.is_empty()).then_some(gpus),
        network,
        volumes,
        physical_disks,
        smart: (!smart.is_empty()).then_some(smart),
        processes,
        sensors,
        sampler_ms,
    })
}

fn parse_pct_u8(segment: &str) -> Option<u8> {
    let trimmed = segment.trim();
    let num_str = trimmed.strip_suffix('%')?.trim();
    let val: f64 = num_str.parse().ok()?;
    if !val.is_finite() || val < 0.0 {
        return None;
    }
    Some(val.clamp(0.0, 100.0).round() as u8)
}

fn parse_leading_u32(text: &str) -> Option<u32> {
    let token = text.trim().split_whitespace().next()?;
    token.parse::<u32>().ok()
}

fn parse_cpu_line(rest: &str) -> Option<MachineCpuStats> {
    let mut usage_pct = None;
    let mut cores = None;
    for seg in rest.split('·') {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if usage_pct.is_none()
            && let Some(pct) = parse_pct_u8(seg)
        {
            usage_pct = Some(pct);
        } else if cores.is_none()
            && seg.to_ascii_lowercase().contains("core")
            && let Some(n) = parse_leading_u32(seg)
        {
            cores = Some(n);
        }
    }
    (usage_pct.is_some() || cores.is_some()).then_some(MachineCpuStats { usage_pct, cores })
}

fn parse_byte_size(text: &str) -> Option<u64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let split_idx = trimmed
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(trimmed.len());
    let num_str = trimmed[..split_idx].trim();
    let unit = trimmed[split_idx..].trim();
    let val: f64 = num_str.parse().ok()?;
    if !val.is_finite() || val < 0.0 {
        return None;
    }
    let multiplier: f64 = match unit {
        "B" | "b" => 1.0,
        "KiB" => 1024.0,
        "MiB" => 1024.0 * 1024.0,
        "GiB" => 1024.0 * 1024.0 * 1024.0,
        "TiB" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        "PiB" => 1024.0 * 1024.0 * 1024.0 * 1024.0 * 1024.0,
        "KB" | "kB" => 1_000.0,
        "MB" => 1_000_000.0,
        "GB" => 1_000_000_000.0,
        "TB" => 1_000_000_000_000.0,
        "PB" => 1_000_000_000_000_000.0,
        _ => return None,
    };
    let bytes = val * multiplier;
    if !bytes.is_finite() || bytes < 0.0 || bytes > u64::MAX as f64 {
        return None;
    }
    Some(bytes.round() as u64)
}

fn parse_memory_line(rest: &str) -> Option<MachineMemoryStats> {
    let mut used_bytes = None;
    let mut total_bytes = None;
    let mut pressure = None;

    for seg in rest.split('·') {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if let Some((left, right)) = seg.split_once('/') {
            if used_bytes.is_none() {
                used_bytes = parse_byte_size(left);
            }
            if total_bytes.is_none() {
                total_bytes = parse_byte_size(right);
            }
        } else if pressure.is_none() {
            pressure = Some(seg.to_string());
        }
    }

    (used_bytes.is_some() || total_bytes.is_some() || pressure.is_some()).then_some(
        MachineMemoryStats {
            used_bytes,
            total_bytes,
            pressure,
        },
    )
}

fn parse_gpu_line(rest: &str) -> Option<MachineGpuStats> {
    let mut name = None;
    let mut usage_pct = None;
    let mut cores = None;

    for seg in rest.split('·') {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if usage_pct.is_none()
            && let Some(pct) = parse_pct_u8(seg)
        {
            usage_pct = Some(pct);
        } else if cores.is_none()
            && seg.to_ascii_lowercase().contains("core")
            && let Some(n) = parse_leading_u32(seg)
        {
            cores = Some(n);
        } else if name.is_none() {
            name = Some(seg.to_string());
        }
    }

    (name.is_some() || usage_pct.is_some() || cores.is_some()).then_some(MachineGpuStats {
        name,
        usage_pct,
        cores,
    })
}

fn parse_network_line(rest: &str) -> Option<MachineNetworkStats> {
    let trimmed = rest.trim();
    if trimmed.is_empty() {
        return None;
    }
    let down_pos = trimmed.find('↓');
    let up_pos = trimmed.find('↑');
    let first_arrow = match (down_pos, up_pos) {
        (Some(d), Some(u)) => Some(d.min(u)),
        (Some(d), None) => Some(d),
        (None, Some(u)) => Some(u),
        (None, None) => None,
    };

    let interface = match first_arrow {
        Some(pos) => {
            let prefix = trimmed[..pos].trim().trim_end_matches('·').trim();
            (!prefix.is_empty()).then(|| prefix.to_string())
        }
        None => {
            let first = trimmed.split('·').next().unwrap_or("").trim();
            (!first.is_empty()).then(|| first.to_string())
        }
    };

    let extract_after = |start: usize, arrow: char| -> Option<String> {
        let after = &trimmed[start + arrow.len_utf8()..];
        let end = after.find(['↓', '↑', '·']).unwrap_or(after.len());
        let val = after[..end].trim();
        (!val.is_empty()).then(|| val.to_string())
    };

    let down = down_pos.and_then(|pos| extract_after(pos, '↓'));
    let up = up_pos.and_then(|pos| extract_after(pos, '↑'));

    (interface.is_some() || down.is_some() || up.is_some()).then_some(MachineNetworkStats {
        interface,
        down,
        up,
    })
}

fn parse_volumes_line(rest: &str) -> (Option<u32>, Option<u32>) {
    let mut volumes = None;
    let mut physical_disks = None;
    for (idx, seg) in rest.split('·').enumerate() {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if idx == 0 {
            volumes = parse_leading_u32(seg);
        } else if let Some((k, v)) = seg.split_once(':')
            && k.trim().eq_ignore_ascii_case("physical disks")
        {
            physical_disks = parse_leading_u32(v);
        }
    }
    (volumes, physical_disks)
}

fn parse_temperature_c(segment: &str) -> Option<f64> {
    let trimmed = segment.trim();
    let num_str = trimmed
        .strip_suffix("°C")
        .or_else(|| trimmed.strip_suffix("°c"))?;
    let val: f64 = num_str.trim().parse().ok()?;
    val.is_finite().then_some(val)
}

fn parse_smart_line(rest: &str) -> Option<MachineSmartDiskStats> {
    let mut segments = rest.split('·').map(str::trim).filter(|s| !s.is_empty());
    let name = segments.next()?.to_string();
    let mut status = None;
    let mut temperature_c = None;

    for seg in segments {
        if let Some(temp) = parse_temperature_c(seg) {
            temperature_c = Some(temp);
        } else if seg.to_ascii_lowercase().contains("temperature") {
            // e.g. "temperature unavailable" -> leave temperature_c None
        } else if status.is_none() {
            status = Some(seg.to_string());
        }
    }

    Some(MachineSmartDiskStats {
        name,
        status,
        temperature_c,
    })
}

fn parse_sensors_line(rest: &str) -> Option<MachineSensorStats> {
    let mut count = None;
    let mut batteries = None;
    let mut peripherals = None;

    for (idx, seg) in rest.split('·').enumerate() {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if idx == 0 {
            count = parse_leading_u32(seg);
        } else if let Some((k, v)) = seg.split_once(':') {
            let key = k.trim();
            if key.eq_ignore_ascii_case("batteries") {
                batteries = parse_leading_u32(v);
            } else if key.eq_ignore_ascii_case("peripherals") {
                peripherals = parse_leading_u32(v);
            }
        }
    }

    (count.is_some() || batteries.is_some() || peripherals.is_some()).then_some(
        MachineSensorStats {
            count,
            batteries,
            peripherals,
        },
    )
}

fn parse_duration_ms(rest: &str) -> Option<f64> {
    let trimmed = rest.trim();
    if let Some(num) = trimmed.strip_suffix("ms") {
        let val: f64 = num.trim().parse().ok()?;
        return (val.is_finite() && val >= 0.0).then_some(val);
    }
    if let Some(num) = trimmed.strip_suffix('s') {
        let val: f64 = num.trim().parse().ok()?;
        let ms = val * 1000.0;
        return (ms.is_finite() && ms >= 0.0).then_some(ms);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_DIAGNOSE: &str = "\
TinyStats diagnostics (local only)
CPU: 16% · 16 cores
  core 0: 12%
  core 1: 20%
Memory: 40 GiB / 64 GiB · Normal
  wired: 8 GiB
GPU: Apple M4 Max · 61% · 40 shader cores
Network: en0 ↓1.2 MiB/s ↑17 KiB/s
Network configuration: IPv4 en0 · IPv6 none · 20 local addresses
Volumes: 1 · physical disks: 3
  disk0: APPLE SSD
SMART: APPLE SSD AP1024Z disk0 · No critical warnings · 37.9°C
SMART: Built In SDXC Reader  · SMART not exposed by this connection · temperature unavailable
Processes: 20 retained top entries
  12345 TinyStats 1.2%
Sensors: 128 · batteries: 1 · peripherals: 0
  SOC MTR Temp Sensor0: 41.2°C
Sampler: 12.36ms
FutureSummaryLine: ignored cleanly
";

    #[test]
    fn parses_real_tiny_stats_diagnose_fixture_and_ignores_indented_lines() {
        let measured_at = 1_798_372_800_000u64;
        let stats = parse_tiny_stats_diagnose_at(SAMPLE_DIAGNOSE, measured_at)
            .expect("should parse fixture");

        assert_eq!(stats.source, MachineStatsSource::TinyStats);
        assert_eq!(stats.measured_at, measured_at);
        assert_eq!(
            stats.cpu,
            Some(MachineCpuStats {
                usage_pct: Some(16),
                cores: Some(16),
            })
        );
        assert_eq!(
            stats.memory,
            Some(MachineMemoryStats {
                used_bytes: Some(40 * 1024 * 1024 * 1024),
                total_bytes: Some(64 * 1024 * 1024 * 1024),
                pressure: Some("Normal".to_string()),
            })
        );
        assert_eq!(
            stats.gpu,
            Some(vec![MachineGpuStats {
                name: Some("Apple M4 Max".to_string()),
                usage_pct: Some(61),
                cores: Some(40),
            }])
        );
        assert_eq!(
            stats.network,
            Some(MachineNetworkStats {
                interface: Some("en0".to_string()),
                down: Some("1.2 MiB/s".to_string()),
                up: Some("17 KiB/s".to_string()),
            })
        );
        assert_eq!(stats.volumes, Some(1));
        assert_eq!(stats.physical_disks, Some(3));
        assert_eq!(
            stats.smart,
            Some(vec![
                MachineSmartDiskStats {
                    name: "APPLE SSD AP1024Z disk0".to_string(),
                    status: Some("No critical warnings".to_string()),
                    temperature_c: Some(37.9),
                },
                MachineSmartDiskStats {
                    name: "Built In SDXC Reader".to_string(),
                    status: Some("SMART not exposed by this connection".to_string()),
                    temperature_c: None,
                },
            ])
        );
        assert_eq!(stats.processes, Some(20));
        assert_eq!(
            stats.sensors,
            Some(MachineSensorStats {
                count: Some(128),
                batteries: Some(1),
                peripherals: Some(0),
            })
        );
        assert_eq!(stats.sampler_ms, Some(12.36));

        // Round-trip through protocol Frame validation and JSON serialization.
        let frame = Frame::MachineReport {
            m: "m_1".to_string(),
            agents: vec![AgentUsageId::Codex, AgentUsageId::Claude],
            stats: Some(stats),
        };
        let json = frame.to_json_string().expect("serialize machine_report");
        let reparsed = Frame::from_json_str(&json).expect("parse machine_report");
        assert_eq!(reparsed, frame);
    }

    #[test]
    fn returns_none_for_empty_header_only_or_garbage_output() {
        assert!(parse_tiny_stats_diagnose_at("", 1).is_none());
        assert!(parse_tiny_stats_diagnose_at("TinyStats diagnostics (local only)\n", 1).is_none());
        assert!(parse_tiny_stats_diagnose_at("  CPU: 16% · 16 cores\n", 1).is_none());
        assert!(parse_tiny_stats_diagnose_at("garbage\nmore garbage\n", 1).is_none());
    }

    #[test]
    fn parses_byte_sizes_across_binary_and_decimal_units() {
        assert_eq!(parse_byte_size("512 B"), Some(512));
        assert_eq!(parse_byte_size("2 KiB"), Some(2 * 1024));
        assert_eq!(parse_byte_size("1.5 MiB"), Some(1_572_864));
        assert_eq!(parse_byte_size("40 GiB"), Some(42_949_672_960));
        assert_eq!(parse_byte_size("1 TiB"), Some(1_099_511_627_776));
        assert_eq!(parse_byte_size("500 MB"), Some(500_000_000));
        assert_eq!(parse_byte_size("16 GB"), Some(16_000_000_000));
        assert_eq!(parse_byte_size("nope"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probes_installed_agent_executables_in_fixed_order_without_running_them() {
        use std::ffi::OsString;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        for name in ["claude", "agy", "grok"] {
            let path = dir.path().join(name);
            // If accidentally executed, this would fail or write a marker.
            fs::write(&path, "#!/bin/sh\nexit 99\n").expect("write fake bin");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod");
        }
        // Non-executable file named `codex` must NOT be reported.
        let non_exec = dir.path().join("codex");
        fs::write(&non_exec, "not executable").expect("write non_exec");
        fs::set_permissions(&non_exec, fs::Permissions::from_mode(0o644)).expect("chmod 644");

        let resolver = ProgramResolver::explicit(OsString::from(dir.path().as_os_str()));
        let link = MachineReportLink::with_resolver(resolver)
            .with_tiny_stats_path(dir.path().join("missing-tiny-stats"));

        let agents = link.probe_agents().await;
        assert_eq!(
            agents,
            vec![
                AgentUsageId::Claude,
                AgentUsageId::Antigravity,
                AgentUsageId::Grok,
            ]
        );
        assert!(link.probe_tiny_stats().await.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probes_tiny_stats_diagnose_script_and_handles_failures() {
        use std::ffi::OsString;
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let ok_script = dir.path().join("fake-tinystats");
        fs::write(
            &ok_script,
            format!(
                "#!/bin/sh\nif [ \"$1\" != \"--diagnose\" ]; then exit 42; fi\ncat <<'EOF'\n{SAMPLE_DIAGNOSE}EOF\n"
            ),
        )
        .expect("write ok script");
        fs::set_permissions(&ok_script, fs::Permissions::from_mode(0o755)).expect("chmod");

        let link = MachineReportLink::with_resolver(ProgramResolver::explicit(OsString::from(
            dir.path().as_os_str(),
        )))
        .with_tiny_stats_path(&ok_script);

        let stats = link
            .probe_tiny_stats()
            .await
            .expect("stats from fake script");
        assert_eq!(stats.cpu.as_ref().and_then(|c| c.usage_pct), Some(16));
        assert_eq!(stats.volumes, Some(1));
        assert_eq!(stats.physical_disks, Some(3));
        assert_eq!(stats.sampler_ms, Some(12.36));

        // Non-zero exit must gracefully return None.
        let fail_script = dir.path().join("failing-tinystats");
        fs::write(&fail_script, "#!/bin/sh\nexit 1\n").expect("write fail script");
        fs::set_permissions(&fail_script, fs::Permissions::from_mode(0o755)).expect("chmod");
        let failing_link = MachineReportLink::with_resolver(ProgramResolver::explicit(
            OsString::from(dir.path().as_os_str()),
        ))
        .with_tiny_stats_path(&fail_script);
        assert!(failing_link.probe_tiny_stats().await.is_none());
    }
}

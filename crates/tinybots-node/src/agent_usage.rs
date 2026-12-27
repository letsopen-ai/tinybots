//! Local agent availability and limit-signal tracker for the desktop node.
//!
//! Records ONLY what tinybots' own executed agent runs reveal (token counts +
//! structured limit/rate-limit/signed-out errors). Never runs active balance
//! probes, never opens agent credential folders, and never stores or transmits
//! free-text outputs, prompts, paths, or error messages.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use tinybots_protocol::{
    AgentReadyState, AgentUsageConfidence, AgentUsageEntry, AgentUsageId, AgentUsageSource,
    AgentUsageStatus, Frame,
};
use tokio::sync::watch;

/// Rolling window for tinybots' own observed token totals (24 hours).
pub const ROLLING_TOKENS_WINDOW_MS: u64 = 24 * 60 * 60 * 1000;
/// Minimum interval between non-exhausted updates for the same agent (5 minutes).
pub const MIN_REPORT_INTERVAL_MS: u64 = 5 * 60 * 1000;
/// Expiry window for stderr-only low-confidence exhausted signals (30 minutes).
pub const LOW_CONFIDENCE_EXHAUSTED_TTL_MS: u64 = 30 * 60 * 1000;

pub fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Rounds a percentage down to the nearest 10 (clamped to `0..=100`).
pub fn round_down_10(pct: u8) -> u8 {
    let clamped = pct.min(100);
    (clamped / 10) * 10
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentRunObservation {
    pub agent_id: AgentUsageId,
    pub ready: AgentReadyState,
    pub status: AgentUsageStatus,
    pub remaining_pct: Option<u8>,
    pub used_tokens: Option<u64>,
    pub reset_at: Option<u64>,
    pub source: AgentUsageSource,
    pub confidence: AgentUsageConfidence,
}

#[derive(Debug, Clone)]
struct AgentRecord {
    ready: AgentReadyState,
    status: AgentUsageStatus,
    remaining_pct: Option<u8>,
    reset_at: Option<u64>,
    source: AgentUsageSource,
    confidence: AgentUsageConfidence,
    measured_at: u64,
    token_samples: VecDeque<(u64, u64)>,
}

impl AgentRecord {
    fn prune_tokens(&mut self, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(ROLLING_TOKENS_WINDOW_MS);
        while let Some(&(ts, _)) = self.token_samples.front() {
            if ts < cutoff {
                self.token_samples.pop_front();
            } else {
                break;
            }
        }
    }

    fn rolling_used_tokens(&self, now_ms: u64) -> Option<u64> {
        let cutoff = now_ms.saturating_sub(ROLLING_TOKENS_WINDOW_MS);
        let sum: u64 = self
            .token_samples
            .iter()
            .filter(|(ts, _)| *ts >= cutoff)
            .fold(0u64, |acc, (_, tokens)| acc.saturating_add(*tokens));
        (sum > 0).then_some(sum)
    }

    fn effective_entry(&self, agent_id: AgentUsageId, now_ms: u64) -> AgentUsageEntry {
        let expired_exhausted = self.status == AgentUsageStatus::Exhausted
            && self.reset_at.is_some_and(|reset| reset <= now_ms);
        let (status, reset_at, remaining_pct) = if expired_exhausted {
            (AgentUsageStatus::Unknown, None, None)
        } else {
            (self.status, self.reset_at, self.remaining_pct)
        };
        AgentUsageEntry {
            agent_id,
            ready: self.ready,
            status,
            remaining_pct,
            used_tokens: self.rolling_used_tokens(now_ms),
            reset_at,
            source: self.source,
            confidence: self.confidence,
            watching: false,
            measured_at: self.measured_at,
        }
    }
}

#[derive(Debug, Default)]
struct TrackerState {
    generation: u64,
    agents: BTreeMap<AgentUsageId, AgentRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SentKey {
    ready: AgentReadyState,
    status: AgentUsageStatus,
    remaining_pct: Option<u8>,
    reset_at: Option<u64>,
}

impl SentKey {
    fn from_entry(entry: &AgentUsageEntry) -> Self {
        Self {
            ready: entry.ready,
            status: entry.status,
            remaining_pct: entry.remaining_pct,
            reset_at: entry.reset_at,
        }
    }
}

#[derive(Debug, Clone)]
struct SentSnapshot {
    key: SentKey,
    sent_at: u64,
}

/// Per-WebSocket-session deduplication & throttling state.
#[derive(Debug, Default)]
pub struct AgentUsageSession {
    sent: BTreeMap<AgentUsageId, SentSnapshot>,
}

/// Shared handle connecting local agent execution to the Hub WebSocket client.
#[derive(Debug)]
pub struct AgentUsageLink {
    state: Mutex<TrackerState>,
    tx: watch::Sender<u64>,
}

impl Default for AgentUsageLink {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentUsageLink {
    pub fn new() -> Self {
        let (tx, _) = watch::channel(0u64);
        Self {
            state: Mutex::new(TrackerState::default()),
            tx,
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.tx.subscribe()
    }

    pub fn record_not_installed(&self, agent_id: AgentUsageId, now_ms: u64) {
        self.record(
            AgentRunObservation {
                agent_id,
                ready: AgentReadyState::NotInstalled,
                status: AgentUsageStatus::Unknown,
                remaining_pct: None,
                used_tokens: None,
                reset_at: None,
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            now_ms,
        );
    }

    pub fn record_signed_out(&self, agent_id: AgentUsageId, now_ms: u64) {
        self.record(
            AgentRunObservation {
                agent_id,
                ready: AgentReadyState::SignedOut,
                status: AgentUsageStatus::Unknown,
                remaining_pct: None,
                used_tokens: None,
                reset_at: None,
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            now_ms,
        );
    }

    pub fn record(&self, obs: AgentRunObservation, now_ms: u64) {
        let generation = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let record = guard
                .agents
                .entry(obs.agent_id)
                .or_insert_with(|| AgentRecord {
                    ready: obs.ready,
                    status: obs.status,
                    remaining_pct: obs.remaining_pct.map(round_down_10),
                    reset_at: obs.reset_at,
                    source: obs.source,
                    confidence: obs.confidence,
                    measured_at: now_ms,
                    token_samples: VecDeque::new(),
                });
            record.ready = obs.ready;
            record.status = obs.status;
            record.remaining_pct = obs.remaining_pct.map(round_down_10);
            record.reset_at = obs.reset_at;
            record.source = obs.source;
            record.confidence = obs.confidence;
            record.measured_at = now_ms;
            if let Some(tokens) = obs.used_tokens
                && tokens > 0
            {
                record.token_samples.push_back((now_ms, tokens));
            }
            record.prune_tokens(now_ms);
            guard.generation = guard.generation.wrapping_add(1);
            guard.generation
        };
        let _ = self.tx.send(generation);
    }

    /// Returns the next `agent_usage` frame if any agent has a meaningful
    /// unsent change that is not throttled. Never emits an empty frame.
    pub fn take_due_frame(
        &self,
        machine_id: &str,
        session: &mut AgentUsageSession,
        now_ms: u64,
    ) -> Option<Frame> {
        let entries = {
            let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut due = Vec::new();
            for (&agent_id, record) in &guard.agents {
                let entry = record.effective_entry(agent_id, now_ms);
                let key = SentKey::from_entry(&entry);
                let should_send = match session.sent.get(&agent_id) {
                    None => true,
                    Some(prev) => {
                        if prev.key == key {
                            false
                        } else {
                            let exhausted_transition = (prev.key.status
                                == AgentUsageStatus::Exhausted)
                                != (key.status == AgentUsageStatus::Exhausted);
                            let ready_transition = prev.key.ready != key.ready;
                            exhausted_transition
                                || ready_transition
                                || now_ms.saturating_sub(prev.sent_at) >= MIN_REPORT_INTERVAL_MS
                        }
                    }
                };
                if should_send {
                    due.push(entry);
                }
            }
            due
        };

        if entries.is_empty() {
            return None;
        }
        for entry in &entries {
            session.sent.insert(
                entry.agent_id,
                SentSnapshot {
                    key: SentKey::from_entry(entry),
                    sent_at: now_ms,
                },
            );
        }
        Some(Frame::AgentUsage {
            m: machine_id.to_string(),
            agents: entries,
        })
    }

    /// Returns true if any tracked agent has an unsent change waiting on the
    /// 5-minute throttle window.
    pub fn has_deferred(&self, session: &AgentUsageSession, now_ms: u64) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for (&agent_id, record) in &guard.agents {
            let entry = record.effective_entry(agent_id, now_ms);
            let key = SentKey::from_entry(&entry);
            if let Some(prev) = session.sent.get(&agent_id)
                && prev.key != key
            {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupes_unchanged_and_throttles_non_exhausted_updates() {
        let link = AgentUsageLink::new();
        let mut session = AgentUsageSession::default();
        let t0 = 1_700_000_000_000u64;

        // Nothing observed yet -> no frame sent on connect.
        assert!(link.take_due_frame("m_1", &mut session, t0).is_none());

        // First observation sends immediately.
        link.record(
            AgentRunObservation {
                agent_id: AgentUsageId::Claude,
                ready: AgentReadyState::Yes,
                status: AgentUsageStatus::Ok,
                remaining_pct: Some(67),
                used_tokens: Some(1_500),
                reset_at: None,
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            t0,
        );
        let frame = link
            .take_due_frame("m_1", &mut session, t0)
            .expect("first frame");
        match frame {
            Frame::AgentUsage { agents, .. } => {
                assert_eq!(agents.len(), 1);
                assert_eq!(agents[0].remaining_pct, Some(60));
                assert_eq!(agents[0].used_tokens, Some(1_500));
                assert!(!agents[0].watching);
            }
            other => panic!("unexpected frame: {other:?}"),
        }

        // Same 10% bucket (64 -> 60) with more tokens -> suppressed (no change).
        link.record(
            AgentRunObservation {
                agent_id: AgentUsageId::Claude,
                ready: AgentReadyState::Yes,
                status: AgentUsageStatus::Ok,
                remaining_pct: Some(64),
                used_tokens: Some(2_000),
                reset_at: None,
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            t0 + 10_000,
        );
        assert!(link.take_due_frame("m_1", &mut session, t0 + 10_000).is_none());

        // Bucket changes (60 -> 20 / Low) within 5 min -> throttled until 5 min passes.
        link.record(
            AgentRunObservation {
                agent_id: AgentUsageId::Claude,
                ready: AgentReadyState::Yes,
                status: AgentUsageStatus::Low,
                remaining_pct: Some(20),
                used_tokens: Some(500),
                reset_at: None,
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            t0 + 60_000,
        );
        assert!(link.take_due_frame("m_1", &mut session, t0 + 60_000).is_none());
        assert!(link.has_deferred(&session, t0 + 60_000));

        // After 5 min, throttled change flushes with rolling 24h token total (1500+2000+500).
        let frame = link
            .take_due_frame("m_1", &mut session, t0 + MIN_REPORT_INTERVAL_MS)
            .expect("deferred frame");
        match frame {
            Frame::AgentUsage { agents, .. } => {
                assert_eq!(agents[0].status, AgentUsageStatus::Low);
                assert_eq!(agents[0].remaining_pct, Some(20));
                assert_eq!(agents[0].used_tokens, Some(4_000));
            }
            other => panic!("unexpected frame: {other:?}"),
        }

        // Transition INTO exhausted bypasses 5-min throttle immediately!
        link.record(
            AgentRunObservation {
                agent_id: AgentUsageId::Claude,
                ready: AgentReadyState::Yes,
                status: AgentUsageStatus::Exhausted,
                remaining_pct: Some(0),
                used_tokens: None,
                reset_at: Some(t0 + MIN_REPORT_INTERVAL_MS + 3_600_000),
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            t0 + MIN_REPORT_INTERVAL_MS + 5_000,
        );
        let frame = link
            .take_due_frame("m_1", &mut session, t0 + MIN_REPORT_INTERVAL_MS + 5_000)
            .expect("immediate exhausted frame");
        match frame {
            Frame::AgentUsage { agents, .. } => {
                assert_eq!(agents[0].status, AgentUsageStatus::Exhausted);
            }
            other => panic!("unexpected frame: {other:?}"),
        }

        // Transition OUT OF exhausted also bypasses 5-min throttle immediately!
        link.record(
            AgentRunObservation {
                agent_id: AgentUsageId::Claude,
                ready: AgentReadyState::Yes,
                status: AgentUsageStatus::Unknown,
                remaining_pct: None,
                used_tokens: Some(100),
                reset_at: None,
                source: AgentUsageSource::Unknown,
                confidence: AgentUsageConfidence::High,
            },
            t0 + MIN_REPORT_INTERVAL_MS + 10_000,
        );
        let frame = link
            .take_due_frame("m_1", &mut session, t0 + MIN_REPORT_INTERVAL_MS + 10_000)
            .expect("immediate recovery frame");
        match frame {
            Frame::AgentUsage { agents, .. } => {
                assert_eq!(agents[0].status, AgentUsageStatus::Unknown);
                assert_eq!(agents[0].used_tokens, Some(4_100));
            }
            other => panic!("unexpected frame: {other:?}"),
        }
    }

    #[test]
    fn prunes_rolling_tokens_older_than_24_hours() {
        let link = AgentUsageLink::new();
        let mut session = AgentUsageSession::default();
        let t0 = 1_700_000_000_000u64;

        link.record(
            AgentRunObservation {
                agent_id: AgentUsageId::Codex,
                ready: AgentReadyState::Yes,
                status: AgentUsageStatus::Unknown,
                remaining_pct: None,
                used_tokens: Some(50_000),
                reset_at: None,
                source: AgentUsageSource::Unknown,
                confidence: AgentUsageConfidence::High,
            },
            t0,
        );
        let _ = link.take_due_frame("m_1", &mut session, t0);

        // 25 hours later, old 50k tokens have aged out.
        let t1 = t0 + ROLLING_TOKENS_WINDOW_MS + 3_600_000;
        link.record(
            AgentRunObservation {
                agent_id: AgentUsageId::Codex,
                ready: AgentReadyState::Yes,
                status: AgentUsageStatus::Exhausted,
                remaining_pct: None,
                used_tokens: Some(1_200),
                reset_at: Some(t1 + 1_800_000),
                source: AgentUsageSource::RunError,
                confidence: AgentUsageConfidence::High,
            },
            t1,
        );
        let frame = link.take_due_frame("m_1", &mut session, t1).expect("frame");
        match frame {
            Frame::AgentUsage { agents, .. } => {
                assert_eq!(agents[0].used_tokens, Some(1_200));
            }
            other => panic!("unexpected frame: {other:?}"),
        }
    }
}

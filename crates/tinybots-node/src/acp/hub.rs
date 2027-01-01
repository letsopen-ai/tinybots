//! Process-wide event hub and control router for ACP-backed local agent calls.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tinybots_protocol::{CallControlAction, CallEventPayload};
use tokio::sync::{broadcast, mpsc};

/// Maximum number of events retained per call in the replay ring buffer.
pub(crate) const MAX_CALL_EVENTS: usize = 4096;

/// How long finished calls remain in the hub for replay before pruning.
pub(crate) const FINISHED_CALL_TTL: Duration = Duration::from_secs(5 * 60);

/// Capacity of the live broadcast channel.
const BROADCAST_CAPACITY: usize = 1024;

static HUB_ACCEPTS_EVENTS: AtomicBool = AtomicBool::new(false);
static GLOBAL_HUB: OnceLock<Arc<AcpHub>> = OnceLock::new();

/// Updates whether the connected Hub has advertised support for `call_event`.
pub fn set_hub_accepts_events(accepts: bool) {
    HUB_ACCEPTS_EVENTS.store(accepts, Ordering::Release);
}

/// Returns whether the connected Hub has advertised support for `call_event`.
pub fn hub_accepts_events() -> bool {
    HUB_ACCEPTS_EVENTS.load(Ordering::Acquire)
}

/// A single sequenced ACP call event stored for replay and live broadcast.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct StoredEvent {
    pub call_id: String,
    pub seq: u64,
    pub ts: u64,
    pub event: CallEventPayload,
}

struct CallState {
    next_seq: u64,
    events: VecDeque<StoredEvent>,
    finished_at: Option<Instant>,
    control_tx: Option<mpsc::UnboundedSender<CallControlAction>>,
}

impl CallState {
    fn new(control_tx: mpsc::UnboundedSender<CallControlAction>) -> Self {
        Self {
            next_seq: 1,
            events: VecDeque::new(),
            finished_at: None,
            control_tx: Some(control_tx),
        }
    }

    fn new_without_control() -> Self {
        Self {
            next_seq: 1,
            events: VecDeque::new(),
            finished_at: None,
            control_tx: None,
        }
    }
}

struct HubState {
    calls: HashMap<String, CallState>,
    broadcast: broadcast::Sender<StoredEvent>,
}

impl HubState {
    fn new() -> Self {
        let (broadcast, _) = broadcast::channel(BROADCAST_CAPACITY);
        Self {
            calls: HashMap::new(),
            broadcast,
        }
    }

    fn prune_finished_at(&mut self, now: Instant) {
        self.calls.retain(|_, state| match state.finished_at {
            Some(finished_at) => now.saturating_duration_since(finished_at) < FINISHED_CALL_TTL,
            None => true,
        });
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// In-memory hub storing bounded per-call event rings, broadcasting live
/// events, and routing incoming `CallControlAction` frames to active calls.
pub struct AcpHub {
    inner: Arc<Mutex<HubState>>,
}

impl Default for AcpHub {
    fn default() -> Self {
        Self::new()
    }
}

impl AcpHub {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HubState::new())),
        }
    }

    pub fn global() -> &'static AcpHub {
        GLOBAL_HUB.get_or_init(|| Arc::new(Self::new())).as_ref()
    }

    pub fn global_arc() -> Arc<AcpHub> {
        Arc::clone(GLOBAL_HUB.get_or_init(|| Arc::new(Self::new())))
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, HubState> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Registers a call and returns a handle for emitting events plus a
    /// receiver for control actions directed at this call.
    pub fn register_call(
        &self,
        call_id: &str,
    ) -> (CallHandle, mpsc::UnboundedReceiver<CallControlAction>) {
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let mut state = self.lock_state();
        state.prune_finished_at(Instant::now());
        state
            .calls
            .insert(call_id.to_string(), CallState::new(control_tx));

        let handle = CallHandle {
            inner: Arc::clone(&self.inner),
            call_id: call_id.to_string(),
        };
        (handle, control_rx)
    }

    /// Subscribes to live events emitted after this call.
    pub fn subscribe(&self) -> broadcast::Receiver<StoredEvent> {
        let state = self.lock_state();
        state.broadcast.subscribe()
    }

    /// Returns all currently retained events ordered by `(ts, call_id, seq)`.
    pub fn replay(&self) -> Vec<StoredEvent> {
        let mut state = self.lock_state();
        state.prune_finished_at(Instant::now());

        let mut events: Vec<StoredEvent> = state
            .calls
            .values()
            .flat_map(|call| call.events.iter().cloned())
            .collect();
        events.sort_by(|a, b| {
            a.ts.cmp(&b.ts)
                .then_with(|| a.call_id.cmp(&b.call_id))
                .then_with(|| a.seq.cmp(&b.seq))
        });
        events
    }

    /// Routes a control action to the registered receiver for `call_id`.
    /// Returns `false` if the call is unknown, finished, or its receiver dropped.
    pub fn control(&self, call_id: &str, action: CallControlAction) -> bool {
        let mut state = self.lock_state();
        state.prune_finished_at(Instant::now());

        let Some(call) = state.calls.get(call_id) else {
            return false;
        };
        if call.finished_at.is_some() {
            return false;
        }
        let Some(tx) = &call.control_tx else {
            return false;
        };
        tx.send(action).is_ok()
    }
}

/// Handle for emitting events and marking completion for a single ACP call.
#[derive(Clone)]
pub struct CallHandle {
    inner: Arc<Mutex<HubState>>,
    call_id: String,
}

impl CallHandle {
    pub fn call_id(&self) -> &str {
        &self.call_id
    }

    /// Assigns the next per-call sequence number, stores the event in the
    /// bounded ring buffer, and broadcasts it best-effort to live subscribers.
    pub fn emit(&self, event: CallEventPayload) -> StoredEvent {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state.prune_finished_at(Instant::now());

        let call = state
            .calls
            .entry(self.call_id.clone())
            .or_insert_with(CallState::new_without_control);

        let seq = call.next_seq;
        call.next_seq = call.next_seq.saturating_add(1);

        let stored = StoredEvent {
            call_id: self.call_id.clone(),
            seq,
            ts: now_epoch_ms(),
            event,
        };

        if call.events.len() >= MAX_CALL_EVENTS {
            call.events.pop_front();
        }
        call.events.push_back(stored.clone());

        let _ = state.broadcast.send(stored.clone());
        stored
    }

    /// True once `finish()` has marked this call ended.
    pub fn is_finished(&self) -> bool {
        let state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        state
            .calls
            .get(&self.call_id)
            .is_some_and(|call| call.finished_at.is_some())
    }

    /// Marks the call as finished so its events remain replayable until the
    /// retention window expires and further control actions are rejected.
    pub fn finish(&self) {
        let mut state = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        state.prune_finished_at(now);

        if let Some(call) = state.calls.get_mut(&self.call_id) {
            if call.finished_at.is_none() {
                call.finished_at = Some(now);
            }
            call.control_tx = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delta(text: &str) -> CallEventPayload {
        CallEventPayload::MessageDelta {
            block_id: "b1".to_string(),
            text: text.to_string(),
        }
    }

    #[test]
    fn seq_increments_and_events_are_stored() {
        let hub = AcpHub::new();
        let (handle, _rx) = hub.register_call("call-1");

        let e1 = handle.emit(delta("hello"));
        let e2 = handle.emit(delta(" world"));

        assert_eq!(e1.call_id, "call-1");
        assert_eq!(e1.seq, 1);
        assert_eq!(e2.seq, 2);
        assert!(e1.ts > 0);
        assert!(e2.ts >= e1.ts);

        let replayed = hub.replay();
        assert_eq!(replayed, vec![e1, e2]);
    }

    #[test]
    fn replay_is_ordered_by_ts_call_id_and_seq() {
        let hub = AcpHub::new();
        let (h_b, _rx_b) = hub.register_call("call-b");
        let (h_a, _rx_a) = hub.register_call("call-a");

        h_b.emit(delta("b1"));
        h_a.emit(delta("a1"));
        h_b.emit(delta("b2"));
        h_a.emit(delta("a2"));

        let replayed = hub.replay();
        assert_eq!(replayed.len(), 4);

        let mut expected = replayed.clone();
        expected.sort_by(|x, y| {
            x.ts.cmp(&y.ts)
                .then_with(|| x.call_id.cmp(&y.call_id))
                .then_with(|| x.seq.cmp(&y.seq))
        });
        assert_eq!(replayed, expected);

        let a_seqs: Vec<u64> = replayed
            .iter()
            .filter(|e| e.call_id == "call-a")
            .map(|e| e.seq)
            .collect();
        let b_seqs: Vec<u64> = replayed
            .iter()
            .filter(|e| e.call_id == "call-b")
            .map(|e| e.seq)
            .collect();
        assert_eq!(a_seqs, vec![1, 2]);
        assert_eq!(b_seqs, vec![1, 2]);
    }

    #[test]
    fn broadcast_receives_live_events() {
        let hub = AcpHub::new();
        let mut rx = hub.subscribe();
        let (handle, _ctrl_rx) = hub.register_call("call-live");

        let e1 = handle.emit(delta("one"));
        let e2 = handle.emit(delta("two"));

        assert_eq!(rx.try_recv().expect("first live event"), e1);
        assert_eq!(rx.try_recv().expect("second live event"), e2);
    }

    #[test]
    fn control_routes_to_registered_receiver_and_rejects_unknown() {
        let hub = AcpHub::new();
        let (handle, mut rx) = hub.register_call("call-ctrl");

        assert!(!hub.control("unknown-call", CallControlAction::Cancel { reason: None }));

        let steer = CallControlAction::Steer {
            steer_id: "s1".to_string(),
            text: "focus on tests".to_string(),
        };
        assert!(hub.control("call-ctrl", steer.clone()));
        assert_eq!(rx.try_recv().expect("control action"), steer);

        handle.finish();
        assert!(!hub.control(
            "call-ctrl",
            CallControlAction::Cancel {
                reason: Some("late".to_string())
            }
        ));
    }

    #[test]
    fn ring_cap_drops_oldest_events() {
        let hub = AcpHub::new();
        let (handle, _rx) = hub.register_call("call-ring");

        let total = MAX_CALL_EVENTS + 5;
        for i in 0..total {
            handle.emit(delta(&i.to_string()));
        }

        let replayed = hub.replay();
        assert_eq!(replayed.len(), MAX_CALL_EVENTS);
        assert_eq!(replayed.first().expect("first").seq, 6);
        assert_eq!(replayed.last().expect("last").seq, total as u64);
    }

    #[test]
    fn finished_call_retained_then_pruned_after_ttl() {
        let hub = AcpHub::new();
        let (handle, _rx) = hub.register_call("call-ttl");
        handle.emit(delta("done"));
        handle.finish();

        // Still retained right after finish.
        assert_eq!(hub.replay().len(), 1);

        let finished_at = {
            let state = hub.lock_state();
            state
                .calls
                .get("call-ttl")
                .and_then(|c| c.finished_at)
                .expect("finished_at should be set")
        };

        // Retained just before TTL expires.
        {
            let mut state = hub.lock_state();
            state.prune_finished_at(finished_at + FINISHED_CALL_TTL - Duration::from_secs(1));
            assert!(state.calls.contains_key("call-ttl"));
        }

        // Pruned at TTL expiry.
        {
            let mut state = hub.lock_state();
            state.prune_finished_at(finished_at + FINISHED_CALL_TTL);
            assert!(!state.calls.contains_key("call-ttl"));
        }
    }
}

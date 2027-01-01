//! ACP (Agent Client Protocol) local-agent runtime.

pub mod bridge;
pub mod client;
pub mod hub;
pub mod normalize;

pub use bridge::{ApprovalMode, Bridge, BridgeConfig, RpcResponder};
pub use client::{AcpCallConfig, AcpErrorKind, AcpLaunch, AcpOutcome, run_acp_call};
pub use hub::{AcpHub, CallHandle, StoredEvent, hub_accepts_events, set_hub_accepts_events};
pub use normalize::{DeltaCoalescer, Normalizer, sanitize_text, summarize_content};

# ACP local-agent runtime — implementation notes

Status: implemented on `feat/acp-local-agent-runtime` (issue #292).
The design rationale and compatibility audit live in the design proposal
`acp-local-agent-runtime.md`; this file records what the code actually does.

## What is implemented

- **Node ACP v1 client** (`crates/tinybots-node/src/acp/`): newline-delimited
  JSON-RPC 2.0 over a child process's stdio in its own process group.
  `initialize` → `session/new` → `session/prompt`, with `session/cancel`,
  optional `session/close`, timeouts from `agents.timeout_min`, process-death
  detection and process-group cleanup on drop/cancel/timeout.
- **Normalized activity** (`normalize.rs`): `session/update` maps to the
  `CallEventPayload` variants already in `tinybots-protocol` (message/thought
  chunks, tool calls and updates, plan, usage, status, permission requests).
  Text deltas coalesce (150 ms / 8 KiB) before leaving the node.
- **Process-wide hub** (`hub.rs`): per-call monotonic `seq` (from 1), a bounded
  ring buffer (4096 events per call, kept 5 minutes after the call ends) and a
  narrow control router. The WSS client forwards events only after
  `hub_features.agent_acp === true`, replaying buffered events on opt-in and
  dropping duplicates by `(callId, seq)`.
- **Runtime selection** (`executors/agents.rs`): `agents.runtime` is
  `auto` (default), `acp`, or `cli`; `agents.approval` is `auto` (default),
  `ask`, or `deny`; `agents.approval_timeout_min` defaults to 10. Default
  values are omitted from `settings.toml` so older apps still parse it.
  `auto` selects ACP only when a local ACP entrypoint exists and the Hub has
  advertised `agent_acp`; a spawn/initialize/session-new failure before the
  prompt is sent falls back once to the legacy CLI (only with
  `approval = auto`). After a prompt is dispatched there is no fallback.
  `approval = ask` requires ACP + Hub support and otherwise fails closed.
- **Agent entrypoints**: `antigravity` → `agy acp`; `opencode` → `opencode acp`;
  `claude` → `claude-agent-acp` (adapter, if installed on PATH); `pi` →
  `pi-acp` (community adapter, if installed on PATH); `codex` and `grok` stay
  on the legacy CLI. No downloads or `npx` happen at runtime.
- **Permissions**: `session/request_permission` is evaluated against live
  local settings. `auto` selects only an `allow_once` option (never
  `allow_always`); `deny` selects a reject option; `ask` emits a
  `permission_request` event and waits for a cloud `permission_decision`,
  re-checking live settings before allowing and never widening them.
- **Filesystem / terminal bridge**: `fs/read_text_file`, `fs/write_text_file`
  require `files.enabled` and a canonicalized path inside the session's
  authorized `cwd` (symlink escapes rejected); `terminal/*` requires
  `commands.enabled` and the command not matching `commands.deny`. All are
  audited when an audit log is wired (`acp_fs_read`, `acp_fs_write`,
  `acp_terminal`).
- **Steering**: only when the agent advertises `_meta.steering.supported`
  (`_session/steering`, `idleBehavior: "promptRequired"`). Otherwise the node
  answers `steer_resolved { ok: false, outcome: "unsupported" }` and the UI
  shows queue/stop instead.
- **Cloud**: Hub records `agent_acp` from `x-tinybots-node-caps`, adds
  `hub_features.agent_acp`, forwards `call_event` frames to the owning Bot DO,
  and exposes `sendAgentControl`. Bot DO persists events in
  `bot_agent_activity` (primary key `call_id, seq`) and publishes
  `agent.activity` rows on the normal bot event stream.
- **API + PWA**: `GET /api/bots/:botId/agent-activity` returns materialized
  replay snapshots, bounded since P1-3: by default only calls whose run is
  still active, or calls that received an event at or after `updatedSince=<ms>`
  (inclusive `>=` so events finishing in the same millisecond are not missed;
  clients merge idempotently by `(callId, seq)`), each capped at 200 newest
  events / 48 KiB (plus the call's first `started` event, `truncated: true`);
  `?full=1` is the explicit legacy replay.
  `POST /api/bots/:botId/agent-calls/:callId/control`
  accepts only `cancel`, `steer {text}`, and
  `permission_decision {approval_id, decision}`. The web app renders a live
  `AgentActivityCard` in the thread with progress text, collapsible thoughts,
  tool list/output snippets, plan, context usage, permission buttons, steer
  input (only when `can_steer`) and Stop agent.

## Persistence and replay across hibernation / reconnect

- Bot DO SQLite is authoritative: `bot_agent_activity` rows are idempotent by
  `(call_id, seq)`, and `agent.activity` bot events are replayed by the
  existing `/api/events?after=` cursor. Durable Object hibernation/restart
  keeps both.
- The PWA fetches `/api/bots/:botId/agent-activity` once when a chat is
  opened/switched to (not with every history read), sending the newest
  `updatedAt` it has applied as `updatedSince`, and reduces ordered events;
  live events that raced the snapshot win only when their `seq` is newer.
  The reducer ignores `seq <= lastApplied`, so duplicate replays are harmless.
  Normal live updates arrive as `agent.activity` events on the bot stream.
- The node replays its in-memory ring (active and recently finished calls)
  whenever a Hub advertises `agent_acp`; it keeps no sessions across a node
  restart. No cross-call ACP `session/load`/`resume` is attempted.
- Controls are narrow and not persisted as pending: a steer sent while the
  call is gone or the node is offline fails with `call_not_active` /
  `machine_offline`.

## Verified on 2027-01-01 (cnie-macmini-kun)

- Live handshake + one trivial prompt through this runtime:
  - `agy 1.6.7` (`agy acp`): `initialize`, `session/new`, `session/prompt`
    succeeded (`stopReason: "end_turn"`), streamed `message_delta`, `usage`
    and `status` events. `_meta.steering` was not advertised → `can_steer =
    false`.
  - `opencode 2.1.2` (`opencode acp`): same smoke test succeeded with
    `message_delta`, `usage` events.
- `claude-agent-acp` and `pi-acp` are **not installed** on this machine
  (Claude Code 2.1.357 and pi 1.12.0 are), so Claude and Pi currently run
  their legacy CLI; their ACP path is covered only by the fake-agent tests.
- Fake-agent integration tests cover streaming, coalescing, cancel, steer
  (supported and unsupported), permission auto/ask/deny, fs read/write and
  escape denial, terminal create/wait/output/release and policy denial,
  process death, missing binary and auth-required classification.

## Not done / remaining

- No per-agent parity isolation flags under ACP yet (for example
  `agy acp --sandbox`, Claude adapter restricted settings, ephemeral session
  controls); the ACP child inherits the owner's normal environment and config.
- The multi-layer "cleanup-pending" call reservation protocol from the design
  (keeping Hub/Broker slots until child exit on every cancel path) was not
  implemented; the node does wait for its ACP teardown before returning the
  result, which covers the common cancel path.
- No `call_snapshot` frame; replay uses the Bot DO SQLite snapshot API plus
  `agent.activity` rows. Activity rows are not separately pruned beyond the
  owning chat/bot retention; the node ring caps 4096 events per call and the
  snapshot API returns the latest 20 calls.
- Antigravity/OpenCode mid-turn steering was not enabled because neither
  advertises `_meta.steering.supported`; OpenCode rejects a second prompt.
- No UI screenshots were captured: the local web build is blocked by a
  missing `packages/web/node_modules/mermaid/dist/mermaid.min.js` artifact in
  this environment, and the cloud worker was not deployed.

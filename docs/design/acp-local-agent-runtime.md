# ACP local-agent runtime: compatibility audit and design

**Status:** Design proposal for review — no implementation in this change  
**Date:** 1 January 2027 (Asia/Shanghai)  
**Tracking issue:** [#292](https://github.com/letsopen-ai/tinybots/issues/292)  
**Audited tree:** `origin/main` at `3139806` (includes #283 Grok Build support; based on `e94a6d7` or newer)  
**Primary-source check date:** 1 January 2027

> **What is settled and what is proposed.** The owner has confirmed that tinybots needs the capabilities ACP provides: live progress and tool calls in chat, mid-turn steering/interruption, and a common permission/filesystem/terminal plane. This document audits the protocol and agent support, then proposes a design and phased path. It does not change the locked architecture in [design v7](v7/design-v7.md) or the [16 December addendum](addendum-2026-12-16.md): the agent loop stays in the cloud, and `settings.toml` on each computer remains the single local permission authority. Items in §10 are for the owner.

---

## 1. Summary

- **ACP is the right node-side runtime seam, but v1 is the target today.** The current stable wire protocol is version **1**; latest v1 schema is **v1.39.1** and Rust crate **v1.26.1** (22 December 2026). ACP **v2** exists as `schema-v2.0.0-beta.9`, is explicitly preview/not frozen, removes the v1 client `fs/*` and `terminal/*` methods, and changes the prompt/streaming model. tinybots should implement **ACP v1** now behind an internal version boundary, with a v2 adapter seam and a local MCP tool bridge as the durable direction.
- **tinybots-node is the only ACP client and session supervisor.** Cloud code (Hub DO, Bot DO, PWA) never speaks ACP to an agent process and never sends raw ACP methods. The cloud keeps the existing thin-envelope `agent_*` tool calls and receives only normalized activity plus narrow control requests.
- **Three of the six agents have a vendor-native ACP entrypoint** — Antigravity (`agy acp`), OpenCode (`opencode acp`), Grok Build (`grok agent stdio`). **Three use adapters** — Codex (`codex-acp`), Claude Code (`claude-agent-acp`), Pi (`pi-acp`). Only the Pi adapter is community-maintained; the Codex/Claude adapters are maintained in the ACP project org and wrap official vendor runtimes/SDKs, not presented as vendor-published. Every agent keeps its existing legacy CLI executor as fallback.
- **ACP gives live updates across the documented agents and cancellation in the baseline spec, but not uniform enforcement in practice.** `session/update` (assistant chunks, thoughts, tool calls, plans) and `session/cancel` are baseline, though Grok's cancel/permission behaviour is undocumented. Mid-turn steering is **not standard in v1**: some agents implement the pre-standard `_session/steering` extension, Antigravity documents active-prompt steering, and OpenCode rejects a second prompt. `fs/*` and `terminal/*` are optional **client-executed** methods that today's agents generally do not use: they run their own tools and — at best — ask permission via `session/request_permission`. Pi documents no tool-permission flow at all. ACP itself does not sandbox the agent, and permission requests are advisory. The design therefore has two layers: a common permission/approval surface, and an explicit, honest fallback for enforcement limits.
- **Existing cloud contracts stay intact.** `agent_codex`, `agent_claude`, `agent_antigravity`, `agent_opencode`, `agent_pi`, and `agent_grok` keep their names and `{task, cwd}` arguments; final MCP result shape, `agentMeta`, `agent_usage`, Work executor routing, and limit-hit switching remain. ACP is selected inside the node as a runtime under those tools, with legacy CLI fallback only **before** a prompt is sent.
- **Live activity is persisted at the Bot DO and is snapshot-first.** Node coalesces ACP `session/update` into normalized activity (blocks, tool calls, plans, usage, status). New capability-gated frames carry it to the Hub, which forwards to the owning Bot DO. The Bot DO materializes bounded per-call activity in SQLite, publishes normal `bot_events`, and serves a snapshot to the PWA; the event stream (`?after=<seq>`) remains the live/catch-up channel. Reconnect, hibernation, and reload recover from the snapshot plus sequence cursor, not by replaying unbounded token deltas.
- **Control is small and local-authoritative.** Interrupt = existing run cancel → node sends ACP `session/cancel`, answers pending permissions `cancelled`, waits briefly for `stopReason: "cancelled"`, then kills the child. Steer = `_session/steering` only when the agent advertises it; otherwise the UI offers queue or interrupt. Permission approvals are one-shot: the node evaluates local policy and never auto-selects `allow_always`. A cloud approval can only confirm an operation already inside the local pre-authorized envelope; operations outside the session root or touching execution-controlling files require a local decision or are denied. Permission requests for agent-native tools remain advisory (§6.1).

---

## 2. ACP audit

### 2.1 Specification status, methods and semantics

Checked from primary sources on **1 January 2027**:

- ACP repository README says the current stable protocol version is **`1`**; wire compatibility is negotiated in `initialize` via `protocolVersion`. Latest releases shown on 22 December 2026: Rust crate **v1.26.1**, schema **v1.39.1**, schema **v2.0.0-beta.9**.
- The documentation site has separate `/protocol/v1/` and `/protocol/v2/` sections. v2 is a beta/preview surface: adapter READMEs call it Preview/not frozen, and the v2 migration guide is written as a consolidation release rather than the current stable baseline.
- Transport: JSON-RPC 2.0 over **stdio**, UTF-8, newline-delimited messages; the agent must not write non-ACP text to stdout. Remote HTTP/WebSocket transport is still an RFD/work in progress, so a local subprocess over stdio is the only relevant transport here.

**ACP v1 method surface (primary spec):**

| Direction | Method | Status | Purpose / tinybots relevance |
| --- | --- | --- | --- |
| Client → Agent | `initialize` | Baseline | Negotiate `protocolVersion`, exchange client/agent capabilities and implementation info. |
| Client → Agent | `authenticate` | If advertised | Agent-handled authentication. tinybots will not drive interactive login from chat. |
| Client → Agent | `session/new` | Baseline | Create a session with `cwd`, MCP servers, optional dirs/config. |
| Client → Agent | `session/prompt` | Baseline | Send prompt content; in v1 the response arrives at turn end with a `stopReason`. |
| Client → Agent | `session/cancel` | Baseline notification | Cancel the active turn; no response expected. |
| Agent → Client | `session/update` | Baseline notification | Streaming chunks, tool calls, plans, modes, usage, notices, etc. |
| Agent → Client | `session/request_permission` | Baseline | Ask the client to choose one of the agent's permission options, or return `cancelled`. |
| Client → Agent | `session/load` / `session/resume` / `session/close` | Optional, capability-gated | Replay a saved session, resume without replay, or close/cancel and free it. |
| Client → Agent | `session/list` / `session/delete` / `session/set_title` | Optional | Session history management; not needed for the first slice. |
| Client → Agent | `session/set_mode` / `session/set_config_option` | Optional | Agent modes/model/effort/thought settings. Node-only policy surface; cloud never sets these directly. |
| Agent → Client | `fs/read_text_file`, `fs/write_text_file` | Optional client capability | Agent delegates text file access to the client. Client performs and must authorize it. |
| Agent → Client | `terminal/create`, `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`, `terminal/release` | Optional client capability | Agent delegates shell command execution to the client. Client spawns/owns the process. |
| Either side | `$/cancel_request` | JSON-RPC extension | Cancel a specific in-flight request by id. |
| Agent → Client | `elicitation/create` | Optional client capability | Structured question/form; not in the first slice. |
| Client → Agent | `logout`, `auth/status` | Optional auth capabilities | Not needed initially. |

**v1 `session/update` families relevant to tinybots:**

- Message streaming: `agent_message_chunk`, `agent_thought_chunk`, `user_message_chunk` (text/image/audio/resource content blocks; chunks may carry `messageId`).
- Tool lifecycle: `tool_call` (create), `tool_call_update` (status, title, content, locations, raw input; content may be text/diff/terminal/session). Agent reports tools it runs itself; `locations` are display metadata, not an access grant.
- Plans: `plan` legacy checklist, plus capability-gated `plan_update` / `plan_removed`.
- Session/config: `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, `usage_update`.
- Newer/capability-gated additions in the v1 schema: `notice`, `compaction_update` / `compaction_summary_chunk`, `token_usage`, subagent updates, prompt suggestions, etc. Agents must not send updates whose client capability was not advertised. tinybots should accept unknown/future `sessionUpdate` values and render them generically or ignore them, preserving IDs and not failing the stream.

**Semantics that shape the design:**

1. **v1 prompt lifecycle is turn-scoped.** The `session/prompt` response is sent when the turn ends (`end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, or `cancelled`). The core v1 flow sends the next prompt after the turn completes. v1 has no standard mid-turn steering method. In practice OpenCode documents that it rejects a second prompt while one is active; Codex/Pi/Claude implement the pre-standard `_session/steering` extension; Antigravity documents that sending a prompt while a turn runs steers that turn.
2. **Cancellation has mandatory client duties.** On `session/cancel`, the client should mark unfinished tool calls cancelled locally, must answer all pending `session/request_permission` requests with `{"outcome":{"outcome":"cancelled"}}`, and the agent should stop LLM/tool work and end the original prompt request with `stopReason: "cancelled"`. Agents may still send final updates before that response. A hard process kill is the fallback when an agent does not settle in time.
3. **Permissions are advisory and option-driven.** The agent sends `session/request_permission` with `toolCall` details and `options` tagged `allow_once`, `allow_always`, `reject_once`, or `reject_always`. The client may auto-allow/reject according to user settings, but `kind` is a UI hint and option `name` is agent-authored; automatic approval must not rely on title/name. `allow_always`/`reject_always` are remembered and enforced by the **agent**, outside tinybots' settings, which is why tinybots must not select `allow_always`.
4. **`fs/*` and `terminal/*` are client-executed optional capabilities.** The client performs these operations and is responsible for checking paths, roots and its own policy. They are not a mandatory agent path, and the ACP security page is explicit: *"The Agent runs with whatever permissions its process is given. ACP itself does not sandbox it… Permission requests are advisory: the Agent performs its own operations and is responsible for honoring the user's decision."*
5. **v2 changes the trade-offs.** v2 makes `session/prompt` acknowledge insertion while work continues, introduces `state_update` and prompts during active work (though what insertion means — steer vs queue — is up to the agent), and **removes client-provided `fs/*` and `terminal/*`**, suggesting an MCP server for client tools instead. It also removes `session/load` in favour of `session/resume` with optional replay, removes modes in favour of config options, and is not frozen. Building v1 now does not lock us out of v2 if normalization and runtime selection are isolated.

### 2.2 Compatibility matrix (verified 1 January 2027)

**Table A — entrypoints and maturity.**

| Agent | Verified ACP entrypoint | Who publishes / relationship | Version evidence checked | Protocol | Legacy fallback already in tree |
| --- | --- | --- | --- | --- | --- |
| **Codex CLI** | `codex-acp` binary, or `npx -y @agentclientprotocol/codex-acp` | Adapter maintained under the **ACP project org** (`agentclientprotocol/codex-acp`); launches the Codex App Server and can use its bundled Codex or `CODEX_PATH`. Not presented as an OpenAI-published adapter. | npm `@agentclientprotocol/codex-acp` **2.18.0** (published 24 Dec 2026); local `codex-cli 0.178.0` observed, adapters not installed on PATH | v1 and v2; v1 default negotiation | `codex exec --json` (`agent_codex`) |
| **Claude Code** | `claude-agent-acp` binary/npm package, or standalone release archive | Adapter maintained under the **ACP project org** (`agentclientprotocol/claude-agent-acp`, alias from `zed-industries`); built on the official **Claude Agent SDK**; uses bundled Claude Code or `CLAUDE_CODE_EXECUTABLE`. Not presented as an Anthropic-published adapter. | npm `@agentclientprotocol/claude-agent-acp` **0.120.1** (published 26 Dec 2026); README requires Claude Code **≥ 2.1.327** when reusing an install; local Claude Code 2.1.357 observed | v1 default; **v2 Preview** via negotiation; README says v2 changes and steering is v1-only for now | `claude -p --output-format stream-json` (`agent_claude`) |
| **Antigravity / agy** | **`agy acp`** (vendor-native); `--process-per-session` optional/registry default | Google **official docs** (`antigravity.google/docs/ide/extensions/acp`) | Antigravity CLI **1.6.7** (official releases JSON, 31 Dec 2026); local `agy 1.6.7` | v1 over stdio; docs identify server as “Antigravity ACP Server” | `agy --output-format stream-json` (`agent_antigravity`) |
| **OpenCode** | **`opencode acp`** (vendor-native) | OpenCode **official docs** (`opencode.ai/docs/cli/acp`) | Docs current as checked; no package version asserted in docs; local `opencode 2.1.2` observed | v1 over stdio; one process can serve many sessions; exits when stdin closes | `opencode run --format json` (`agent_opencode`) |
| **Pi** | `pi-acp` binary or `npx -y pi-acp` | **Community adapter** (`svkozak/pi-acp`), listed in the ACP registry; not Pi vendor-published | npm `pi-acp` **0.0.36** (published 9 Dec 2026); requires pi **≥ 0.99.0**; local `pi 1.12.0` observed | v1 only (adapter source `supportedVersion = 1`) | `pi -p --mode json` (`agent_pi`) |
| **Grok Build** | **`grok agent stdio`** (vendor-native); add `--no-auto-update` for automation | xAI **official docs** (`docs.grok.com/build/cli/headless-scripting#acp`) | Docs show protocolVersion 1 example; local `grok 1.0.122` observed | v1 in documented example; stdio JSON-RPC | `grok -p --output-format json` (`agent_grok`, #283) |

**Table B — feature coverage and unknowns.** “Unknown” means the checked primary sources did not establish it; it is not a claim of absence.

| Agent | Live updates (`session/update`) | Mid-turn steering | Cancel (`session/cancel`) | Permission requests | Client `fs/*` / `terminal/*` delegation |
| --- | --- | --- | --- | --- | --- |
| **Codex (adapter)** | Yes: message chunks, tool calls, plans, background/terminal output, token usage | **`_session/steering`** extension (`_meta.steering.supported`), with `idleBehavior: "promptRequired"`; ordinary v2 prompt steers a running turn | Yes, ACP standard | Yes; adapter documents permission presentation and modes mapped to Codex sandbox/approvals | Not documented as using client `fs/*`/`terminal/*`; Codex owns tools and sandbox |
| **Claude (adapter)** | Yes: tool calls, diffs, thoughts, terminals, usage | Steering supported on v1 (README); ACP project docs say adapter ships `_session/steering` | Yes | Yes; tool permission requests, immutable/editable choices through extension | Not documented as client fs/terminal delegation; Claude Code owns its tools; trusted-folder note applies |
| **Antigravity** | Yes: tool calls, diffs, titles, usage, commands | Docs: **sending a prompt while a turn runs steers that turn**; exact wire method not specified in docs | Yes; cancel ends open tools and abandons pending permissions | Yes; permission requests shown in client; CLI `allow`/`deny`/`ask` rules still apply | Not documented; docs say agent/tools/settings come from Antigravity CLI |
| **OpenCode** | Yes: messages/tool calls, diffs, child-session updates, usage, compaction (with capability) | **No / unsupported in docs:** one prompt at a time; returns error for a second `session/prompt` while first active | Yes; rejects pending permissions; unfinished tools reported failed | Yes: three options `allow_once`, `allow_always`, `reject_once`; diff content when possible | Documented client capabilities do not include `fs`/`terminal`; it uses its own tools |
| **Pi (adapter)** | Yes: assistant chunks, tool calls, plans, usage; **README says no separate thought stream** | **`_session/steering`** extension (`_meta.steering.supported`) | Yes | **No tool-permission flow documented.** Source uses permission bridge for extension dialogs; tool calls are reported and pi executes locally. Treat tool approvals as unavailable. | **Explicitly none:** README Limitations: “No ACP filesystem delegation (`fs/*`) and no ACP terminal delegation (`terminal/*`). pi reads/writes and executes locally.” |
| **Grok** | Docs: assistant text via `session/update` chunks; `session/prompt` returns completion metadata | **Unknown** | **Unknown from docs** (assume standard until verified) | **Unknown from docs** | Example advertises client `fs`/`terminal` true, but docs do not show whether Grok calls them; treat as **unknown/unverified** |

**Verified vs not verified — explicit note.**

- Verified by reading primary documentation/source and the tinybots tree: protocol methods and v1/v2 status; adapter entrypoints and published versions; the feature statements above; existing tinybots executor/broker/event code paths.
- Observed locally on `cnie-macmini-kun` on 1 January 2027 only: `agy 1.6.7`, `opencode 2.1.2`, `pi 1.12.0`, `grok 1.0.122`, `codex-cli 0.178.0`, `claude 2.1.357`; adapter binaries were not installed on PATH. Local versions are observations, not support guarantees.
- Not verified: end-to-end prompt runs (they would consume subscription quota), Grok permission/steering behaviour, Antigravity's exact steering wire method, and whether each adapter actually honours every permission denial for every internal tool. These must be covered by an isolated spike before relying on them.

---

## 3. Design: node as ACP client and session supervisor

### 3.1 Architecture and invariants

```mermaid
flowchart LR
  subgraph Cloud["Cloudflare account"]
    PWA[PWA / chat / Work]
    W[Worker + API]
    Hub[Hub DO: node WSS + tool broker]
    Bot[Bot DO: Pi loop + SQLite events + agent activity snapshot]
    PWA <--> W <--> Hub
    W <--> Bot
    Hub <--> Bot
  end

  subgraph Node["tinybots-node on each computer"]
    Gate[gate + PermissionEngine; settings.toml is live]
    Sup[ACP session supervisor; one child + one ACP session per agent_* call]
    Legacy[legacy CLI executors; one-shot headless]
    Norm[activity normalizer + coalescer]
    Term[terminal manager]
    FS[fs bridge]
    Audit[local JSONL audit]
    Gate --> Sup
    Gate --> Legacy
    Sup --> Norm
    Sup --> Term
    Sup --> FS
    Sup --> Audit
    Term --> Audit
    FS --> Audit
  end

  Agent[agent ACP child process over stdio JSON-RPC]

  Hub -- "existing call: agent_* task,cwd" --> Gate
  Gate --> Sup
  Sup <-->|initialize / session/new / session/prompt / session/update / request_permission / fs/* terminal/*| Agent
  Norm -- "call_event / call_snapshot (only after hub opt-in)" --> Hub
  Hub --> Bot
  Bot --> W --> PWA
  Bot -- "call_control: steer / interrupt / permission decision" --> Hub
  Hub --> Sup
```

**Invariants:**

1. **Cloud never speaks ACP.** Hub/Bot DO/PWA cannot call `session/set_mode`, choose a permission option, supply arbitrary ACP methods, or read raw agent `_meta`/environment. The only cloud→node controls are existing `call`/`cancel` and the new, narrow, versioned `call_control` actions.
2. **`settings.toml` stays the only local permission authority.** ACP `session/request_permission` is evaluated against live settings, never a cloud copy. The cloud may show a node-issued question and return yes/no; the node re-evaluates before answering the agent.
3. **Old wire stays old unless both sides opt in.** Node advertises a new capability in `x-tinybots-node-caps`; Hub enables new frames only with `hub_features`. An older Hub closes the socket on unknown frame types, so no new frame may be sent before opt-in. An older node simply never produces activity/controls.
4. **Final result contract is preserved.** `agent_*` still returns the same MCP tool result shape with final answer and `agentMeta`; the broker/Work pipeline is not rebuilt around ACP. Activity is additive UI data.
5. **No silent retry after a prompt is sent.** ACP runtime fallback to legacy CLI is allowed only before `session/prompt` is dispatched. After dispatch, failure/cancel is reported honestly; Work routing may decide to try another agent on a later run, with the existing handoff rules.

### 3.2 Node module shape

Proposed new node area (names illustrative, to keep the design concrete):

```text
crates/tinybots-node/src/agents/acp/
  transport.rs      stdio newline JSON-RPC, process group/Job Object, stderr ring, size caps
  client.rs         initialize/session methods; inbound request dispatcher; JSON-RPC id map
  supervisor.rs     per-call session state machine, deadlines, cancellation, cleanup
  normalize.rs      ACP session/update -> normalized activity blocks/events
  policy.rs         local approval policy, permission option selection, one-shot grants
  fs_bridge.rs      fs/read_text_file + fs/write_text_file via PermissionEngine
  terminal.rs       terminal/* process manager, output limits, kill/release
  auth.rs           non-interactive auth decisions + signed-out classification
```

Use the official Rust schema/runtime crate (`agent-client-protocol` / `agent-client-protocol-schema`, latest checked **v1.26.1 / schema v1.39.1**) if its MSRV and binary size fit the node; otherwise use its schema types/generated equivalents. This needs a small build spike; no dependency is adopted by this doc.

`LocalExecutor::execute` keeps dispatching `agent_*` tools. **Evaluate `approval` first:** `deny` refuses the run; `ask` requires an ACP runtime and an approval UI that can honour it, otherwise fail closed with a clear error. Legacy CLI selection or fallback is permitted only with `approval = auto`, and only when `runtime = cli` or `runtime = auto`.

- **legacy CLI** (current path, unchanged) with `approval = auto` when runtime is `cli` (the initial default), no ACP entrypoint is locally available, the agent's parity row has not been verified for `auto`, or the Hub does not offer the required activity/control channel; or
- **ACP supervisor** when runtime is `acp` (explicit local opt-in) or `auto` for a verified agent. With `approval = auto` and `runtime = auto`, an ACP **transport/entrypoint/initialization-unavailable** failure before prompt dispatch may fall back once to legacy CLI and report the actual runtime. A local policy rejection, auth-required result, session/new policy error, or anything after prompt dispatch is never converted into a legacy fallback. With forced `acp`, every startup failure (including a Hub without ACP support) is returned as an error rather than silently changing runtime.

### 3.3 Runtime selection, launch and authentication

Add local-only settings under `[agents]` in `settings.toml` (schema v5; see §8 for compatibility):

```toml
[agents]
# existing per-agent booleans and timeout_min stay
runtime = "cli"            # cli (initial default) | acp (explicit opt-in) | auto (verified agents only)
approval = "auto"           # auto (initial default) | ask (with approval UI) | deny
approval_timeout_min = 10   # local cap; must also be bounded by call deadline
```

Per-call launch selection:

| Agent | ACP command probed/launched | Notes |
| --- | --- | --- |
| Codex | `codex-acp` (configured/PATH) | Do not auto-`npx` at runtime. `npx -y` downloads mutable code and needs network; bundling/pinning is an owner question. Pass `CODEX_PATH` only if pointing at the owner's existing binary. |
| Claude | `claude-agent-acp` (configured/PATH) | Same no-auto-download rule. `CLAUDE_CODE_EXECUTABLE` may point at owner's Claude Code ≥ 2.1.327. Do not read credentials. |
| Antigravity | `agy acp --sandbox` (proposed default; add `--process-per-session` if one process per session is already our model) | Never add `--dangerously-skip-permissions`. |
| OpenCode | `opencode acp` | One process per tinybots call in Phase 1 even though it can multiplex, for crash isolation and simple cleanup. |
| Pi | `pi-acp` (configured/PATH) | Community adapter; gate behind explicit local opt-in/experimental label until permission gap is accepted. |
| Grok | `grok --no-auto-update agent stdio` | `--no-auto-update` is documented for automation. |

**Defaults do not silently change on upgrade.** `runtime` starts as `cli` for existing installs; ACP is per-machine opt-in (`acp`, or `auto` only after that agent's parity row below is verified). `approval` stays `auto` unless the owner explicitly selects `ask` or `deny`; adding the setting later must never alter an omitted default. If the product later wants `ask` as the default for new installs, the local settings writer must write that value explicitly and record the schema/default migration rather than relying on omission.

**Parity gate before `auto` (or enabling ACP for an agent):** the legacy templates are not merely wrappers; they enforce specific isolation. `auto` must not select ACP for an agent until the ACP path matches or improves the relevant row. `acp` may be offered as an explicit experimental choice only after the owner sees the trade-off.

| Agent | Legacy isolation in current `agents.rs` | ACP parity duties to verify before `auto` |
| --- | --- | --- |
| Codex | `workspace-write`, `exclude_slash_tmp` and `exclude_tmpdir_env_var`, `--ephemeral`, `approval_policy=never`; isolated mode ignores user config/rules | Same write/tmp/network scope via mode/config, no persisted session/transcript, project config/MCP rules, no `agent-full-access`/host-sandbox unless outer isolation exists |
| Claude | `acceptEdits`, `--permission-prompts none`, `--no-session-persistence`, `--restricted` or user-only settings | Adapter currently starts without workspace-trust dialog and loads project `.claude/settings*.json` hooks unless constrained; must match legacy project-settings exclusion, session non-persistence, MCP/plugin scope, and permission mode |
| Antigravity | `--mode accept-edits --sandbox`, slash commands disabled when isolated | Confirm `--sandbox` applies under `agy acp`; modes, hooks (`.agents` + global), MCP servers, session persistence, and own permission rules must not widen scope |
| OpenCode | `run --standalone --auto`, no shared background server | Confirm ACP private server/standalone behaviour, own permissions/policies, session persistence/load, MCP/config load scope |
| Pi | `--no-session --no-approve`, `--no-mcp` when isolated | Adapter runs pi RPC, keeps session mapping/files, loads pi extensions/hooks; must control persistence and tool availability; no tool-permission flow |
| Grok | `--always-approve --permission-mode bypassPermissions --no-memory --no-auto-update` (legacy itself is permissive) | Permission/steering/fs/terminal behaviour is undocumented; verify mode/approval, memory/session persistence, and auto-update suppression under ACP |

**One ACP session and one child process per `agent_*` call (Phase 1).** Today each call is already a fresh CLI process; this avoids cross-call session leaks, makes permission/cancel scoping unambiguous, and works with adapters that do not multiplex. A later phase may pool or resume sessions for a Work, but should not do so silently.

**Launch environment and `use_own_setup`:** preserve the current semantics of `agents.use_own_setup`. With own setup on, the adapter/agent may load the owner's config, MCP servers, skills and extensions, as today. With it off, pass each adapter's isolation mechanism where documented; do not invent flags. Inherit the owner's login PATH and normal environment, but never forward Hub-provided environment data. Log only bounded diagnostics locally. ACP sessions may leave vendor transcripts on disk even when legacy uses ephemeral/no-session flags; parity must explicitly disable or accept that persistence before `auto`.

**Initialization and client capabilities:**

- Send `initialize` with `protocolVersion: 1`, `clientInfo: {name:"tinybots-node", version}`, and only capabilities the node can actually serve:
  - `fs: {readTextFile: true, writeTextFile: true}` and `terminal: true` **if** the local build supports the bridges; live `settings.toml` decides each call. (Advertising the capability and then denying when Settings turns the group off is valid policy; it lets an agent try the bridge and receive a clean denial.)
  - `plan: {}` if `plan_update`/`plan_removed` are normalized; otherwise handle legacy `plan`.
  - Do **not** advertise `auth.terminal`, `elicitation`, subagents, compaction, or notices in Phase 1. Agents must not send those updates without the capability. Add them later with UI support.
- Record `agentCapabilities`, `authMethods`, `agentInfo`, `_meta.steering.supported` (vendor/pre-standard extension), and whether the adapter claims load/resume/close. Do not base security decisions on self-reported `agentInfo`; use the local launch configuration.
- **Modes/config:** choose the narrowest working initial mode from local policy; never pass through cloud-selected modes. Never select `agent-full-access`, `bypassPermissions`, `--dangerously-skip-permissions`, or an auto mode that bypasses asking when `approval = "ask"`. Filter/ignore agent-advertised modes or config options that would broaden access. Exact per-adapter mode IDs must be verified in the spike (for example Codex adapter's `workspace-write` vs `read-only`, Antigravity's default vs accept-edits, Claude default permission mode).
- **Authentication:** never launch browser/terminal/device-code login from a bot call. Do not read or forward credentials. If `session/new` or a prompt returns auth-required, map it to `ready: "signed_out"` and a clear local-login message, exactly like today's CLI signed-out handling. The one allowed exception is a narrowly allowlisted, non-interactive `authenticate` for an adapter that advertises a method using **already cached local credentials** (for example Grok's documented `cached_token` + `_meta.headless: true` flow); no secrets are collected or sent to the cloud.
- **Session creation:** `session/new` uses the authorized canonical `cwd`; no `additionalDirectories` in Phase 1 (avoid widening the root set). Initially `mcpServers: []`; Phase 3 may pass a tinybots-local MCP server for bridged tools. Capture `sessionId`, `modes`, `configOptions`, and any setup warnings. If required config options show the agent could not apply a safe mode, fail closed or return an explicit policy error rather than prompting under a broader mode.

---

## 4. Live activity: node → Hub → Bot DO → PWA

### 4.1 Normalized activity model

The node translates ACP `session/update` into a versioned, bounded, UI-oriented model. Suggested normalized activities:

| Normalized kind | Derived from | Fields / behaviour |
| --- | --- | --- |
| `started` | local launch + initialize + session/new | runtime (`acp`/`cli`), agent id, adapter/vendor version, capabilities (`steer`, `fs`, `terminal`, `load/resume/close`), effective mode summary, status. |
| `message_delta` | `agent_message_chunk`, `agent_thought_chunk`, `user_message_chunk` | `blockId` (`messageId` when present, otherwise generated stable per stream), `role: assistant / thought / user`, `delta`, optional `replace`. Coalesce; preserve order per block. |
| `message` | whole-message updates if future adapter sends them | `blockId`, role, full text, `replace: true`. |
| `tool_call` / `tool_call_update` | `tool_call`, `tool_call_update` | `toolCallId`, title (truncated, plain text), `kind`, `status` (`pending / in_progress / completed / failed / cancelled`), `locations` (paths only), bounded content (text snippets, diff summary/paths, terminal id), optional `rawInput` only if policy permits; never auto-open locations. |
| `plan` | `plan`, `plan_update`, `plan_removed` | `planId` (generated if legacy), entries with content/priority/status; replacement semantics; empty list clears. |
| `usage` | `usage_update`, token-usage fields where present | context `used`, `size`, optional `cost`; clearly labelled as context usage, **not** subscription quota. |
| `session_info` | `config_option_update`, `current_mode_update`, `session_info_update`, `available_commands_update` | Only allowlisted, non-sensitive display data (title, mode label, commands). Never forward credential-related config. |
| `status` | local lifecycle or ACP prompt completion | `running`, `waiting_permission`, `cancelling`, `idle`, `failed`; stop reason where available. |
| `permission_request` / `permission_resolved` | `session/request_permission` + local decision | See §6; carries node-issued `approvalId`, safe operation summary, expiry, resolution. |
| `steer_requested` / `steer_resolved` | `call_control` steer + local outcome | `steerId`, state, outcome (`injected / startedNewTurn / promptRequired / unsupported / failed`). |
| `ended` | final result/cancel/crash | outcome, duration, final agent metadata summary; final answer stays in the existing MCP result. |

**Normalization rules:**

- Keep ACP entity identity (`messageId`, `toolCallId`, `planId`) so interleaved updates patch the right item; do not rely on a single global order for blocks. For v1 tool calls, first `tool_call` creates and `tool_call_update` patches; if an update arrives first, create with defaults.
- Content is untrusted agent output. Strip/escape control sequences in tool output/terminal text; render Markdown with the existing sanitizer and no active HTML/scripts. Truncate safely on UTF-8 boundaries and mark truncation.
- Do **not** forward raw agent `_meta`, environment values, raw MCP configs, credentials or arbitrary unknown fields to the cloud. Allowlist normalized fields. Preserve unknown enum values only as a generic label, not arbitrary JSON.
- **Coalesce aggressively at the node**: message/thought deltas batched every ~150–250 ms or ~8 KiB per block (whichever first); tool status transitions and permission events sent immediately (with duplicate suppression). Planned per-call limits: 64 KiB max single frame, ~512 KiB total normalized activity per call, 16 KiB per tool output snippet, diff summaries capped, max 512 blocks. Final answer remains under the existing 64 KiB / 1.6 MiB result caps.
- **Priority and backpressure:** use separate high-priority and activity queues on the WSS output. Pongs, pings, results, permission events and cancel/steer controls must lead activity, **except** that a call’s final snapshot is a barrier before that call’s own `result` (chunks then result in order; see §4.2). Coalesce/drop activity before controls; rate-limit activity per call and enforce a Hub per-machine budget so event traffic cannot starve heartbeats (active calls disconnect after 5 s without a pong) or hammer Hub storage. Never drop permission requests, tool start/final status, cancel/steer results or terminal lifecycle; coalesce text deltas and drop intermediate verbose tool output with a `truncated` marker. If a gap occurs, a snapshot replaces state rather than silently losing a control event.
- **Sequence and snapshot:** every call has a monotonic `activitySeq` starting at 1. A `snapshot` carries the full materialized state at `activitySeq`; subsequent events apply incrementally. Duplicate frames are idempotent by `(callId, seq)`. Snapshots are chunked (§4.2) because the full state may exceed one frame. Node keeps the current normalized snapshot for each active (and recently finished) call while it may be needed for reconnect.

### 4.2 Thin-envelope extensions (capability-gated)

Add to the protocol package and Rust mirror only after an isolated protocol-contract PR:

- Node capability header value: e.g. `NODE_CAP_ACP = "acp-runtime"` in `x-tinybots-node-caps`.
- Hub feature: `hub_features.acp_runtime: true` (and possibly sub-features later), sent **only to nodes that advertised `acp-runtime`**. Until true, node does not send new frame types. This conditional is required because older node protocol types are strict and would discard the whole `hub_features` frame — including `open_calls` — on an unknown field. For an old Hub, node should normally keep using legacy CLI.

Proposed new frames:

| Frame | Direction | Shape (conceptual) | Purpose |
| --- | --- | --- | --- |
| `call_event` | Node → Hub | `{t:"call_event", m, id:<callId>, seq, event:{kind,...}}` | Incremental normalized activity. `id` is the existing tinybots call id, not an ACP id. |
| `call_snapshot` | Node → Hub | `{t:"call_snapshot", m, id, snapshot_id, seq, chunk_index, chunk_count, data}` | Chunked full replacement state at `seq`, each frame ≤ 64 KiB, total bounded (e.g. 512 KiB). Bot DO assembles only a complete snapshot_id and atomically replaces state; an incomplete snapshot is discarded when a newer snapshot starts. Used on connect/reconnect, after compaction, or on request. |
| `call_control` | Hub → Node | `{t:"call_control", m, id, control_id, action, ...}` | Narrow idempotent controls: `steer` `{text}`; `interrupt_agent` `{}`; `permission_decision` `{approval_id, decision: allow / deny}`; `request_snapshot` `{reason}`; `activity_ack` `{seq, final?: true}`. Node replies with `call_event` results/status or a snapshot. |

Existing `Frame::Cancel` stays the whole-call cancel (run interrupt/Work `now`/node pause). ACP-specific JSON-RPC ids, `sessionId`s, option ids and raw methods never cross this boundary. All new frames must pass the same machine-id gate, strict schema, size caps and unknown-frame rules; Hub sends `call_control` only for a call currently owned by that machine **or a recently finished call retained for final-snapshot repair**. On any `open_calls` reconnect, node sends snapshots for active calls and before any cached final result. Bot DO uses `request_snapshot` when it detects an activity gap and may send `activity_ack` to let node trim buffers. **Final snapshot barrier:** before sending a call’s terminal `result`, node sends the complete final snapshot and waits for `activity_ack {final:true}` (bounded timeout); only then does the result enter the high-priority queue. If the ack times out, the result is still sent but Bot DO accepts a marked final snapshot after the call ends without reopening work; non-final activity after end is ignored. Node never assumes delivery from a send alone.

### 4.3 Hub and Bot DO handling

**Routing.** Hub uses the existing persisted `machine_calls` relation to resolve `callId → botId`; this survives Hub hibernation/restart. Hub does not need run/work/session in its route: the Bot DO resolves those from `bot_agent_runs`. On `call_event`/`call_snapshot` for an accepted call, Hub forwards to the owning Bot DO in bounded batches. If the Bot DO is briefly unavailable, activity is best-effort; node keeps its bounded snapshot ring and the PWA/Bot DO repair via reconnect snapshot or `request_snapshot`. The invariant is that Bot DO remains the durable store and idempotent consumer (`(callId, seq)`). Non-final activity arriving after that call is terminal/ended is ignored (counted for diagnostics). A complete snapshot explicitly marked as the final snapshot is still accepted once after the result (from the node or a `request_snapshot` on a recently finished call), replaces the final blocks only, and never reopens the call/slot/result; Hub retains the `callId → botId` route for a bounded recent-calls window so this repair and final-snapshot ack still work after finish.

**Bot DO tables (proposed):**

- `bot_agent_runs`: one row per call (`call_id` PK, `run_id`, `work_id`, `session_id`, `bot_id`, `machine_id`, `agent_id`, `cwd`, `runtime`, `status`, `steerable`, `capabilities_json`, `started_at`, `ended_at`, `activity_seq`, `event_seq`, `error`). `activity_seq` is the block-apply cursor; `event_seq` is the per-bot stream cursor. The snapshot API reads both atomically.
- `bot_agent_blocks`: ordered materialized items per call (`call_id`, `ordinal`, `block_type`, `block_id`, `payload_json`, `updated_at`), covering messages/thoughts, tool calls (with latest status and bounded content), plans, notices/session info. Bounded total; oldest/verbose tool content truncated first.
- `bot_agent_permissions`: pending/resolved approval requests (`approval_id` random, `call_id`, `bot_id`, `run_id`, `work_id`, `session_id`, `machine_id`, `agent_id`, safe request payload, `status`, `created_at`, `expires_at`, `resolved_at`, `resolution`, `resolver_device`), durable until resolved/expired and then compacted by existing retention.
- `bot_agent_steers`: steering attempt ledger (`steer_id`, `call_id`, text ref, state, outcome) linked to the existing queued/Work message, so a reconnect or event replay doesn't resend a steer.

**Events.** Add one `ApiEvent` family — e.g. `type: "agent.activity"` — carrying `{callId, sessionId, runId?, workId?, activitySeq, botEventSeq, snapshot?: true, activity:{...}}`. `permission.requested`/`resolved` remain persisted in `bot_agent_permissions` and are also emitted as activities. Add corresponding API snapshot reads:

- `GET /api/bots/:botId/agent-runs/:callId` → materialized snapshot (`blocks`, `tools`, `plans`, `status`, `capabilities`, `permissions`, `activitySeq`, `botEventSeq` read atomically).
- Include the active call's concise activity handle/snapshot in chat history (`ApiHistory`) and Work thread responses so opening a session immediately shows the live card without waiting for replay events.

**Persistence and replay:**

- Materialized blocks/status are authoritative for what the PWA renders. Persist only **coarse milestone** `agent.activity` rows in `bot_events` (started, tool/plan/status transitions, permission request/resolved, steer request/resolved, snapshot-ready, ended); they are bounded per call and get an explicit pruning rule tied to run retention. Text/thought deltas and intermediate tool-output updates are applied live to `bot_agent_blocks` and sent over a **separate live-only channel** (e.g. `agent.activity.delta`, no bot-wide `seq`) ordered by `(callId, activitySeq)`; the existing web live store must handle this path without its `seq <= cursor` discard and without moving `lastSeq`. They are never appended as an unbounded `bot_events` stream. `bot_events` currently has no general retention and catch-up is unbounded; this design must not rely on a general purge. On every reconnect/load the PWA fetches the snapshot, so missed live deltas do not require replay.
- `agent.activity` is intentionally not suppressed by `#shouldSuppressWorkSessionEvent` (which only handles `session.*` and `run.*`). The PWA routes by `workId`/`sessionId` so Work activity goes to the Work drawer and chat activity to chat; the number of milestone rows is bounded.
- `bot_events` per-bot `seq` (used by `/api/events?after=`) and per-call `activitySeq` are separate. The snapshot response returns both from one SQLite read. PWA applies activity blocks using the snapshot/`activitySeq`, and reconnects the event stream using `botEventSeq`. A gap or unknown `activitySeq` triggers `request_snapshot`/refetch; an incomplete chunked snapshot is never applied.
- Bot DO hibernation/restart loses nothing: snapshot tables and coarse events are in SQLite. Node keeps active calls while disconnected only when `keep-calls` applies (existing 5-minute default); see §7.
- **Work approval state:** a pending ACP permission does **not** move the Work to `needs_you` in this design. `needs_you` releases the Work execution slot and has separate approval predicates; the local agent is still alive and holding the slot. Keep Work `running`, expose an optional `pendingApproval`/`agentNeedsYou` flag in `ApiWorkV2` and Work events/projection, keep the slot and folder reservation, and use the existing stall/notification path with a new attention flag. Routine-origin Works follow the same rule (no auto-approval). If the owner later wants `needs_you`, all slot, clock, `#hasParkedApproval` and routine rules must be updated together; do not reuse the connector/step approval path piecemeal.
- Retention follows the owning chat/Work retention (including archive auto-delete rules); active-run activity is never pruned mid-run. Tool outputs and commands may contain sensitive data: apply secret filters and bounded retention; whether agent thoughts should be sent/stored is an owner question (§10).

### 4.4 PWA presentation and replay

- **Work is the primary surface.** When a bot has `workEnabled`, main chat intentionally filters out `agent_*` tools, so a chat composer Steer/approval card only applies when Work is off or the bot is otherwise allowed to call agents there. The Work thread and its live card are the main UI; any chat support reuses the same components when agents are available.
- **Chat (when agents are available):** while an `agent_*` call runs, show one collapsible “Agent working” card in the run timeline: agent/runtime badge, status, plan checklist, rolling assistant text, and a compact list of tool calls (title, kind/status icon, path/command snippet, expandable bounded output/diff summary). Thoughts are collapsed by default and clearly labelled. When finished, collapse to a receipt (“Worked with Claude Code · 14 tool calls · 2m 10s”) with an expandable transcript; the canonical assistant reply remains the cloud Pi message. Do not duplicate the agent's final answer as a separate chat message.
- **Work:** show the same live card inside the Work thread and activity/details view. The Work model loop still receives only the existing final tool result/handoff; activity is for the owner, not injected into prompts. A pending permission sets the optional `pendingApproval` flag and renders the card while Work stays `running` (slot reserved).
- **Reconnect/reload:** on every load/reconnect the PWA fetches the snapshot (`activitySeq` + `botEventSeq`, read atomically), then attaches to `/api/events?after=<botEventSeq>`; live activity deltas with `activitySeq > lastApplied` are applied idempotently. If a chunked snapshot is incomplete or a gap/unknown `activitySeq` arrives, it requests/refetches the snapshot instead of guessing. Blocks patch by `(type, id)`; `message_delta` appends, `tool_call_update` patches, `plan` replaces, `snapshot` replaces whole call state once all chunks are present. Text is re-rendered through the existing safe Markdown path; terminal text is plain monospace with control sequences neutralized.
- **No streaming vs streaming:** old node/no `acp-runtime` has no activity events; existing run UI remains. New node + old Hub: `auto` keeps legacy CLI and forced `acp` returns a clear error, so there is no broken spinner.

---

## 5. Steering, queueing and interruption

### 5.1 User intents and ACP mapping

| User intent | Existing tinybots behaviour | ACP mapping / proposed behaviour | Fallback |
| --- | --- | --- | --- |
| **Queue** (chat queued message / Work `next_step` after step) | Stored/steered into cloud Pi loop; not injected into local agent turn | Unchanged. Cloud Pi reads after the current tool returns. No ACP traffic. | Always available. |
| **Steer active local agent** (new explicit control) | Does not exist today | Node sends `_session/steering` when agent advertises `_meta.steering.supported`; only while an ACP turn is active. Outcome `injected` = guidance delivered into same turn. `promptRequired` / no active turn = not consumed. | Queue for next step; or offer Interrupt & send. Button hidden when unsupported. |
| **Interrupt** (chat interrupt / Work `now`) | Aborts current cloud run; cancels active tool call; Work restarts with new guidance | Existing cloud abort → broker cancels call → `Frame::Cancel` → node sends `session/cancel`, answers pending permissions `cancelled`, waits for `stopReason:"cancelled"`, cleans up. Work restarts as today. | Same; hard-kill child after grace. |
| **Stop agent only** (new optional control on activity card) | Does not exist; today's interrupt also stops the cloud run | `call_control interrupt_agent` → node sends `session/cancel` only. ACP prompt returns cancelled; the `agent_*` tool returns a controlled cancelled outcome to cloud Pi, which can explain/continue. Cloud run stays alive. | Existing Interrupt stops everything. |

### 5.2 Steering details

- **Capability detection:** node records `_meta.steering.supported === true` at initialize and includes `steerable: true` in the `started` activity. Codex and Pi document `_session/steering`; Claude supports steering on v1; Antigravity's active-prompt steering is documented behaviour but its wire shape is not specified — enable only after a spike. OpenCode is not steerable (one prompt at a time).
- **Wire shape (pre-standard extension):**

```json
{"jsonrpc":"2.0","id":42,"method":"_session/steering","params":{
  "sessionId":"...",
  "prompt":[{"type":"text","text":"Focus on the parser first; skip the docs."}],
  "_meta":{"steering":{"idleBehavior":"promptRequired"}}
}}
```

  Outcomes: `injected` → message is in the running turn; `startedNewTurn` → only if we ever allow idle fallback (we set `promptRequired`, so normally not); `promptRequired` (reason `noRunningTurn`) → node did not consume it, cloud keeps it queued; `failed` or JSON-RPC error → report failure and keep as queued/retryable.
- **No automatic idle steering into a new ACP turn.** Starting a new turn inside the same `agent_*` tool call after the original prompt finished would change the one-call/one-turn contract and could duplicate side effects. If there is no active turn, steering becomes a normal queued chat message / Work next-step guidance.
- **Idempotency:** each steering request gets a `steerId` generated by Bot DO and is recorded in `bot_agent_steers`; node dedupes by `steerId` and never auto-resends after reconnect. If the WSS drops after send and no receipt is observed, Bot DO labels the message “delivery unknown” rather than duplicating it. ACP v2's `idempotencyKey` is the future standard route.
- **Local gate on steer and settings changes:** steering is a new cloud-supplied prompt, so the node re-checks pause state, the agent switch, call active/cancelling state, authorized `cwd`, and text length/control characters immediately before sending `_session/steering`; it denies and records a length-only audit row if any check fails. If `settings.toml` is edited to turn that agent off or becomes invalid while a session runs, node cancels active ACP turns for that agent with audit reason “stopped: policy changed” (bounded cancel grace), rather than silently continuing under the old mode.
- **UX:** follow the existing optimistic-message convention: append the owner message to history immediately with “Steering…” (or “Queued” until accepted); on `steer_resolved`, mark “Steered” or fall back to queue with a short note. Work drawer keeps Send (`next_step`) and Interrupt (`now`), and adds a Steer action only while `steerable` is true. A chat Composer Steer affordance exists only when agents are allowed in that chat and a live local call is steerable. No new modal.

### 5.3 Interruption details

- **Keep reservations until cleanup completes (must-fix integration point).** Today `Frame::Cancel`/abort finalizes the node call immediately, caches a cancelled result and only then reaps the future; at the broker, `#cancelToolCall` clears the async job and releases the folder reservation as soon as cancel is sent; the Hub also ends calls itself (`cancelMachineCall` → fail immediately when disconnected; deadline grace ~10 s → synthetic timeout). With ACP’s multi-second grace and keep-calls window, any of those would let Work `now` or another bot edit the same folder while the old child is still running. For ACP calls add a `cancelling`/cleanup-pending phase at **all three layers**: node keeps the call in `in_flight` (active-bot count, concurrency slot, `WorkGuard`) and sends the terminal `result` only after the child is gone and cleanup completed; Hub keeps the call row open and does not synthesize terminal `timeout`/`unknown` until either the process-gone result/signal or a fallback deadline covering the keep-calls window plus cancel/kill grace; Broker/Bot DO keep the async job, folder reservation and run slot until that terminal result/cleanup signal or the fallback deadline. `cancelMachineCall` (connected or disconnected), deadline expiry, pause, disconnect-abort and shutdown all use this path; update every release path, not just `#cancelToolCall`: node `expire_calls`/`stop_in_flight_paused`/`abort_in_flight`/`abort_matching`; broker `#cancelToolCall`/`#cancelRemainingAsyncJobs`/`#resumeAsyncJobs`/`#releaseAsyncReservation`; Bot DO resume/abort/complete cleanup. A late real result after a synthetic timeout/unknown must still reconcile the bot state and release the reservation instead of being dropped. If cleanup misses the fallback deadline, force-kill the process group and mark cleanup-unknown/result lost, then release; Work `now` waits for cleanup/folder release before scheduling a replacement run in the same folder.
- **Graceful cancel path:** node sends `session/cancel` notification exactly once per active turn; marks turn `cancelling`; immediately answers every pending `session/request_permission` with `cancelled`; cancels pending fs/terminal requests and kills/releases terminals owned by that session; continues reading `session/update` until the original `session/prompt` response arrives with `cancelled` (accept late tool updates). If the agent responds with an error after we initiated cancel, treat it as cancelled for the result; log the protocol error locally.
- **Cancel deadline:** wait `CANCEL_GRACE` (proposed 5 s) for `stopReason:"cancelled"`; then SIGTERM the child process group, wait 2 s, then SIGKILL (Windows: kill Job Object). Always finalize after a hard cap; only after the process is gone and cleanup is done is the slot released, so a hung agent cannot pin a call or Work slot indefinitely.
- **Existing 100 ms cancel reaper must not truncate ACP cleanup.** `client.rs` currently aborts a cancelled executor's future after ~100 ms. ACP calls need an executor-owned graceful cancel path: `CancelToken` signals the supervisor, the supervisor owns the grace/kill timer, and the node finalizes only after the supervisor returns (or the hard deadline). This is an explicit code change in the ACP slice, not a behavioural regression for legacy CLI executors.
- **What the caller sees:** whole-run interrupt returns the existing `cancelled` result/stopped Work behaviour, with partial activity retained and marked interrupted. A narrow stop-agent returns a cancelled `agent_*` tool result to cloud Pi; the Work stays running unless the model chooses otherwise. Pending approval cards are resolved as cancelled so they cannot later be clicked.

---

## 6. Permissions, filesystem and terminal bridging

### 6.1 Trust model and hard rules

- **Two local boundaries — an explicit clarification of v7.** Today `[agents]` switches, the authorized `cwd` and each CLI's own sandbox govern agent-native tools; `[files]` and `[commands]` govern tinybots' own `fs_*`/`run_exec` tools. v7 §5.3 places the boundary after CLI delegation at the vendor sandbox, “not tinyBot's folder list”, and v7 §5.1 has no per-action local confirmation. ACP changes this only where tinybots itself executes an operation (`fs/*`, `terminal/*`) or where tinybots relays a vendor permission request. For **agent-native** `session/request_permission`, the hard gate is: agent enabled in `[agents]`, valid/readable settings, active call, authorized `cwd`, and an effective agent mode inside local policy. Do **not** require `files.enabled`/`commands.enabled` for agent-native tools, or an owner with Commands off + Codex on would work under CLI but break under ACP. Applying the Files/Commands groups or deny lists to agent-native tools is a v7 policy change and an owner decision (§10), not something to slip in through ACP.
- **Local policy first, always.** On every `session/request_permission`, `fs/*`, `terminal/*`, and approval decision, node re-reads live `settings.toml` and calls the permission engine/path guard. If the relevant group is off, the path/command is denied, `cwd` is unauthorized, or settings are invalid/closed, the node rejects locally regardless of cloud state. For node-executed `fs/*`/`terminal/*`, the Files/Commands groups and deny lists apply because tinybots is the executor.
- **Cloud cannot widen.** The cloud cannot send an ACP `optionId`, create an approval, choose `allow_always`, edit settings, or set agent modes. A cloud approval can only select one-shot `allow_once` for an operation **already inside the local pre-authorized envelope** (within the authorized session root, allowed by the local agent policy/mode, and not an execution-controlling file). Operations outside the session root, execution-controlling files, denied commands/paths, or unclassifiable/`other` operations are never cloud-approvable: the node denies them or, if a local desktop confirmation flow exists later, asks locally. This preserves the property that a compromised Hub cannot widen local authority.
- **One-shot only.** Node never auto-selects `allow_always` or `reject_always`; it prefers `allow_once` / `reject_once`. If an agent offers only persistent options, node rejects/cancels and explains that tinybots does not grant persistent permissions outside `settings.toml`. Users who want lasting permission change `settings.toml` locally. A user-initiated `reject_always` is narrower, but the simplest Phase 1 rule is likewise not to select it automatically.
- **Approval policy:** proposed `agents.approval` values:
  - `ask` (recommended once the approval UI ships): for an operation inside the pre-authorized envelope, show a one-shot owner approval card before selecting `allow_once`; read-only/search operations may auto-allow if configured/labelled. If the approval UI/runtime cannot honour `ask`, fail closed with a clear error — do not fall back to legacy CLI, which auto-approves.
  - `auto`: auto-select `allow_once` when local policy allows; preserves the low-friction behaviour of today's one-shot CLI executors.
  - `deny`: refuse every `agent_*` run on that machine (because legacy CLI cannot enforce per-action denial and auto-approves); node-owned `fs/*`/`terminal/*` still respect their own group switches.
- **Approval guarantees are limited by ACP.** `kind`, `locations`, `rawInput` and `title` are all agent-authored. Checking them validates the declaration, not what the process actually does. ACP permission requests are advisory; a buggy or malicious agent can ignore a denial. Only operations the node itself performs through the `fs/*`/`terminal/*` bridges are actually blocked by tinybots. Do not claim “denied actions are not executed” for agent-native tools.
- **No passkey decision assumed here.** Existing Passkey-verified approvals govern gated cloud actions. Whether a local one-shot ACP approval needs the same Passkey ceremony is an owner question (§10). The card must at minimum be rendered from Bot DO/node data, never from agent-authored markup, and must say what operation is being allowed in plain words.

### 6.2 `session/request_permission` mapping

**Policy evaluation order:**

1. Verify call/session is active, not cancelling, and the request belongs to our ACP child.
2. Classify from structured fields — `toolCall.kind`, `locations`, `content`, and `rawInput` when present — not from `title` or option `name`. Remember these are agent-supplied declarations. Unknown/unclassifiable operations fail toward denying or local-only handling; they never auto-allow.
3. For an agent-native tool, apply the agent-switch/cwd/mode gate from §6.1. If an operation can be reliably mapped, explicit deny-list entries may be applied as defense-in-depth, but the Files/Commands **group enable** flags are not agent switches. Operations outside the session root, execution-controlling files, denied commands/paths, or unclassifiable operations are not cloud-approvable.

| ACP tool kind / operation | Local classification (declared by agent) | Proposed auto / cloud-approval behaviour |
| --- | --- | --- |
| `read`, `search` | Agent enabled, valid settings, authorized cwd. In-root path vs outside root; apply explicit deny list if classifiable. | In-root may auto-allow in `auto`, or show cloud card in `ask`; outside root/denied → deny or local-only, never cloud approval. |
| `edit`, `delete`, `move` | Same hard gate; resolved declared paths; execution-controlling files (VCS hooks, shell rc, agent settings, MCP config, tinybots-related config) identified separately. | In-root may auto-allow in `auto` / cloud card in `ask`; execution-controlling or outside root → deny or local-only, never cloud approval. |
| `execute` | Same hard gate; declared command/args/cwd checked for denied paths/commands/wrappers when parseable; unknown/ambiguous command → not auto. | In-root ordinary command may auto-allow in `auto` / cloud card in `ask`; denied, outside root or unparseable → deny or local-only. |
| `fetch`, `other`, `switch_mode`, `think` | No generic auto-allow path. `switch_mode` is never accepted from agent/cloud (local-only). `think` is not an external operation. `fetch`/`other` unclassifiable. | Deny or local-only; never cloud-approve. |

4. Select only options actually offered by the agent: prefer `allow_once` for allow, `reject_once` for deny; if no compatible option exists, return `cancelled` (on cancel) or a rejected outcome / error. On turn cancel, always return `{"outcome":{"outcome":"cancelled"}}` for pending requests.
5. If the agent asked permission and then performs the same operation through node's v1 `fs/write_text_file` or `terminal/create` bridge, consume a short-lived one-shot grant keyed by session + operation fingerprint so the owner is not prompted twice. A grant is invalidated on cancel, expiry or settings change.

**Guarantee boundary:** steps 2–3 check what the agent declared, not the syscalls its process performs. For agent-native tools, denial/approval is advisory and depends on the agent honoring it; this is the ACP trust model. Only node-executed `fs/*` and `terminal/*` calls in §6.3 are stopped by tinybots before execution.

**Approval flow (when `ask`):**

```text
Agent → node: session/request_permission(toolCall, options)
node: local policy check → inside pre-authorized envelope? → create approvalId (random), fingerprint, expiry
node → Hub: call_event(permission_request, approvalId, safe display, expiresAt)
Hub → Bot DO: persist bot_agent_permissions + agent.activity event
Bot DO → PWA: approval card in Work (Work stays running, pendingApproval flag) or chat when allowed
Owner → Worker/API → Bot DO: allow/deny(approvalId)
Bot DO → Hub → node: call_control(permission_decision, approvalId, decision)
node: verify pending + expiry + call active + re-read settings/policy + still inside envelope
  allow → respond selected allow_once; otherwise reject_once / cancelled
node → Hub → Bot DO: permission_resolved(approvalId, result, reason)
```

- **Material shown to the owner:** node-authored summary of agent identity/runtime, tool kind, title truncated, full paths and command/args where safe, risk label (“changes files”, “runs a command”, “outside working folder”), and expiry. Treat agent-authored title/content as untrusted text; render as plain text/no HTML. Redact environment values and likely secrets; never include raw `_meta`.
- **Timeout/disconnect:** default deny/cancel at expiry; if the call is cancelling or node pauses, immediately resolve pending approvals cancelled. If the PWA was offline, the pending card is replayed from Bot DO on reconnect while still valid. If the node was disconnected and reconnects within the keep-call window, the card remains actionable; after node drops the call, it expires/cancels.
- **Audit:** write a local JSONL audit record for every permission request and decision (`tool: "acp.permission"`, bot/origin/call id, content-free summary such as kind/path or command name, local decision, result, duration, error). Register `acp.permission`, `acp.fs.read`, `acp.fs.write` and `acp.terminal.*` in the per-tool allowlist in `audit.rs`; unknown tool names would otherwise log every field as omitted. Never put full commands, prompts or file content into the local audit log (preserve v7 §5.4 rules).

### 6.3 `fs/*` and `terminal/*` bridges

These are **optional v1 client methods**. Implement them behind the live permission engine and advertise them only when compiled; agents that ignore them still need their own tools/sandbox. Because tinybots performs these operations itself, the Files/Commands group switches, deny lists, path guard and audit apply here (unlike agent-native permission requests in §6.2). V2 later replaces this surface with an MCP server.

| ACP client method | Node implementation and policy | Limits / audit |
| --- | --- | --- |
| `fs/read_text_file` | Resolve path (symlinks, `..`, case), require `files.enabled`, deny list + tinybots data-folder refusal; enforce session root set (outside `cwd` is denied or local-only, never cloud-approved); read UTF-8 text; apply optional `line`/`limit`. | Max read bytes; return clear JSON-RPC error on deny. Audit `acp.fs.read` with path and byte/line range only. |
| `fs/write_text_file` | Same path checks (write mode); reject directory/device; text only; writes to execution-controlling files are denied or local-only (never cloud-approved); write atomically/safely where possible; keep symlink protections. | Max content bytes; one-shot grant consumption as above. Audit path + bytes, never content. |
| `terminal/create` | Validate `command`/`args`/`cwd`/`env` through the same command policy as `run_exec`: commands enabled, command deny list, wrapper/path argument checks, authorized cwd, no NUL/control chars. **Phase 1 reject non-empty `env` overrides** unless allowlisted, because current command policy does not evaluate env and env can change program resolution/loading (`PATH`, `LD_PRELOAD`, `DYLD_*`, `PYTHONPATH`, `NODE_OPTIONS`, etc.). Spawn directly, no implicit shell; use own process group/Job Object. | Clamp `outputByteLimit` to local max; timeout = min(`commands.timeout_min`, call remaining deadline). Audit command name, arg count, cwd, exit code/duration; no args/stdin/env. Ask if approval=ask and no one-shot grant. |
| `terminal/output` | Return buffered output + exit status; strip control sequences for UI; truncate from beginning per spec, mark `truncated`. | Bounded ring buffer; never unbounded capture. |
| `terminal/wait_for_exit` | Await process exit with timeout/cancel; kill on caller cancellation. | Must not block other JSON-RPC handling. |
| `terminal/kill` / `terminal/release` | Kill process group/session; release buffers; release always kills if still running; idempotent. | Clean up all terminals on session end/cancel/node pause/stop. |
| JSON-RPC error handling | Denial returns a clear JSON-RPC error to the agent; nothing is executed. Pending fs/terminal requests on cancel are failed/cancelled promptly. | Count per session, cap concurrent terminals (e.g. 16), reject unknown ids. |

- The bridge handles requests **concurrently** with the reader loop so a long `terminal/wait_for_exit` or a permission wait cannot stall `session/update` or `session/cancel`.
- All approvals for fs/terminal operations follow §6.2; cancellation invalidates one-shot grants and kills children.
- **Crucial limitation:** none of the six agents was verified to route all built-in file/terminal work through v1 `fs/*`/`terminal/*`. Pi explicitly does not. Codex/Claude own their tools and sandbox; Antigravity and OpenCode own their tools; Grok is unknown. Therefore implementing these methods enables the common plane for agents that choose it, but does **not** by itself confine the others.
- **Closing the gap (Phase 3+):** (a) pass a tinybots-local MCP server in `session/new.mcpServers` exposing policy-checked file/command tools, which survives v2; (b) for each agent, locally disable or restrict built-in file/shell tools where the vendor supports it, or run the child inside an OS sandbox mapped from `settings.toml`; (c) keep `agents.approval`/local toggles as the hard gate. Until at least one of these is in place, the local trust boundary for agent-native tools is the agent's own sandbox/permission behaviour — the same limitation the current CLI executors already have, not something ACP magically removes.

---

## 7. Session lifecycle and failure handling

### 7.1 State machine

```text
starting ──▶ initializing ──▶ ready ──▶ prompting ──▶ completing ──▶ ended
                  │                         │  ▲            │
                  │                         ▼  │            └─ error / timeout
                  │                   waiting_permission
                  │                         │
                  └─ start failure          ▼
                                    cancelling ──▶ ended(cancelled)
any state ── child exit / EOF ──▶ ended(failed | unknown)
```

- **Per-call budgets:** startup steps (`spawn`, `initialize`, `session/new`) each get bounded timeouts (proposed 15 s / 15 s / 30 s) and the overall call deadline set by the Hub (existing `deadline_ms`) plus local `agents.timeout_min` (default 120 min). `session/prompt` runs under the tighter of the two. On startup timeout, kill process group and return a normal timeout error; auto-fallback to CLI is allowed only if no prompt was sent.
- **Prompt completion and final-answer parity:** when `session/prompt` returns a stopReason, do **not** concatenate all assistant narration as the final answer. Each agent adapter needs an extraction rule verified against the legacy parser: prefer an adapter-exposed final result when available; otherwise use the last non-empty assistant message block after the last tool call (or per-adapter messageId rule) and test multiple-message interleavings. If no assistant text exists, return an empty/failed answer honestly. Keep the exact `succeeded: true|false\nexit_code: ...\n\n<answer>` wrapper required by `storedJobAnswer`: synthetic `exit_code: 0` for `end_turn` success, `exit_code: 1` for non-success stop reasons, and `terminated by signal` for cancelled/crash (final values fixed by parity tests). `end_turn` → success; `max_tokens`/`max_turn_requests`/`refusal` → controlled failure; `cancelled` → cancelled. If the agent exits without a prompt response, fail with process-exit details and retain partial activity.
- **Finalize order:** on normal end, send `session/close` if advertised (bounded 2 s), close stdin, SIGTERM process group, then SIGKILL after 2 s. Kill/release all terminals; cancel pending approvals; drop session from registry; write final audit row; send the complete final snapshot (chunked) and wait for its ack (bounded), then emit the final result with `agentMeta` — the §4.2 barrier applies before the result.
- **Node pause / stop / revoke / shutdown:** pause stops in-flight calls (existing semantics): for each ACP session, initiate cancel, answer pending permissions `cancelled`, kill terminals, wait grace, force kill; keep the call’s slot/reservation until cleanup completes, return the cancelled result if the connection is still up, with audit result `stopped`; reject new calls. Shutdown/revoke does the same and closes the socket; no session survives node restart.
- **Live settings changes:** if `settings.toml` turns an agent off or becomes invalid, cancel that agent’s active ACP sessions with audit reason “stopped: policy changed” (bounded cancel grace); if paused, use the pause path above. Steering and permission decisions re-check live settings immediately. `fs/*`/`terminal/*` requests are denied from the moment their group switch is off or the file becomes invalid.
- **Unexpected process death:** stdout EOF or wait-status → fail all pending client requests and turn with a clear “agent process exited” error; synthesize failed/cancelled status for unfinished tools; cleanup terminals/approvals/process group; preserve partial activity; audit exit code/signal. Never auto-restart the same prompt.
- **Disconnect/reconnect:** with `keep-calls`/`open_calls`, active ACP calls may keep running for the existing `keep_calls_for` window (5 min default). Node buffers coalesced activity and pending approvals while holding the call slot/WorkGuard. On reconnect, first send complete chunked `call_snapshot`s (in `seq` order) for every still-open call; only then resume live events. For calls that finished offline, send the final snapshot and only afterwards the cached `result` — reversing today’s `reconcile_calls` order, which sends cached results immediately on `hub_features`. Stop/cleanup calls the Hub no longer waits for, keeping reservations until their process exits. Without `keep-calls`, node cancels/kills immediately on disconnect as today, retaining the call slot until cleanup and returning/recording the result only if reachable (otherwise unknown).
  - While disconnected, `approval = "auto"` can continue for locally allowed operations; `approval = "ask"` cannot obtain consent remotely, so pending asks wait until reconnect/timeout and then deny/cancel. This prevents unattended escalation while the cloud is absent.
- **Node restart / process loss:** Bot DO marks the in-flight run interrupted/unknown after the normal result timeout/lost-call reconciliation; Work/chat show the last persisted activity and “interrupted or unknown — not retried”. No silent resume. Phase 3 may let the owner explicitly resume a saved ACP session using `session/resume` (without replay) when the adapter advertises it and a local session mapping was retained; never automatic.
- **ACP session resume/load in the first slice:** not used. `session/new` per call; `session/load` replay could duplicate UI/history and is optional per agent. Keep provider session IDs only in node memory/logs as needed for diagnostics, not as cloud authority.

---

## 8. Backward compatibility, quota signals and Work routing

### 8.1 Tool contract and old/new combinations

- `agent_codex`, `agent_claude`, `agent_antigravity`, `agent_opencode`, `agent_pi`, and `agent_grok` keep their tool names and `{task, cwd}` schema. `agentMeta` keeps its existing fields and semantics; the node may add optional informational fields (e.g. `runtime: "acp" | "cli"`) that old cloud parsers ignore. Final answer + exit/success preamble format stays compatible with `storedJobAnswer`/Work handoff parsing.
- Node chooses ACP versus legacy locally. Runtime defaults to `cli` for existing installs; `acp` is an explicit local opt-in and `auto` is available only for agents whose parity row has been verified and when the Hub offers the required activity/control channel. Do not switch existing installs to ACP merely because the binary is present. Approval is evaluated first: `deny` refuses the run; `ask` requires ACP plus approval UI, otherwise it fails closed; legacy CLI is only allowed with `approval = auto`.
- **Fallback boundary:** with `approval = auto` and `runtime = auto`, only a transport/entrypoint/initialization-unavailable failure before `session/prompt` may run the legacy CLI once and report the real runtime. Local policy rejections, auth-required/session-policy errors, `approval = ask`/`deny`, or anything after prompt dispatch never fall back. With forced `acp`, return the error rather than silently changing runtime. Once a prompt is sent, never fallback, never retry in the same call.
- **Wire compatibility matrix:**

| Combination | Behaviour |
| --- | --- |
| New node + old Hub | No `acp_runtime` feature: `auto` keeps legacy CLI; forced `acp` returns a clear “Hub does not support ACP runtime” error. Never send new frames. |
| Old node + new Hub | No `acp-runtime` header capability → Hub behaves as today; no streaming/controls; result path unchanged. |
| New node + new Hub | Capability negotiated; ACP selected per local runtime policy, with legacy fallback intact. |
| New Bot DO/PWA + old node | No `agent.activity` events; existing run UI remains unchanged. |

- **Settings compatibility:** adding `[agents] runtime/approval` bumps settings schema to v5. Omit new keys while at defaults (like `use_own_setup`) so older apps can still parse the file. An older node that encounters a new `[agents]` field closes the AI Agents group only (the group parser is fail-closed per section), not the whole file; document and warn in the tray on downgrade. Because defaults are omitted, do not later change an omitted default silently: keep `runtime = cli` and `approval = auto` as initial defaults, or write an explicit value/migration if they change. Only local settings UI writes settings; no cloud frame modifies them.

### 8.2 `agentMeta`, `agent_usage`, quotas and limit-hit routing

- Preserve the existing `AgentRunObservation`, `AgentMeta`, `AgentUsageLink` and `agent_usage` frame pipeline. Both runtimes feed the same observation/classifier.
- ACP standardizes **live context usage** (`usage_update` used/size/cost) and token counts in some adapters/RFDs — **not subscription remaining percentage, reset time, or quota**. Do not map context occupancy to subscription `used_tokens`/`remaining_pct`/`reset_at`.
- `limitHit`, `reset_at`, `remaining_pct` continue to come from the existing provider-error classifiers (rate-limit event / structured error / stderr text) applied to ACP JSON-RPC errors, error messages and bounded stderr. If an adapter exposes vendor quota `_meta` or extensions (for example Codex adapter's account-quota docs), it can feed the same observation only after explicit verification and version gating; otherwise `status: "unknown"` with honest confidence.
- Map ACP failures to the same ready/error states: missing adapter/entrypoint or spawn ENOENT → `not_installed`; auth-required/signed-out → `signed_out`; quota/429 → `exhausted`/`limitHit` via classifier; success → `ok` (or unknown if no signal). `AgentUsageId`s already include `grok` after #283; keep all IDs unchanged.
- **Quota parity is per agent and gates `auto`.** Claude’s legacy structured `rate_limit_event` today supplies high-confidence status/reset, and `usedTokens` comes from structured CLI output. ACP’s standard `usage_update` is context occupancy, not subscription quota; some adapters expose per-call token usage or vendor quota extensions, others do not. Only map `usedTokens` from an explicit run/prompt usage total after confirming its semantics (never from context `used` alone). For each agent, run a parity fixture; if ACP loses the limit/reset signal or `usedTokens` relative to legacy, keep that agent on legacy/default and do not include it in `auto` (explicit `acp` opt-in only, with lower-confidence status shown honestly).
- Work executor selection (`packages/cloud/src/work/executor.ts`), `machine_agent_usage`, `lastUsedAtInFolder`, locked executor rules and `selectLimitFallback` remain untouched. ACP is not a new executor id and does not change routing priority. Work jobs/handoff keep using final answer and `used_tokens`; activity transcript is not sent to the next agent.
- Work `now` / `next_step` / switch-agent semantics remain: `now` still interrupts the cloud run and restarts; `next_step` still steers cloud Pi; switch still stops and starts a new run with the new agent. New explicit local-agent steer/cancel are additive.

---

## 9. Phased implementation plan

Each phase is independently shippable behind local settings; `cli` remains the default until an agent is explicitly opted in, and old CLI mode coexists throughout. No production changes are made by this design PR. **Sequencing correction from review:** settings, local permission mapping, audit and graceful-cancel/slot-retention plumbing ship in Phase 1 because Phase 1 already runs real agents; only the interactive approval cards, fs/terminal bridges and v2 seam wait for Phase 3.

### Phase 0 — isolated verification spike (no chat prompt spending)

- Build a fixture ACP agent process (newline JSON-RPC) with deterministic chunks, tool calls, plan, permission request, slow output, cancel, crash and exit. Use it for node tests and local handshakes that do not send model prompts.
- Verify Rust ACP crate MSRV/size; verify each parity-table row for one candidate agent at a time (isolation, persistence, project config/hooks/MCP, mode semantics); verify `_session/steering` on Codex/Claude/Pi fixtures; verify Antigravity active-turn steering wire shape; verify whether each installed agent calls client `fs/*`/`terminal/*` when advertised; verify snapshot chunking, cancel grace and slot retention against the fixture.
- Exit: one native agent (recommended OpenCode or Antigravity) passes parity for an opt-in Work-only slice; every unverified row remains `cli`/experimental.

### Phase 1 — foundation + live activity MVP (Work-first, opt-in)

1. Protocol: add capability-gated `call_event`, chunked `call_snapshot`, `call_control` (`request_snapshot`/`activity_ack`/steer/permission/interrupt actions) and `hub_features.acp_runtime` (only to nodes advertising `acp-runtime`), strict schemas and test vectors; preserve unknown-frame safety.
2. Node foundation: settings v5 fields (`runtime` default `cli`, `approval` default `auto`, timeout) with tray UI/default-preserving serialization; ACP supervisor/transport; local mode selection; `session/request_permission` policy mapping and audit (auto-allow `allow_once` inside the pre-authorized envelope, reject/cancel otherwise; never `allow_always`; no chat cards yet); graceful cancel with kept slots/reservations and live-settings enforcement; final answer/header/`agentMeta` extraction parity. Advertise no `fs/*`/`terminal/*` capabilities yet.
3. Cloud/UI: Hub forwards events by persisted `call_id → botId`, adds the ACP call `cancelling` state and retained recent-call routes, and does not free calls on cancel/disconnect/deadline before cleanup; Bot DO/broker release paths updated for cleanup-pending reservations, and Work `now`/restart waits for cleanup/folder release; Bot DO tables (`bot_agent_runs`, `bot_agent_blocks`, coarse `agent.activity` milestone events, separate live-only delta channel with `(callId, activitySeq)`, atomic snapshot with both cursors); PWA live “Agent working” card in **Work threads** (and chat only where agents are allowed), snapshot-first reconnect, chunked snapshot/final ack, `pendingApproval` placeholder for later.
4. Rollout gate: `runtime = acp` explicit opt-in for the verified agent; all others remain legacy. `ask` is not offered until Phase 3 UI; with `approval = ask` and no UI, fail closed rather than falling back to legacy; `deny` refuses agent runs. Quota-limit parity fixture must pass before the agent is eligible for `auto`; Claude/other agents with lost high-confidence rate-limit signals remain opt-in until resolved.
5. Exit criteria: live chunks/tool calls/plans appear in Work thread and survive DO hibernation/reload via snapshot; final answer wrapper/`agentMeta` match legacy for the selected agent; quota parity gates pass; crash/pause/cancel/deadline kill the process before releasing slots/folders at node, Hub, broker and Bot DO, including disconnect/keep-calls; final snapshot ack/late-result reconciliation works; old Hub/node unaffected.

### Phase 2 — controls (interrupt + steer)

1. User-facing interrupt/Work `now` maps through existing `Frame::Cancel` to ACP graceful cancel; it reuses Phase 1’s cleanup-pending reservation handling so Work waits for slot/folder release before restart; narrow “Stop agent” via `call_control interrupt_agent` optionally returns cancelled tool result while cloud run continues.
2. Steer via `_session/steering` with capability detection/local gate/optimistic ledger; enable on Codex/Claude/Pi fixtures, add Antigravity only after spike; OpenCode remains queue/interrupt. Work is the primary UI; Steer button only when `steerable`.
3. Exit criteria: interrupt settles `cancelled` or kills within bounded time and never frees the folder before process exit, except at the documented fallback cleanup deadline where the call is marked cleanup-unknown; steer is delivered at most once and falls back clearly to queue when unsupported/idle; unsupported agents never show a dead control.

### Phase 3 — unified approvals, restricted fs/terminal bridge, v2 seam

1. Interactive `approval = ask` cards in Work (and allowed chat), durable pending store + owner decision API, timeout/disconnect/cancel handling, Passkey decision per §10; cloud decisions limited to locally pre-authorized envelope (no out-of-root/execution-controlling cloud approval).
2. Implement v1 `fs/read_text_file`, `fs/write_text_file`, `terminal/*` bridges with Files/Commands groups, deny lists, env restriction, terminal manager, audit allowlist and one-shot grants; advertise capabilities only for verified nodes/agents. Link them to Work/chat approval only inside the same envelope; outside-root/execution-controlling remain denied or local-only.
3. Add optional tinybots-local MCP tool server for sessions (policy-checked file/command tools), evaluate per-agent built-in tool restrictions or OS sandbox for Pi/Grok/others, and add per-agent `auto` rollout only after parity tests pass.
4. Add ACP v2 adapter behind version negotiation only after v2 is frozen and at least two supported agents expose stable v2; map `state_update`/prompt lifecycle/resume replay into the normalized model. v1 remains supported.
5. Exit criteria: denied operations are not executed **by node-owned fs/terminal bridges** (agent-native permission requests remain advisory and are labelled as such); settings changes take effect immediately; audit records exist and pass allowlist; Pi/Grok limitations are visible in tray/UI; old CLI remains selectable.

---

## 10. Open risks and questions for the owner

1. **v1 now vs waiting for v2.** Proposal: ship v1 now, keep v2 preview out of production, and plan a local MCP bridge for client tools because v2 removes `fs/*`/`terminal/*`. Agree with v1-first, or want a v2 beta path earlier?
2. **Adapter distribution and trust.** Codex/Claude/Pi adapters were not installed on PATH here (`codex-acp`, `claude-agent-acp`, `pi-acp`). Should tinybots (a) require/guide local install, (b) bundle pinned adapter versions (supply chain, size, Node runtime), or (c) keep them opt-in/experimental? No runtime auto-`npx` download is proposed.
3. **Enforcement gap.** Current agents execute their own tools; ACP permission requests are advisory, and Pi documents no fs/terminal delegation and no tool-permission flow. Is “common approval UX + best-effort vendor enforcement” enough to enable ACP for an agent, or must an OS sandbox / disabled built-ins / mandatory local MCP tools be in place first?
4. **Policy semantics — v7 clarification/amendment.** Today `[files]`/`[commands]` apply to tinybots tools, while a local agent is gated by its own switch and cwd (v7 §5.3 says the boundary after delegation is the vendor sandbox). Should agent-native ACP permission requests stay under the agent switch/cwd/vendor sandbox (proposed), or should the Files/Commands groups and deny lists also block agent-native tools? The latter is stricter but changes existing behaviour.
5. **Cloud approval envelope.** Proposal: a chat approval can only confirm `allow_once` inside the session root/pre-authorized envelope; out-of-root paths and execution-controlling files are denied or require a local desktop confirmation, never cloud approval. Accept, or do you want a local desktop approval flow?
6. **Approval defaults and Passkey.** Keep `approval = auto` as the omitted default (proposed) with `ask` opt-in, or make new installs default to `ask` via explicit migration? Should each one-shot agent permission card require the existing Passkey ceremony, or is an ordinary signed-in owner click enough because it cannot widen local settings? What happens offline (proposal: wait to timeout, then deny/cancel)?
7. **Runtime rollout and defaults.** Proposal: `runtime = cli` initially; per-agent `acp` opt-in; `auto` only after the parity row and quota fixture pass. When/whether should existing installs ever switch automatically? Is per-agent experimental labelling for Pi/Grok acceptable?
8. **Steering semantics.** Is depending on pre-standard `_session/steering` acceptable in Phase 2? For Work, should Send stay cloud `next_step` while a separate Steer injects into the live agent, or should Work change its default when the agent is steerable? How do we avoid double-delivery to both cloud Pi and the agent?
9. **Activity retention and privacy.** How much agent transcript (assistant text, thoughts, tool commands/paths/output snippets) may be stored in Bot DO and for how long? Should thoughts be hidden and not persisted by default? Should tool output be dropped after run completion? Coarse `bot_events` milestones need a pruning rule.
10. **Quota parity.** ACP standardizes context usage, not subscription remaining/reset; Claude’s legacy structured rate-limit signal may be lost, and `usedTokens` needs a verified source. Should ACP remain disabled (`auto` gate) for any agent that loses high-confidence limit detection, or may we consume vendor-specific quota extensions per adapter after verification?
11. **Narrow stop vs whole-run interrupt.** Is an extra “Stop agent” control needed (keeps cloud run alive with a cancelled tool result), or should all interruptions continue to stop the whole run as today?
12. **Resuming after node restart.** Proposal: never auto-resume; optional explicit resume via ACP `session/resume` later if adapters persist sessions. Is cross-restart resumption needed for the first implementation?
13. **Platform scope and legacy behaviour.** First validation is macOS; Windows/Linux process groups/Job Objects, path guards, terminal output sanitation and command policy need separate validation before enabling bridges there. Also confirm the trade-off that ACP mode avoids full-access/bypass flags and may show more prompts or run slower than legacy CLI.

---

## 11. Sources checked (1 January 2027)

**ACP specification / project**

- ACP repository README and versioning: <https://github.com/agentclientprotocol/agent-client-protocol> (plus GitHub releases API, latest `v1.26.1`, `schema-v1.39.1`, `schema-v2.0.0-beta.9`, published 22 Dec 2026).
- ACP v1 introduction, overview, initialization, authentication, session setup, prompt turn, cancellation, transports, tool calls, file system, terminals, agent plan, session config options, security, schema: <https://agentclientprotocol.com/protocol/v1/> (individual pages fetched as Markdown on 1 Jan 2027).
- ACP v2 overview and migration guide: <https://agentclientprotocol.com/protocol/v2/overview> and <https://agentclientprotocol.com/protocol/v2/migration>.
- ACP agents directory and registry: <https://agentclientprotocol.com/get-started/agents> and <https://agentclientprotocol.com/get-started/registry>.

**Agent / adapter primary sources**

- Codex adapter README, steering, permissions, plans, session options, authentication, token usage: <https://github.com/agentclientprotocol/codex-acp> and `docs/steering.md`, `docs/permissions.md`, `docs/plans.md`, `docs/session-options.md`, `docs/authentication.md`, `docs/token-usage.md`; npm `@agentclientprotocol/codex-acp` 2.18.0.
- Claude Agent adapter README and ACP v2 preview notes: <https://github.com/agentclientprotocol/claude-agent-acp>; npm `@agentclientprotocol/claude-agent-acp` 0.120.1.
- Pi adapter README and limitations, adapter source `src/acp/agent.ts`: <https://github.com/svkozak/pi-acp>; npm `pi-acp` 0.0.36.
- OpenCode ACP docs: <https://opencode.ai/docs/cli/acp/>.
- Antigravity ACP docs, CLI reference, and releases JSON: <https://antigravity.google/docs/ide/extensions/acp>, <https://antigravity.google/docs/cli/reference>, <https://antigravity.google/api/releases.json>.
- Grok Build headless/ACP docs: <https://docs.grok.com/build/cli/headless-scripting#acp>.

**tinybots repository / issue**

- Issue #292 and PR #283 (`feat(node,cloud,web): add Grok Build local agent support`), audited at `origin/main` `3139806`.
- [Design v7](v7/design-v7.md), [16 Dec addendum](addendum-2026-12-16.md), [G-agent validation report](../validation/g-agent-cli-report.md).
- Current code: `crates/tinybots-node/src/executors/agents.rs`, `crates/tinybots-node/src/client.rs`, `crates/tinybots-node/src/permissions/{engine,settings,folders,commands}.rs`, `crates/tinybots-node/src/audit.rs`, `packages/protocol/src/frames.ts`, `packages/cloud/src/broker/index.ts`, `packages/cloud/src/work/{executor,store}.ts`, `packages/cloud/src/bot-do.ts`.

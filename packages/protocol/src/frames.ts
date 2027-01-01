import { z } from "zod";

/**
 * The 10 thin-envelope frame types defined by design v7 §6.4.
 *
 * Explicitly excluded by design: settings mutation, local rule editing,
 * resume-from-pause, telemetry toggles, and package installation frames.
 *
 * Four frames add owner-started remote updates. `update` only says "update
 * now": it carries no address, key or package, so the app still installs only
 * from its built-in signed feed. A node sends `update_info` and `update_status`
 * only after the Hub has sent `hub_features`, so an older Hub (which closes the
 * socket on unknown frames) never sees them. Older apps ignore unknown frames.
 *
 * `agent_usage` is narrower than telemetry: operational local-agent availability
 * state for the owner's own Hub, derived locally and visible in the app. A node
 * sends it only after advertising `agent-usage` in `x-tinybots-node-caps` and
 * receiving `hub_features.agent_usage === true`.
 *
 * `lost_calls` answers `hub_features.open_calls`, which the Hub sends only to a
 * node that advertises `keep-calls`. Together they let a command, file or agent
 * job finish while the connection is briefly down.
 *
 * `file_fetch`, `file_cancel` and `file_error` are tiny control frames for the
 * outbound file relay. File bytes never traverse the WebSocket; instead the
 * node streams bytes over outbound HTTPS POST to `upload_url`. The Hub sends
 * `hub_features.file_relay` and `file_fetch`/`file_cancel` only to a node that
 * advertises `file-relay`. `file_error` signals both pre-POST rejections and
 * mid-upload failures (including non-2xx upload responses and I/O errors).
 *
 * `call_event` and `call_control` carry bounded, normalized live progress and
 * narrow control actions (steer, one-shot permission decision, cancel) for
 * active ACP-backed local agent calls. Raw ACP JSON-RPC never crosses the
 * WebSocket, and cloud control actions never widen local `settings.toml`. Both
 * frames are gated on `agent-acp` / `hub_features.agent_acp === true`.
 *
 * `machine_report` carries the local agent CLIs actually installed on the
 * computer plus optional compact system stats from TinyStats when installed.
 * A node sends it only after advertising `machine-report` in
 * `x-tinybots-node-caps` and receiving `hub_features.machine_report === true`.
 */
export const FRAME_TYPES = [
  "hello",
  "challenge",
  "auth",
  "status",
  "ping",
  "pong",
  "call",
  "result",
  "cancel",
  "revoked",
  "hub_features",
  "update",
  "update_info",
  "update_status",
  "agent_usage",
  "lost_calls",
  "file_fetch",
  "file_cancel",
  "file_error",
  "call_event",
  "call_control",
  "machine_report",
] as const;

export type FrameType = (typeof FRAME_TYPES)[number];

export const NODE_TO_HUB_FRAME_TYPES = [
  "hello",
  "auth",
  "status",
  "ping",
  "pong",
  "result",
  "update_info",
  "update_status",
  "agent_usage",
  "lost_calls",
  "file_error",
  "call_event",
  "machine_report",
] as const;

export type NodeToHubFrameType = (typeof NODE_TO_HUB_FRAME_TYPES)[number];

export const HUB_TO_NODE_FRAME_TYPES = [
  "challenge",
  "ping",
  "pong",
  "call",
  "cancel",
  "revoked",
  "hub_features",
  "update",
  "file_fetch",
  "file_cancel",
  "call_control",
] as const;

export type HubToNodeFrameType = (typeof HUB_TO_NODE_FRAME_TYPES)[number];

/** Request header on the node's WebSocket upgrade: comma-separated extras it accepts. */
export const NODE_CAPS_HEADER = "x-tinybots-node-caps";
export const NODE_CAP_BOT_AVATAR = "bot-avatar";
export const NODE_CAP_AGENT_USAGE = "agent-usage";
/** The node keeps commands, file work and agents running through a short disconnect. */
export const NODE_CAP_KEEP_CALLS = "keep-calls";
/** The node supports outbound HTTPS streaming file relay controlled by `file_fetch` / `file_cancel`. */
export const NODE_CAP_FILE_RELAY = "file-relay";
/** The node supports live ACP agent progress (`call_event`) and control (`call_control`). */
export const NODE_CAP_AGENT_ACP = "agent-acp";
/** The node reports installed local agent CLIs and optional TinyStats system stats (`machine_report`). */
export const NODE_CAP_MACHINE_REPORT = "machine-report";

export const PLATFORMS = ["macos", "windows", "linux"] as const;
export type Platform = (typeof PLATFORMS)[number];
export const PlatformSchema = z.enum(PLATFORMS);

export const TOOL_KINDS = ["screen", "fs", "run", "agent"] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];
export const ToolKindSchema = z.enum(TOOL_KINDS);

export const ORIGINS = ["chat", "routine"] as const;
export type Origin = (typeof ORIGINS)[number];
export const OriginSchema = z.enum(ORIGINS);

export const RESULT_STATUSES = [
  "ok",
  "rejected_local",
  "paused",
  "busy",
  "too_large",
  "cancelled",
  "timeout",
] as const;
export type ResultStatus = (typeof RESULT_STATUSES)[number];
export const ResultStatusSchema = z.enum(RESULT_STATUSES);

const NonEmptyStringSchema = z.string().min(1);

/**
 * Activity strings are length-limited by Unicode code points, matching the
 * Rust node's `chars().count()` validation and truncation. Zod's own `.max()`
 * counts UTF-16 code units, which would reject Rust-valid strings containing
 * astral characters (for example emoji) near the limit.
 */
const UnicodeStringSchema = (max: number) =>
  z.string().refine((value) => Array.from(value).length <= max, {
    message: `String must contain at most ${max} Unicode characters`,
  });
const NonEmptyUnicodeStringSchema = (max: number) =>
  NonEmptyStringSchema.refine((value) => Array.from(value).length <= max, {
    message: `String must contain at most ${max} Unicode characters`,
  });

export const JsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const McpToolDefinitionSchema = z.looseObject({
  name: NonEmptyStringSchema,
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
});
export type McpToolDefinition = z.infer<typeof McpToolDefinitionSchema>;

export const ToolDescriptorSchema = z.strictObject({
  def: McpToolDefinitionSchema,
  kind: ToolKindSchema,
  readonly: z.boolean(),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;

export const McpToolsCallParamsSchema = z.looseObject({
  name: NonEmptyStringSchema,
  arguments: z.record(z.string(), z.unknown()).optional(),
});
export type McpToolsCallParams = z.infer<typeof McpToolsCallParamsSchema>;

export const McpToolsCallRequestSchema = z.looseObject({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  method: z.literal("tools/call"),
  params: McpToolsCallParamsSchema,
});
export type McpToolsCallRequest = z.infer<typeof McpToolsCallRequestSchema>;

export const JsonRpcErrorSchema = z.looseObject({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;

export const McpJsonRpcResponseSchema = z
  .looseObject({
    jsonrpc: z.literal("2.0"),
    id: JsonRpcIdSchema.nullable(),
    result: z.unknown().optional(),
    error: JsonRpcErrorSchema.optional(),
  })
  .refine((value) => (value.result !== undefined) !== (value.error !== undefined), {
    message: "JSON-RPC response must contain exactly one of 'result' or 'error'",
  });
export type McpJsonRpcResponse = z.infer<typeof McpJsonRpcResponseSchema>;

export const HelloFrameSchema = z.strictObject({
  t: z.literal("hello"),
  m: NonEmptyStringSchema,
  hub_id: NonEmptyStringSchema,
  platform: PlatformSchema,
  node_version: NonEmptyStringSchema,
});
export type HelloFrame = z.infer<typeof HelloFrameSchema>;

export const ChallengeFrameSchema = z.strictObject({
  t: z.literal("challenge"),
  nonce: NonEmptyStringSchema,
});
export type ChallengeFrame = z.infer<typeof ChallengeFrameSchema>;

export const AuthFrameSchema = z.strictObject({
  t: z.literal("auth"),
  sig: NonEmptyStringSchema,
});
export type AuthFrame = z.infer<typeof AuthFrameSchema>;

export const StatusFrameSchema = z.strictObject({
  t: z.literal("status"),
  m: NonEmptyStringSchema,
  paused: z.boolean(),
  tools_hash: NonEmptyStringSchema,
  tools: z.array(ToolDescriptorSchema),
});
export type StatusFrame = z.infer<typeof StatusFrameSchema>;

export const PingFrameSchema = z.strictObject({
  t: z.literal("ping"),
  ts: z.number().int().nonnegative().optional(),
});
export type PingFrame = z.infer<typeof PingFrameSchema>;

export const PongFrameSchema = z.strictObject({
  t: z.literal("pong"),
  ts: z.number().int().nonnegative().optional(),
});
export type PongFrame = z.infer<typeof PongFrameSchema>;

export const CallFrameSchema = z.strictObject({
  t: z.literal("call"),
  m: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
  bot: NonEmptyStringSchema,
  bot_name: z.string().optional(),
  /**
   * The bot's character id (a theme colour, or "obsidian"). Older apps reject
   * unknown fields, so the Hub sends it only to a node that asked for it.
   */
  bot_avatar: z.string().max(64).optional(),
  origin: OriginSchema,
  deadline_ms: z.number().int().positive().optional(),
  mcp: McpToolsCallRequestSchema,
});
export type CallFrame = z.infer<typeof CallFrameSchema>;

export const ResultFrameSchema = z.strictObject({
  t: z.literal("result"),
  m: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
  status: ResultStatusSchema,
  ms: z.number().int().nonnegative(),
  mcp: McpJsonRpcResponseSchema.optional(),
  error: z.string().optional(),
});
export type ResultFrame = z.infer<typeof ResultFrameSchema>;

export const CancelFrameSchema = z.strictObject({
  t: z.literal("cancel"),
  m: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
});
export type CancelFrame = z.infer<typeof CancelFrameSchema>;

export const RevokedFrameSchema = z.strictObject({
  t: z.literal("revoked"),
  m: NonEmptyStringSchema,
});
export type RevokedFrame = z.infer<typeof RevokedFrameSchema>;

export const HubFeaturesFrameSchema = z.strictObject({
  t: z.literal("hub_features"),
  remote_update: z.boolean(),
  /** Only sent to nodes that advertise `agent-usage`. */
  agent_usage: z.boolean().optional(),
  /**
   * Calls the Hub still waits for on this computer, possibly none. Only sent to
   * nodes that advertise `keep-calls`; receiving it tells the node that this
   * Hub will wait for running calls when the connection drops.
   */
  open_calls: z.array(NonEmptyStringSchema).optional(),
  /** Only sent to nodes that advertise `file-relay`. */
  file_relay: z.boolean().optional(),
  /** Only sent to nodes that advertise `agent-acp`. */
  agent_acp: z.boolean().optional(),
  /** Only sent to nodes that advertise `machine-report`. */
  machine_report: z.boolean().optional(),
});
export type HubFeaturesFrame = z.infer<typeof HubFeaturesFrameSchema>;

export const FileRangeSchema = z
  .strictObject({
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().nonnegative().optional(),
    /** Trailing byte count (`bytes=-<suffix>`). Mutually exclusive with `start`/`end`. */
    suffix: z.number().int().positive().optional(),
  })
  .refine(
    (range) => {
      if (range.suffix !== undefined) {
        return range.start === undefined && range.end === undefined;
      }
      if (range.start === undefined) return false;
      return range.end === undefined || range.end >= range.start;
    },
    {
      message:
        "range must specify either non-negative 'start' (with optional 'end' >= 'start') or positive 'suffix' alone",
    },
  );
export type FileRange = z.infer<typeof FileRangeSchema>;

/** Hub → Node control frame asking the node to stream a shared file over HTTPS POST. */
export const FileFetchFrameSchema = z.strictObject({
  t: z.literal("file_fetch"),
  req_id: NonEmptyStringSchema,
  file_id: NonEmptyStringSchema,
  upload_url: NonEmptyStringSchema,
  token: NonEmptyStringSchema,
  range: FileRangeSchema.optional(),
});
export type FileFetchFrame = z.infer<typeof FileFetchFrameSchema>;

/** Hub → Node control frame cancelling an in-flight `file_fetch` stream. */
export const FileCancelFrameSchema = z.strictObject({
  t: z.literal("file_cancel"),
  req_id: NonEmptyStringSchema,
});
export type FileCancelFrame = z.infer<typeof FileCancelFrameSchema>;

export const FILE_ERROR_CODES = [
  "not_found",
  "forbidden",
  "revoked",
  "range_not_satisfiable",
  "io_error",
  "invalid_url",
] as const;
export type FileErrorCode = (typeof FILE_ERROR_CODES)[number];
export const FileErrorCodeSchema = z.enum(FILE_ERROR_CODES);

/** Node → Hub control frame signalling pre-POST rejection or upload failure. */
export const FileErrorFrameSchema = z.strictObject({
  t: z.literal("file_error"),
  req_id: NonEmptyStringSchema,
  code: FileErrorCodeSchema,
  message: z.string(),
  /** Live file size in bytes when known (populated on `range_not_satisfiable`). */
  size: z.number().int().nonnegative().optional(),
});
export type FileErrorFrame = z.infer<typeof FileErrorFrameSchema>;

/** The `open_calls` this computer is not running and has no result for. */
export const LostCallsFrameSchema = z.strictObject({
  t: z.literal("lost_calls"),
  m: NonEmptyStringSchema,
  ids: z.array(NonEmptyStringSchema).min(1),
});
export type LostCallsFrame = z.infer<typeof LostCallsFrameSchema>;

/** `version` is the newest release the Hub saw, never a request to downgrade. */
export const UpdateFrameSchema = z.strictObject({
  t: z.literal("update"),
  m: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
  version: NonEmptyStringSchema.max(64).optional(),
});
export type UpdateFrame = z.infer<typeof UpdateFrameSchema>;

export const UPDATE_JOB_PHASES = [
  "waiting",
  "downloading",
  "installing",
  "restarting",
  "up_to_date",
  "failed",
] as const;
export type UpdateJobPhase = (typeof UPDATE_JOB_PHASES)[number];

export const MAX_UPDATE_ERROR_CHARS = 500;

export const UpdateJobSchema = z.strictObject({
  id: NonEmptyStringSchema,
  phase: z.enum(UPDATE_JOB_PHASES),
  version: NonEmptyStringSchema.max(64).optional(),
  progress: z.number().int().min(0).max(100).optional(),
  error: z.string().max(MAX_UPDATE_ERROR_CHARS).optional(),
});
export type UpdateJob = z.infer<typeof UpdateJobSchema>;

export const UPDATE_UNSUPPORTED_REASONS = ["deb", "unsupported_platform"] as const;
export type UpdateUnsupportedReason = (typeof UPDATE_UNSUPPORTED_REASONS)[number];

export const UpdateInfoFrameSchema = z.strictObject({
  t: z.literal("update_info"),
  m: NonEmptyStringSchema,
  /** Whether this install can apply an update the Hub asks for. */
  remote: z.boolean(),
  reason: z.enum(UPDATE_UNSUPPORTED_REASONS).optional(),
  /** Update feed platform key, for example `darwin-aarch64`. */
  target: NonEmptyStringSchema.max(64).optional(),
  /** The web-started update this app is running or last ran since it launched. */
  job: UpdateJobSchema.optional(),
});
export type UpdateInfoFrame = z.infer<typeof UpdateInfoFrameSchema>;

export const UpdateStatusFrameSchema = z.strictObject({
  t: z.literal("update_status"),
  m: NonEmptyStringSchema,
  job: UpdateJobSchema,
});
export type UpdateStatusFrame = z.infer<typeof UpdateStatusFrameSchema>;

export const AGENT_USAGE_IDS = ["codex", "claude", "antigravity", "opencode", "pi", "grok"] as const;
export type AgentUsageId = (typeof AGENT_USAGE_IDS)[number];
export const AgentUsageIdSchema = z.enum(AGENT_USAGE_IDS);

export const AGENT_READY_STATES = ["yes", "not_installed", "signed_out", "unknown"] as const;
export type AgentUsageReady = (typeof AGENT_READY_STATES)[number];
export const AgentUsageReadySchema = z.enum(AGENT_READY_STATES);

export const AGENT_USAGE_STATUSES = ["ok", "low", "exhausted", "unknown"] as const;
export type AgentUsageStatus = (typeof AGENT_USAGE_STATUSES)[number];
export const AgentUsageStatusSchema = z.enum(AGENT_USAGE_STATUSES);

export const AGENT_USAGE_SOURCES = ["probe", "run_error", "manual", "unknown"] as const;
export type AgentUsageSource = (typeof AGENT_USAGE_SOURCES)[number];
export const AgentUsageSourceSchema = z.enum(AGENT_USAGE_SOURCES);

export const AGENT_USAGE_CONFIDENCES = ["high", "low"] as const;
export type AgentUsageConfidence = (typeof AGENT_USAGE_CONFIDENCES)[number];
export const AgentUsageConfidenceSchema = z.enum(AGENT_USAGE_CONFIDENCES);

export const MAX_AGENT_USAGE_ENTRIES = 6;

export const AgentUsageEntrySchema = z.strictObject({
  agent_id: AgentUsageIdSchema,
  ready: AgentUsageReadySchema,
  status: AgentUsageStatusSchema,
  remaining_pct: z.number().int().min(0).max(100).optional(),
  used_tokens: z.number().int().nonnegative().optional(),
  reset_at: z.number().int().nonnegative().optional(),
  source: AgentUsageSourceSchema,
  confidence: AgentUsageConfidenceSchema,
  watching: z.boolean(),
  measured_at: z.number().int().nonnegative(),
});
export type AgentUsageEntry = z.infer<typeof AgentUsageEntrySchema>;

export const AgentUsageFrameSchema = z.strictObject({
  t: z.literal("agent_usage"),
  m: NonEmptyStringSchema,
  agents: z
    .array(AgentUsageEntrySchema)
    .max(MAX_AGENT_USAGE_ENTRIES)
    .refine(
      (entries) => new Set(entries.map((entry) => entry.agent_id)).size === entries.length,
      { message: "field 'agents' must not contain duplicate agent_id entries" },
    ),
});
export type AgentUsageFrame = z.infer<typeof AgentUsageFrameSchema>;

export const MachineCpuStatsSchema = z.strictObject({
  usage_pct: z.number().int().min(0).max(100).optional(),
  cores: z.number().int().nonnegative().optional(),
});
export type MachineCpuStats = z.infer<typeof MachineCpuStatsSchema>;

export const MachineMemoryStatsSchema = z.strictObject({
  used_bytes: z.number().int().nonnegative().optional(),
  total_bytes: z.number().int().nonnegative().optional(),
  pressure: NonEmptyStringSchema.optional(),
});
export type MachineMemoryStats = z.infer<typeof MachineMemoryStatsSchema>;

export const MachineGpuStatsSchema = z.strictObject({
  name: NonEmptyStringSchema.optional(),
  usage_pct: z.number().int().min(0).max(100).optional(),
  cores: z.number().int().nonnegative().optional(),
});
export type MachineGpuStats = z.infer<typeof MachineGpuStatsSchema>;

export const MachineNetworkStatsSchema = z.strictObject({
  interface: NonEmptyStringSchema.optional(),
  down: NonEmptyStringSchema.optional(),
  up: NonEmptyStringSchema.optional(),
});
export type MachineNetworkStats = z.infer<typeof MachineNetworkStatsSchema>;

export const MachineSmartDiskStatsSchema = z.strictObject({
  name: NonEmptyStringSchema,
  status: NonEmptyStringSchema.optional(),
  temperature_c: z.number().finite().optional(),
});
export type MachineSmartDiskStats = z.infer<typeof MachineSmartDiskStatsSchema>;

export const MachineSensorStatsSchema = z.strictObject({
  count: z.number().int().nonnegative().optional(),
  batteries: z.number().int().nonnegative().optional(),
  peripherals: z.number().int().nonnegative().optional(),
});
export type MachineSensorStats = z.infer<typeof MachineSensorStatsSchema>;

export const MachineSystemStatsSchema = z.strictObject({
  source: z.literal("tiny-stats"),
  measured_at: z.number().int().nonnegative(),
  cpu: MachineCpuStatsSchema.optional(),
  memory: MachineMemoryStatsSchema.optional(),
  gpu: z.array(MachineGpuStatsSchema).optional(),
  network: MachineNetworkStatsSchema.optional(),
  volumes: z.number().int().nonnegative().optional(),
  physical_disks: z.number().int().nonnegative().optional(),
  smart: z.array(MachineSmartDiskStatsSchema).optional(),
  processes: z.number().int().nonnegative().optional(),
  sensors: MachineSensorStatsSchema.optional(),
  sampler_ms: z.number().finite().nonnegative().optional(),
});
export type MachineSystemStats = z.infer<typeof MachineSystemStatsSchema>;

/** Node → Hub report of installed local agent CLIs and optional TinyStats system stats. */
export const MachineReportFrameSchema = z.strictObject({
  t: z.literal("machine_report"),
  m: NonEmptyStringSchema,
  agents: z
    .array(AgentUsageIdSchema)
    .max(MAX_AGENT_USAGE_ENTRIES)
    .refine((agents) => new Set(agents).size === agents.length, {
      message: "field 'agents' must not contain duplicate agent entries",
    }),
  stats: MachineSystemStatsSchema.optional(),
});
export type MachineReportFrame = z.infer<typeof MachineReportFrameSchema>;

export const MAX_CALL_EVENT_FRAME_BYTES = 65_536;
export const MAX_CALL_EVENT_TEXT_CHARS = 16_384;
export const MAX_CALL_CONTROL_TEXT_CHARS = 8_192;
export const MAX_PLAN_ENTRIES = 64;
export const MAX_TOOL_LOCATIONS = 32;
export const MAX_PERMISSION_OPTIONS = 16;

export const AGENT_RUNTIMES = ["acp", "cli"] as const;
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];
export const AgentRuntimeSchema = z.enum(AGENT_RUNTIMES);

export const CALL_ACTIVITY_STATES = [
  "starting",
  "running",
  "waiting_permission",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
] as const;
export type CallActivityState = (typeof CALL_ACTIVITY_STATES)[number];
export const CallActivityStateSchema = z.enum(CALL_ACTIVITY_STATES);

export const PERMISSION_OUTCOMES = ["allowed", "denied", "cancelled", "expired"] as const;
export type PermissionOutcome = (typeof PERMISSION_OUTCOMES)[number];
export const PermissionOutcomeSchema = z.enum(PERMISSION_OUTCOMES);

export const STEER_OUTCOMES = ["injected", "unsupported", "ended", "denied"] as const;
export type SteerOutcome = (typeof STEER_OUTCOMES)[number];
export const SteerOutcomeSchema = z.enum(STEER_OUTCOMES);

export const PlanEntrySchema = z.strictObject({
  content: UnicodeStringSchema(1_024),
  status: NonEmptyUnicodeStringSchema(64),
  priority: NonEmptyUnicodeStringSchema(32).optional(),
});
export type PlanEntry = z.infer<typeof PlanEntrySchema>;

export const PermissionOptionSchema = z.strictObject({
  option_id: NonEmptyUnicodeStringSchema(128),
  name: NonEmptyUnicodeStringSchema(256),
  kind: NonEmptyUnicodeStringSchema(64),
});
export type PermissionOption = z.infer<typeof PermissionOptionSchema>;

export const CallEventPayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("started"),
    runtime: AgentRuntimeSchema,
    agent: AgentUsageIdSchema,
    can_steer: z.boolean(),
    can_permission: z.boolean(),
    protocol_version: z.number().int().positive().optional(),
    agent_name: NonEmptyUnicodeStringSchema(128).optional(),
    agent_version: NonEmptyUnicodeStringSchema(64).optional(),
  }),
  z.strictObject({
    kind: z.literal("message_delta"),
    block_id: NonEmptyUnicodeStringSchema(128),
    text: UnicodeStringSchema(MAX_CALL_EVENT_TEXT_CHARS),
  }),
  z.strictObject({
    kind: z.literal("thought_delta"),
    block_id: NonEmptyUnicodeStringSchema(128),
    text: UnicodeStringSchema(MAX_CALL_EVENT_TEXT_CHARS),
  }),
  z.strictObject({
    kind: z.literal("tool_call"),
    tool_call_id: NonEmptyUnicodeStringSchema(128),
    title: UnicodeStringSchema(512),
    tool_kind: NonEmptyUnicodeStringSchema(64).optional(),
    status: NonEmptyUnicodeStringSchema(64),
    locations: z.array(NonEmptyUnicodeStringSchema(512)).max(MAX_TOOL_LOCATIONS).optional(),
    content: UnicodeStringSchema(MAX_CALL_EVENT_TEXT_CHARS).optional(),
  }),
  z.strictObject({
    kind: z.literal("plan"),
    entries: z.array(PlanEntrySchema).max(MAX_PLAN_ENTRIES),
  }),
  z.strictObject({
    kind: z.literal("usage"),
    used: z.number().int().nonnegative(),
    size: z.number().int().nonnegative(),
    cost_amount: NonEmptyUnicodeStringSchema(64).optional(),
    cost_currency: NonEmptyUnicodeStringSchema(16).optional(),
  }),
  z.strictObject({
    kind: z.literal("status"),
    state: CallActivityStateSchema,
    stop_reason: NonEmptyUnicodeStringSchema(64).optional(),
    message: UnicodeStringSchema(1_024).optional(),
  }),
  z.strictObject({
    kind: z.literal("permission_request"),
    approval_id: NonEmptyUnicodeStringSchema(128),
    title: UnicodeStringSchema(512),
    tool_kind: NonEmptyUnicodeStringSchema(64).optional(),
    risk: NonEmptyUnicodeStringSchema(128),
    options: z.array(PermissionOptionSchema).min(1).max(MAX_PERMISSION_OPTIONS),
    expires_at: z.number().int().nonnegative(),
  }),
  z.strictObject({
    kind: z.literal("permission_resolved"),
    approval_id: NonEmptyUnicodeStringSchema(128),
    outcome: PermissionOutcomeSchema,
    option_id: NonEmptyUnicodeStringSchema(128).optional(),
  }),
  z.strictObject({
    kind: z.literal("steer_resolved"),
    steer_id: NonEmptyUnicodeStringSchema(128),
    ok: z.boolean(),
    outcome: SteerOutcomeSchema,
    message: UnicodeStringSchema(512).optional(),
  }),
]);
export type CallEventPayload = z.infer<typeof CallEventPayloadSchema>;

/** Node → Hub live activity event for an active ACP-backed agent call. */
export const CallEventFrameSchema = z.strictObject({
  t: z.literal("call_event"),
  m: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
  seq: z.number().int().positive(),
  ts: z.number().int().nonnegative(),
  event: CallEventPayloadSchema,
});
export type CallEventFrame = z.infer<typeof CallEventFrameSchema>;

export const CallControlActionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("steer"),
    steer_id: NonEmptyUnicodeStringSchema(128),
    text: NonEmptyUnicodeStringSchema(MAX_CALL_CONTROL_TEXT_CHARS),
  }),
  z.strictObject({
    type: z.literal("permission_decision"),
    approval_id: NonEmptyUnicodeStringSchema(128),
    decision: z.enum(["allow", "deny"]),
    option_id: NonEmptyUnicodeStringSchema(128).optional(),
  }),
  z.strictObject({
    type: z.literal("cancel"),
    reason: UnicodeStringSchema(256).optional(),
  }),
]);
export type CallControlAction = z.infer<typeof CallControlActionSchema>;

/** Hub → Node narrow control action for an active ACP-backed agent call. */
export const CallControlFrameSchema = z.strictObject({
  t: z.literal("call_control"),
  m: NonEmptyStringSchema,
  id: NonEmptyStringSchema,
  action: CallControlActionSchema,
});
export type CallControlFrame = z.infer<typeof CallControlFrameSchema>;

export const FrameSchema = z.discriminatedUnion("t", [
  HelloFrameSchema,
  ChallengeFrameSchema,
  AuthFrameSchema,
  StatusFrameSchema,
  PingFrameSchema,
  PongFrameSchema,
  CallFrameSchema,
  ResultFrameSchema,
  CancelFrameSchema,
  RevokedFrameSchema,
  HubFeaturesFrameSchema,
  UpdateFrameSchema,
  UpdateInfoFrameSchema,
  UpdateStatusFrameSchema,
  AgentUsageFrameSchema,
  LostCallsFrameSchema,
  FileFetchFrameSchema,
  FileCancelFrameSchema,
  FileErrorFrameSchema,
  CallEventFrameSchema,
  CallControlFrameSchema,
  MachineReportFrameSchema,
]);
export type Frame = z.infer<typeof FrameSchema>;

export const NodeToHubFrameSchema = z.discriminatedUnion("t", [
  HelloFrameSchema,
  AuthFrameSchema,
  StatusFrameSchema,
  PingFrameSchema,
  PongFrameSchema,
  ResultFrameSchema,
  UpdateInfoFrameSchema,
  UpdateStatusFrameSchema,
  AgentUsageFrameSchema,
  LostCallsFrameSchema,
  FileErrorFrameSchema,
  CallEventFrameSchema,
  MachineReportFrameSchema,
]);
export type NodeToHubFrame = z.infer<typeof NodeToHubFrameSchema>;

export const HubToNodeFrameSchema = z.discriminatedUnion("t", [
  ChallengeFrameSchema,
  PingFrameSchema,
  PongFrameSchema,
  CallFrameSchema,
  CancelFrameSchema,
  RevokedFrameSchema,
  HubFeaturesFrameSchema,
  UpdateFrameSchema,
  FileFetchFrameSchema,
  FileCancelFrameSchema,
  CallControlFrameSchema,
]);
export type HubToNodeFrame = z.infer<typeof HubToNodeFrameSchema>;

export function parseFrame(input: unknown): Frame {
  return FrameSchema.parse(input);
}

export function safeParseFrame(input: unknown) {
  return FrameSchema.safeParse(input);
}

export function parseFrameJson(json: string): Frame {
  return FrameSchema.parse(JSON.parse(json));
}

export function serializeFrame(frame: Frame): string {
  return JSON.stringify(FrameSchema.parse(frame));
}

export function parseNodeToHubFrame(input: unknown): NodeToHubFrame {
  return NodeToHubFrameSchema.parse(input);
}

export function parseHubToNodeFrame(input: unknown): HubToNodeFrame {
  return HubToNodeFrameSchema.parse(input);
}

const NODE_TO_HUB_SET = new Set<string>(NODE_TO_HUB_FRAME_TYPES);
const HUB_TO_NODE_SET = new Set<string>(HUB_TO_NODE_FRAME_TYPES);

export function isNodeToHubFrame(frame: Frame): frame is NodeToHubFrame {
  return NODE_TO_HUB_SET.has(frame.t);
}

export function isHubToNodeFrame(frame: Frame): frame is HubToNodeFrame {
  return HUB_TO_NODE_SET.has(frame.t);
}

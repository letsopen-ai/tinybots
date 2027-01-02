# Per-message usage and duration

Assistant replies carry two optional figures for the run that wrote them: the tokens the model provider reported and how long the run took. They appear in the folded metadata under the reply (`2 tools · 2.3k tokens · 12s`) and in full after expanding it. This record says what the numbers mean and what they do not cover.

## Where they come from

- **Tokens** come from `bot_runs.usage_record_json`, written when a run finishes by `#readUsageSnapshot` from the model gateway's usage deltas. `inputTokens`, `outputTokens` and `cachedTokens` are the positive differences across that run; `totalTokens` is their sum. `inputTokens` excludes cached prompt tokens, matching the account usage ledger (`packages/cloud/src/usage`).
- **Duration** comes from the same `bot_runs` row: `started_at`, `finished_at`, `active_ms` and `clock_started_at`.
- The Bot DO exposes them on `ApiMessage.usage` (`ApiMessageUsage` in `packages/protocol/src/api.ts`) for stored assistant messages and for the live reply in `session.message` / `run.finished`. User messages never carry usage.
- History reads (`getHistory`, `getMessagesPage`) load the finished runs of that chat in one query per read and attach them by `run_id`; there is no per-message lookup. Older Workers that do not send `usage` and older clients that ignore it keep working unchanged.

## One primary time figure: wall clock

A run has two honest measures of time:

- **`durationMs` (wall clock, `finished_at - started_at`)** is the primary figure shown in the collapsed summary and as `Duration:` in the details. It is what the owner waited from the moment the run started to the moment its reply was saved. It includes time paused by the owner, time waiting for an approval, and time waiting on a computer that answered busy. It does not include time a message sat queued before its run started.
- **`activeMs` (active working time)** is wall clock minus those pauses and waits. The clock is banked and stopped while a run is paused or waiting on an approval, a screen lease or a busy computer; it starts again when the run moves. Waiting on an ordinary tool result still counts as active.

The wall clock is primary because the common question is "how long did this reply take?". Active time appears as a secondary `Active time:` row only when it reads differently in the displayed units (for example a run paused overnight, or one that waited on an approval). Seeing `Duration: 12s` next to `Active time: 4s` is more truthful than showing only one and having to guess which it was.

Time is stored in milliseconds and displayed rounded to the nearest second; anything under one second reads `<1s`, never a fake decimal. Minutes and hours read `1m 12s`, `1h 5m`. Old runs without active-time columns simply omit the secondary row.

## Missing and zero figures are omitted

Providers and execution paths do not all report tokens. When a run has no snapshot, or when the reported input, output and cached counts are all zero, the API either omits the token fields or sends zeros; the web never prints `0 tokens` and omits the tokens summary and detail row entirely. The same applies to a missing or non-positive duration. A usage object with neither a positive token total nor a positive duration renders nothing. A duration-only reply shows just its time.

## What tokens do not cover: local agent CLIs

Token counts cover only model calls tinybots itself makes through the model gateway for that run (chat replies, routine turns, and the Worker's own model rounds). Local agent CLIs (`agent_codex`, `agent_claude`, `agent_antigravity`, `agent_opencode`, `agent_pi`, `agent_grok`) run on the paired computer under the owner's own CLI login. The node may parse their output for a single `usedTokens` figure, and that figure is stored per job in `bot_work_jobs.used_tokens` for quota and executor-switch decisions; it is not added to `bot_runs.usage_record_json` or the account `usage_records` ledger. A Work driven mostly by a local agent CLI therefore shows only the supervisor run's own model tokens (often zero or a small orchestration amount), or no token row at all, while its duration is still measured normally. Work results posted back into a chat are inserted without a `run_id` and carry no usage. Changing this metering pipeline is out of scope here; a follow-up could attribute per-job `usedTokens` to the Work run or message, but it would be a single total without the input/output/cached breakdown.

## Limits

- No backfill: runs finished before `usage_record_json` existed show no tokens. Duration still appears when `started_at` and `finished_at` are known.
- Failed or stopped runs have no assistant reply to attach usage to; their owner message only carries the outcome.
- Token figures are provider-reported deltas, not a recount, and the estimate is only as good as what the gateway returned.

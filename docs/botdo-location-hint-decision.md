# Decision: Defer `BotDO` `locationHint: "apac-ne"` Trial (P2-5 Item 4 / F356-1)

- **Status:** Deliberately not implemented (deferred / accepted scope decision)
- **Reference:** Cloudflare optimization consensus P2-5 item 4; post-merge review finding `F356-1`
- **Code impact:** None. No `locationHint` code is added to `packages/cloud` or `packages/protocol`.

## Context

Item 4 of the P2-5 hygiene bundle proposed an optional trial: pass `locationHint: "apac-ne"` only on the first `get()` of newly created `BotDO` objects (never on existing `BotDO` objects or `HubDO`), while measuring production `colo`, RTT, and wall time and reverting if the best-case improvement does not materialize.

PR `#356` completed the Hub alarm rewrite fix, SPA scanner-probe 404 filtering, and upstream `agents` Lifecycle alarm documentation, but did not implement the `locationHint` trial. Finding `F356-1` flagged this as an undocumented acceptance gap.

## Decision

We **explicitly choose NOT to implement** the `BotDO` `locationHint: "apac-ne"` trial in this change. It is recorded as deferred/not-done rather than counted as delivered under P2-5.

## Rationale

1. **Optional P2 item, not a P0/P1 optimization:** The consensus already downgraded `locationHint` to an optional P2 trial because it does not reduce Durable Object request counts or address the primary polling/catch-up cost drivers.
2. **Existing `BotDO` objects are unaffected:** Cloudflare Durable Objects do not migrate existing instances when a `locationHint` is introduced. Any effect would apply exclusively to newly created `BotDO` instances.
3. **No A/B telemetry harness in this repo/PR:** The consensus acceptance rule ("record `colo` / RTT / wall time and revert if best-case gains do not hold") requires production A/B placement instrumentation that does not exist in this repository or PR. Shipping a blind hint without telemetry would violate the consensus guardrail.
4. **Latency regression risk for new bots:** Pinning new `BotDO` creation to `apac-ne` without measured evidence can place newly created objects farther from users or `HubDO`, adding cross-region RTT and wall latency instead of reducing it.

## Follow-Up

This decision can be revisited as a separate, standalone experiment once `colo`/RTT/wall-time measurement is in place to evaluate newly created `BotDO` placement and roll back cleanly if metrics do not improve.

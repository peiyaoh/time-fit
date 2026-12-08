# Architecture Decision Records: `@time-fit/core` v1 contract

Stage B of [`../jitai-library-plan.md`](../jitai-library-plan.md). These records are the
contract that Stage C1 (pure kernel) and C2 (engine) implement. The fixtures in
[`packages/core/__test__/fixtures/`](../../packages/core/__test__/fixtures/) are the executable form of the contract: C1/C2 tests load them,
and an implementation is correct when every fixture passes.

| ADR | Decision |
|---|---|
| [0001](0001-participants-eligibility-availability.md) | Opaque participants; eligibility (no record) vs. availability (recorded) |
| [0002](0002-ports.md) | Ports the engine depends on, their shapes, and failure behavior |
| [0003](0003-plugin-contract.md) | Condition and Action plugin contract |
| [0004](0004-decision-record-identity-delivery.md) | Decision record, `decisionId`, randomization, at-most-once delivery |
| [0005](0005-calendar-and-scheduling.md) | Time zones, checkpoints, DST, enumeration window, catch-up |
| [0006](0006-task-spec.md) | Task spec shape, validation limits, and mapping from the legacy spec |
| [0007](0007-packaging-and-names.md) | Package layout, names, runtime targets |
| [0008](0008-stage-c1-clarifications.md) | Clarifications found while implementing the kernel (ids, extra error codes, instants, paths) |
| [0009](0009-stage-c2-engine-clarifications.md) | Clarifications found while implementing the engine (port payloads, tick semantics, counters, memory/testing APIs) |
| [0010](0010-stage-d-storage-prisma.md) | Legacy boundary and injected Prisma storage adapter |
| [0011](0011-stage-e-integrations.md) | Injected integrations and database-free take-a-break |
| [0012](0012-license-bsd-3-clause.md) | License is BSD 3-Clause (supersedes ADR 0007's MIT item) |
| [0013](0013-pre-release-engine-contract-fixes.md) | Pre-release engine contract fixes (claim token per claim, failure drain, tasks-port window, page progress, JSON payloads, bounded errors; supersedes parts of ADR 0002) |
| [0014](0014-engine-follow-ups.md) | Engine follow-ups (async snapshots, minute timer waits for the clock to reach its boundary, failure reasons in markers and logs; adds to ADR 0005's `start()` timer) |

**All ADRs are Accepted; each ADR's status line gives its date.** To change an accepted
decision, add a new ADR that supersedes it. Do not rewrite an accepted ADR.

Conventions used throughout:
- `Result<T>` = `{ ok: true, value: T } | { ok: false, error: { code: string, message: string, details?: object } }`.
  Error `code`s are stable kebab-case strings and part of the public API.
- All instants are ISO-8601 UTC with milliseconds (`Date.prototype.toISOString()`).
- Every collection the engine accepts or produces has a documented cap.

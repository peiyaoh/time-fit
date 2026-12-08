# ADR 0014: Engine follow-ups

**Status:** Accepted (2026-12-08). **Supersedes:** in ADR 0005 §4, the clause that says
`start()` calls `tick(clock.now())`. The rest of ADR 0005 stands. Extends ADR 0009's
`snapshotFailed` and `unserializable` markers and ADR 0013 §5.

## Context
Follow-ups to PR #30 (issue #31) found an async snapshot stored as `{}`, a timer that could
deliver a minute's reminders a minute late, and two failure paths that dropped their reason.

## Decision

### 1. A snapshot hook must be synchronous
When `snapshot(participant)` returns a promise or any other thenable, the record's snapshot is
`{ snapshotFailed: { code: "snapshot-async", message } }`. The engine does not await it. It calls
the thenable's `then` once, only to attach a handler that ignores a later rejection, so a lazy
thenable such as a query builder still starts its work. The declared return type excludes
thenables, so an `async` snapshot function does not type-check.

*Why:* `JSON.stringify` turns a promise into `{}`, so every record stored an empty snapshot with
no marker and no log.

### 2. `start()` ticks at the minute boundary it scheduled
Each timer remembers the boundary it was set for. When it fires and `clock.now()` is short of
that boundary by at most one second, `tick` runs at the boundary; otherwise it runs at
`clock.now()`. The next timer is set for the minute after that tick time, with its delay measured
from `clock.now()`, so an early firing does not carry over to the next timer. A clock reading that
is not a valid time crashes that one tick (logged as `tick-crashed`), and the timer reads the clock
again a minute later. If the reading at `start()` is invalid, the first tick runs a minute later at
`clock.now()`.

*Why:* Node timers run on a monotonic clock and can fire a millisecond before `clock.now()`
reaches the boundary. The tick then ran at 14:29:59.999, its window ended before the 14:30
occurrence, and the next timer, set 1 ms later, was skipped as in flight. The 14:30 reminder went
out with the 14:31 tick. The one-second bound keeps a clock stepped back (by NTP, or a VM restore)
from being overruled: without it, a clock moved back an hour would send the 09:00 reminder at
08:00.

### 3. Failure markers and logs keep their reason
- An evidence, delivery or snapshot payload that `JSON.stringify` rejects is stored as
  `{ unserializable: true, reason }`. `reason` is the first line of the serializer's message
  (for example `"Converting circular structure to JSON"`), bounded like an error message
  (ADR 0013 §6). Later lines are dropped because they quote the payload's key path.
- A participant that `structuredClone` rejects is still counted as `participantInvalid`. Its
  `participant-invalid` log event now carries `error`, bounded as in ADR 0013 §6, with code
  `participant-uncloneable` when the error has no string code.

*Why:* both paths recorded that something failed but not why, leaving nothing to debug from.

## Consequences
- Records that previously stored `{ unserializable: true }` now also carry `reason`. Readers that
  compare the marker exactly need to check only `unserializable`.
- A TypeScript `snapshot` declared to return `unknown` or a promise no longer type-checks.
- Under `start()`, a record's `evaluatedAt` (and the `latenessMs` computed from it) is the minute
  boundary when the clock was up to one second short of it.

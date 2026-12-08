# ADR 0014: Engine follow-ups

**Status:** Accepted (2026-12-08). **Adds to (does not reverse):** ADR 0005 §4 (`start()`
ticks once `clock.now()` reaches each minute boundary, not when the timer fires), ADR 0009's
`snapshotFailed` and `unserializable` markers and its `tick-crashed` rule (under `start()` it now
also reports a clock that throws or returns an invalid reading), and ADR 0013 §5.

## Context
Follow-ups to PR #30 (issue #31) found an async snapshot stored as `{}`, a timer that could
deliver a minute's reminders a minute late, and two failure paths that dropped their reason.

## Decision

### 1. A snapshot hook must be synchronous
When `snapshot(participant)` returns a promise or any other thenable, the record's snapshot is
`{ snapshotFailed: { code: "snapshot-async", message } }`. The engine does not await it. It calls
the thenable's `then` once, only to attach a handler for a later rejection, which is logged at
debug level as `snapshot-async-rejected` with its bounded error. As a side
effect, a lazy thenable, such as a query builder, starts its work: once per decision, and nothing
waits for it. The declared return type excludes thenables, so an `async` snapshot function does not
type-check.

*Why:* `JSON.stringify` turns a promise into `{}`, so every record stored an empty snapshot with
no marker and no log.

### 2. `start()` ticks once `clock.now()` reaches the minute boundary
Each timer remembers the minute boundary it was set for. When it fires, the engine reads
`clock.now()` and sets the next timer for the first minute boundary after that reading. If the
reading is short of the boundary the firing timer was set for, it does not tick; otherwise it runs
`tick` at that reading. A clock reading that is not a valid time crashes that one tick (logged as
`tick-crashed`), and the timer reads the clock again a minute later. A clock that throws, or returns
something other than a `Date`, is handled the same way. If the reading at `start()` is invalid or
not a `Date`, the first tick runs a minute later; if the clock throws there, `start()` throws to its
caller and the engine stays stopped, so `start()` can be called again.

*Why:* Node timers run on a monotonic clock and can fire before `clock.now()` reaches the boundary:
usually by a millisecond, or by seconds to hours after the wall clock is stepped back (by NTP, or a
VM restore). Ticking at that reading ran the tick at 14:29:59.999; its window ended before the 14:30
occurrence, and the timer set for 14:30 was skipped while that tick was still in flight. The 14:30
reminder went out with the 14:31 tick. The engine waits for the clock rather than ticking at the
boundary (`max(now, boundary)`): after the clock is moved back an hour, that would send the 09:00
reminder while the clock reads 08:00.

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
- Unserializable markers written from now on also carry `reason`; records already stored keep
  `{ unserializable: true }`. Readers that compare the marker exactly need to check only
  `unserializable`.
- A TypeScript `snapshot` whose return type is `unknown` or a promise no longer type-checks.
  Participant fields other than `id` and `timeZone` are typed `unknown`, so a hook that returns one
  directly must wrap it, as in `({ profile: participant.profile })`.

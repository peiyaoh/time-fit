# ADR 0014: Engine follow-ups

**Status:** Accepted (2026-12-08). **Adds to (does not reverse):** ADR 0005 §4 (`start()`
ticks once `clock.now()` reaches each minute boundary, not when the timer fires), ADR 0009's
`snapshotFailed` and `unserializable` markers and its `tick-crashed` rule (under `start()` it now
also reports a clock that throws or returns an invalid reading), ADR 0013 §5, and the
malformed-result rules of ADRs 0008 and 0009 (a result whose `ok`, `met`, `value` or `error` cannot
be read is malformed).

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

### 4. Data that throws when read fails only its own decision
- A participant row is copied with `structuredClone` before its `id` and `timeZone` are checked,
  and the checks read the copy, so each getter runs once. A row that cannot be copied (a getter
  throws, a field is a function, the row is a Proxy) is counted as `participantInvalid` before its
  id or time zone is checked; its `participant-invalid` event carries the copy error and, when the
  id cannot be read, `participantIdType: "unreadable"`. The copy keeps own enumerable properties
  (an own getter runs once and its value is copied). A getter on the prototype, as on a class
  instance, is not copied, so such a row has no `id` and is rejected.
- The engine reads each field of an action, condition or preference result once, inside a
  `try`. If `ok`, `met`, `value` or `error` cannot be read, the result is malformed: the decision
  fails with `invalid-action-result`, the condition is recorded as `invalid-condition-result`, or
  the preference is unresolved (`invalid-preference-result`), as ADRs 0008 and 0009 already do for
  results of the wrong shape. A `delivery` or `evidence` getter that throws on a successful result
  is stored as `{ unserializable: true, reason }`, like a nested getter that throws (§3), and the
  result keeps its success: the action may already have reached the participant.
- A plugin's `validate()` that throws a value with no string form, or returns an error whose
  `message` is not a string or cannot be read, rejects its task (`plugin-params-invalid`) as
  before, and the tick goes on; before, logging that rejection could reject the tick.
- A task spec is copied as JSON data before it is checked, and the checks read the copy, so
  each field, nested ones included, is read once. Only the id of a spec that cannot be copied is
  read again, to report it. A spec whose getter throws is rejected on its own
  as `invalid-spec` ("task spec could not be read: …"); its id is reported when it can be read.
  The copy is frozen before plugins validate their params, so a `validate()` that writes to its
  nested params throws, and the task is rejected as `plugin-params-invalid`; in non-strict code a
  plain assignment is ignored instead. A write to top-level
  params changes only the plugin's own shallow copy. Either way, plugin code cannot change a
  spec's `taskVersion`.
  The task list and each participants page are read once, inside the port's `try`: a list
  element, `items` or `nextCursor` getter that throws aborts the tick at that port's stage
  (`failedStage: "tasks"` or `"participants"`), keeping the outcomes of earlier pages.
- `task-invalid` logs a rejected task's id like `participant-invalid` logs a participant's
  (a string cut to 128 characters, else `null` with `taskIdType`), its error's code and message
  bounded as in ADR 0013 §6, and only the string, number and boolean `details`, strings bounded
  like a message.

*Why:* getters run code when read. One that threw rejected the whole tick, so every later
participant was skipped, and an action's decision stayed `claimed`.

## Consequences
- A plugin `validate()` that filled in defaults by writing to nested params no longer works: its
  task is rejected or, in non-strict code, the write is ignored. Before, the write was kept, and
  the task's `taskVersion` depended on the plugin's code.
- A spec holding a value that is not JSON data (a Date, NaN, a BigInt, a function, a circular
  reference) is now rejected as `invalid-spec`, naming the value's path, before any other check.
  Before, the field's own check usually caught it first, with a field-specific code: an ORM that
  returns `activeFrom` as a `Date` got `invalid-active-range`; `priority: NaN` got `invalid-field`;
  an unknown field holding a Date got `unknown-field`.
- `validateTaskSet` and `validatePluginParams` now give the message `"params rejected"` when a
  plugin's `validate()` error has a non-string `message` (before, the raw value), and
  `"validate() threw: [unprintable <type>]"` for a thrown value with no string form. The plugin's
  error is still returned, unvalidated, as `details.pluginError`.
- Unserializable markers written from now on also carry `reason`; records already stored keep
  `{ unserializable: true }`. Readers that compare the marker exactly need to check only
  `unserializable`.
- A TypeScript `snapshot` whose return type is `unknown` or a promise no longer type-checks.
  Participant fields other than `id` and `timeZone` are typed `unknown`, so a hook that returns one
  directly must wrap it, as in `({ profile: participant.profile })`.

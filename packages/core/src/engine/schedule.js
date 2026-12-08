import { LOCAL_TIME_PATTERN, checkpointKind, localDatesForWindow, occurrences } from "../checkpoint.js";
import { boundError } from "../boundedError.js";
import { invokeIsolated } from "./plugins.js";

/**
 * @typedef {{ checkpointId: string, scheduledAt: Date }} DueOccurrence
 */

/**
 * All checkpoint occurrences of one task, for one participant (or the system scope), in the
 * tick window. Preference checkpoints ask the resolver once per candidate local date.
 * @param {{ task: { spec: import("../taskSpec.js").TaskSpec }, participant: object | null,
 *           timeZone: string, window: { from: Date, to: Date },
 *           occurrenceMemo: Map<string, ReadonlyArray<number>>,
 *           preferenceResolver: Function | null, pluginTimeoutMs: number,
 *           logger: import("./logging.js").Logger }} input
 * @returns {Promise<{ due: DueOccurrence[], outcomes: import("./summary.js").TickOutcome[] }>}
 */
export async function findDueOccurrences(input) {
  const perCheckpoint = [];
  for (const checkpoint of input.task.spec.checkpoints) {
    perCheckpoint.push(await occurrencesForCheckpoint(checkpoint, input));
  }
  return {
    due: perCheckpoint.flatMap((result) => result.due),
    outcomes: perCheckpoint.flatMap((result) => result.outcomes),
  };
}

async function occurrencesForCheckpoint(checkpoint, input) {
  const { timeZone, window } = input;
  const base = { checkpoint, timeZone, from: window.from, to: window.to };
  const kind = checkpointKind(checkpoint);
  const resolution = kind === "preference" ? await resolvePreferenceTimes(checkpoint, input) : { resolvedTimes: {}, outcomes: [] };
  const scheduledAt = kind === "preference"
    ? occurrences({ ...base, resolvedTimes: resolution.resolvedTimes })
    : memoizedOccurrences(input.task.taskVersion, checkpoint, base, input.occurrenceMemo);
  const due = scheduledAt.map((instant) => ({
    checkpointId: checkpoint.id,
    scheduledAt: instant,
  }));
  return { due, outcomes: resolution.outcomes };
}

function memoizedOccurrences(taskVersion, checkpoint, { timeZone, from, to }, occurrenceMemo) {
  const key = JSON.stringify([taskVersion, checkpoint.id, timeZone, from.toISOString(), to.toISOString()]);
  const milliseconds = occurrenceMemo.get(key) ?? cacheOccurrences(key, checkpoint, timeZone, from, to, occurrenceMemo);
  return milliseconds.map((instant) => new Date(instant));
}

function cacheOccurrences(key, checkpoint, timeZone, from, to, occurrenceMemo) {
  const milliseconds = Object.freeze(occurrences({ checkpoint, timeZone, from, to }).map((instant) => instant.getTime()));
  occurrenceMemo.set(key, milliseconds);
  return milliseconds;
}

async function resolvePreferenceTimes(checkpoint, input) {
  const { task, participant, timeZone, window, preferenceResolver, pluginTimeoutMs, logger } = input;
  const dates = localDatesForWindow({ checkpoint, timeZone, from: window.from, to: window.to });
  const request = Object.freeze({ taskId: task.spec.id, checkpointId: checkpoint.id, preference: checkpoint.preference });
  const entries = [];
  const outcomes = [];
  for (const localDate of dates) {
    const result = await invokeIsolated(() => preferenceResolver(participant, request, localDate), pluginTimeoutMs);
    const time = resolvedTime(result);
    if (time !== undefined) {
      entries.push([localDate, time]);
    } else {
      outcomes.push("preferenceUnresolved");
      logger.debug("preference-unresolved", { ...request, localDate, error: unresolvedPreferenceError(result) });
    }
  }
  return { resolvedTimes: Object.fromEntries(entries), outcomes };
}

// A resolver's returned error keeps only its declared, bounded code and message (ADR 0013 §6). It is
// plugin data, so a getter or toString that throws must not crash the tick (ADR 0003).
function unresolvedPreferenceError(result) {
  try {
    const error = result?.error;
    const code = error?.code;
    if (typeof code === "string") return boundError({ code, message: error.message });
  } catch {
    // Unreadable: reported like any other malformed result.
  }
  return { code: "invalid-preference-result" };
}

// Reads the value once, so a getter cannot pass the check and then return something else.
function resolvedTime(result) {
  try {
    if (result?.ok !== true) return undefined;
    const value = result.value;
    return typeof value === "string" && LOCAL_TIME_PATTERN.test(value) ? value : undefined;
  } catch {
    // Unreadable: unresolved, like any other malformed result.
    return undefined;
  }
}

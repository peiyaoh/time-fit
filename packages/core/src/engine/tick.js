import { randomUUID } from "node:crypto";
import { MAX_ERROR_MESSAGE_LENGTH, boundError, truncateText } from "../boundedError.js";
import { isValidTimeZone } from "../timeZone.js";
import { MAX_TASK_ID_LENGTH, validateTaskSet } from "../taskSpec.js";
import { processDecision } from "./decision.js";
import { bindLogger, describeError } from "./logging.js";
import { mapWithConcurrency } from "./pool.js";
import { findDueOccurrences } from "./schedule.js";
import { tallyOutcomes } from "./summary.js";

const MILLISECONDS_PER_MINUTE = 60_000;
const MAX_PARTICIPANT_ID_LENGTH = 256;

/** Raised inside a tick when a port failure means the tick cannot be trusted to be complete. */
class TickAbort extends Error {
  /**
   * @param {string} stage
   * @param {unknown} cause
   * @param {ReadonlyArray<string>} [completedOutcomes]  outcomes of work finished before the abort
   */
  constructor(stage, cause, completedOutcomes = []) {
    super(`tick aborted at ${stage}`);
    this.stage = stage;
    this.cause = cause;
    this.completedOutcomes = Object.freeze([...completedOutcomes]);
  }

  withEarlierOutcomes(earlierOutcomes) {
    return new TickAbort(this.stage, this.cause, [...earlierOutcomes, ...this.completedOutcomes]);
  }
}

/**
 * One scheduling pass (ADR 0005 §3-4). Never throws for port or plugin failures; those are
 * logged and reflected in the summary.
 * @param {object} engine          resolved engine config
 * @param {Date | null} lastTick   end of the previous successful window, in memory only
 * @param {Date} now
 * @param {Date | null} gapReportedUntil  end of the missed time already reported by an earlier
 *   failed tick, in memory only
 * @returns {Promise<{ summary: Readonly<object>, advanceLastTick: boolean, gapReportedUntil: Date | null }>}
 */
export async function runTick(engine, lastTick, now, gapReportedUntil) {
  const startedAt = performance.now();
  const tick = Object.freeze({ tickId: randomUUID(), now });
  const logger = bindLogger(engine.logger, { tickId: tick.tickId });
  if (lastTick !== null && now.getTime() <= lastTick.getTime()) {
    logger.warn("tick-clock-not-advanced", { now: now.toISOString(), lastTick: lastTick.toISOString() });
    return { summary: summarize(tick, null, [], { completed: false, startedAt }), advanceLastTick: false, gapReportedUntil };
  }
  const window = tickWindow(engine, lastTick, now);
  const reportedUntil = await reportMissedWindow(engine, logger, missedWindowStart(lastTick, gapReportedUntil), window, tick);
  try {
    const outcomes = await evaluateWindow(engine, tick, window, logger);
    const summary = summarize(tick, window, outcomes, { completed: true, startedAt });
    logger.info("tick-completed", summary);
    return { summary, advanceLastTick: true, gapReportedUntil: reportedUntil };
  } catch (error) {
    if (!(error instanceof TickAbort)) throw error;
    logger.error("tick-failed", { stage: error.stage, error: describeError(error.cause) });
    const summary = summarize(tick, window, error.completedOutcomes, { completed: false, startedAt, failedStage: error.stage });
    return { summary, advanceLastTick: false, gapReportedUntil: reportedUntil };
  }
}

function tickWindow(engine, lastTick, now) {
  const catchUpStart = now.getTime() - engine.options.catchUpWindowMinutes * MILLISECONDS_PER_MINUTE;
  const from = lastTick === null ? catchUpStart : Math.max(lastTick.getTime(), catchUpStart);
  return Object.freeze({ from: new Date(from), to: new Date(now) });
}

// While ticks keep failing, lastTick stays put and each tick's window starts later, so the
// missed time grows. Starting after the part already reported records each stretch once.
function missedWindowStart(lastTick, gapReportedUntil) {
  if (lastTick === null) return null;
  return gapReportedUntil !== null && gapReportedUntil.getTime() > lastTick.getTime() ? gapReportedUntil : lastTick;
}

/** @returns {Promise<Date | null>} the end of the missed time reported so far */
async function reportMissedWindow(engine, logger, missedFrom, window, tick) {
  if (missedFrom === null || missedFrom.getTime() >= window.from.getTime()) return missedFrom;
  const gap = Object.freeze({ from: new Date(missedFrom), to: new Date(window.from), tickId: tick.tickId });
  logger.warn("scheduler-missed-window", { from: gap.from.toISOString(), to: gap.to.toISOString() });
  if (typeof engine.decisionLog.recordGap !== "function") return gap.to;
  try {
    await engine.decisionLog.recordGap(gap);
    return gap.to;
  } catch (error) {
    // Not marked as reported, so the next tick records this stretch again.
    logger.error("decision-log-record-gap-failed", { error: describeError(error) });
    return missedFrom;
  }
}

async function evaluateWindow(engine, tick, window, logger) {
  const { tasks, outcomes: taskOutcomes } = await loadTasks(engine, tick, window, logger);
  const tickContext = createTickContext(engine, tick, window, logger);
  const systemTasks = tasks.filter(({ spec }) => spec.scope === "system");
  const participantTasks = tasks.filter(({ spec }) => spec.scope === "participant");
  const systemOutcomes = [];
  for (const task of systemTasks) {
    systemOutcomes.push(...(await evaluateSubject(tickContext, task, null, task.spec.timeZone)));
  }
  const earlierOutcomes = [...taskOutcomes, ...systemOutcomes];
  try {
    const participantOutcomes = participantTasks.length === 0 ? [] : await evaluateParticipants(tickContext, participantTasks);
    return [...earlierOutcomes, ...participantOutcomes];
  } catch (error) {
    throw error instanceof TickAbort ? error.withEarlierOutcomes(earlierOutcomes) : error;
  }
}

function createTickContext(engine, tick, window, logger) {
  return Object.freeze({ engine, tick, window, logger, occurrenceMemo: new Map() });
}

async function loadTasks(engine, tick, window, logger) {
  if (engine.staticTasks !== null) return { tasks: sortByPriority(engine.staticTasks), outcomes: [] };
  const specs = await listActiveTasks(engine, tick, window);
  const bounded = capTaskList(specs, engine.options.maxTasks, logger);
  const context = { conditionTypes: engine.conditionTypes, actionTypes: engine.actionTypes, hasPreferenceResolver: engine.preferenceResolver !== null };
  const { tasks, rejected } = validateTaskSet(bounded, context, { maxTasks: engine.options.maxTasks });
  rejected.forEach(({ taskId, error }) => logger.warn("task-invalid", { ...idLogFields("taskId", taskId, MAX_TASK_ID_LENGTH), error: taskErrorLogFields(error) }));
  const runnable = tasks.filter(({ spec }) => spec.scope === "system" || engine.participantsPort !== null);
  tasks
    .filter((task) => !runnable.includes(task))
    .forEach(({ spec }) => logger.warn("task-invalid", { taskId: spec.id, error: { code: "missing-participants-port" } }));
  const rejectedCount = rejected.length + (tasks.length - runnable.length);
  return { tasks: sortByPriority(runnable), outcomes: Array(rejectedCount).fill("taskRejected") };
}

// A rejected spec's error can quote its raw data: the message and string details are bounded,
// objects such as a plugin's own error and the raw details.taskId (logged as taskId) are dropped.
function taskErrorLogFields({ code, message, details }) {
  const scalarDetails = Object.entries(details ?? {})
    .filter(([key, value]) => key !== "taskId" && isLoggableScalar(value))
    .map(([key, value]) => [key, typeof value === "string" ? truncateText(value, MAX_ERROR_MESSAGE_LENGTH) : value]);
  return { ...boundError({ code, message }), ...(scalarDetails.length === 0 ? {} : { details: Object.fromEntries(scalarDetails) }) };
}

function isLoggableScalar(value) {
  return typeof value === "string" || typeof value === "boolean" || Number.isFinite(value);
}

// windowFrom lets an adapter keep tasks that expired inside this window, whose earlier
// occurrences are still due (ADR 0013).
// The list is copied inside the try, so an element getter that throws aborts at the tasks stage.
async function listActiveTasks(engine, tick, window) {
  let specs;
  try {
    specs = await engine.tasksPort.listActive(new Date(tick.now), { windowFrom: new Date(window.from) });
    specs = Array.isArray(specs) ? Array.from(specs) : specs;
  } catch (error) {
    throw new TickAbort("tasks", error);
  }
  if (!Array.isArray(specs)) throw new TickAbort("tasks", new TypeError("tasks.listActive must resolve to an array"));
  return specs;
}

function capTaskList(specs, maxTasks, logger) {
  if (specs.length <= maxTasks) return specs;
  logger.warn("tasks-cap-reached", { received: specs.length, maxTasks });
  return specs.slice(0, maxTasks);
}

function sortByPriority(tasks) {
  return [...tasks].sort((a, b) => a.spec.priority - b.spec.priority || (a.spec.id < b.spec.id ? -1 : 1));
}

async function evaluateParticipants(tickContext, tasks) {
  const { engine, logger } = tickContext;
  const outcomes = [];
  const evaluateOne = (raw) => evaluateParticipant(tickContext, tasks, raw);
  try {
    for await (const page of participantPages(engine, logger)) {
      (await mapWithConcurrency(page, engine.options.concurrency, evaluateOne)).forEach((list) => outcomes.push(...list));
    }
  } catch (error) {
    throw error instanceof TickAbort ? error.withEarlierOutcomes(outcomes) : error;
  }
  return outcomes;
}

async function* participantPages(engine, logger) {
  const { pageSize, maxParticipants } = engine.options;
  let cursor = null;
  let seen = 0;
  do {
    const page = await fetchParticipantPage(engine, cursor, Math.min(pageSize, maxParticipants - seen));
    seen += page.items.length;
    yield page.items;
    cursor = page.nextCursor;
  } while (cursor !== null && seen < maxParticipants);
  if (cursor !== null) logger.warn("participants-cap-reached", { maxParticipants });
}

async function fetchParticipantPage(engine, cursor, limit) {
  let page;
  try {
    page = readParticipantPage(await engine.participantsPort.iterate({ cursor, limit }));
  } catch (error) {
    throw new TickAbort("participants", error);
  }
  const { items, nextCursor } = page;
  const validCursor = nextCursor === null || typeof nextCursor === "string";
  if (!Array.isArray(items) || !validCursor || items.length > limit) {
    throw new TickAbort("participants", new TypeError("participants.iterate must resolve to { items (<= limit), nextCursor }"));
  }
  // A non-terminal page must make progress, or paging would never reach maxParticipants (ADR 0013).
  if (items.length === 0 && nextCursor !== null) {
    throw new TickAbort("participants", new TypeError("participants.iterate returned an empty page with a non-null nextCursor"));
  }
  return page;
}

// Reads the port's page once, copying its items, so a getter cannot pass the checks and then change.
function readParticipantPage(page) {
  const items = page?.items;
  return { items: Array.isArray(items) ? Array.from(items) : items, nextCursor: page?.nextCursor };
}

async function evaluateParticipant(tickContext, tasks, raw) {
  const { logger } = tickContext;
  const intake = intakeParticipant(raw);
  if (!intake.ok) {
    const event = intake.reason === "participantInvalidTimezone" ? "participant-invalid-timezone" : "participant-invalid";
    logger.debug(event, { ...intake.logFields, ...(intake.error === undefined ? {} : { error: intake.error }) });
    return [intake.reason];
  }
  const outcomes = [];
  for (const task of tasks) {
    outcomes.push(...(await evaluateSubject(tickContext, task, intake.participant, intake.participant.timeZone)));
  }
  return outcomes;
}

// A rejected id is whatever the port returned: possibly a whole object or a huge string.
function idLogFields(name, id, maxLength) {
  if (typeof id === "string") return { [name]: truncateText(id, maxLength) };
  return { [name]: null, [`${name}Type`]: id === null ? "null" : typeof id };
}

// Copies at intake so plugins and records never hold references the app still mutates. The copy is
// made first and validated, so the port's getters run once, inside the try, and cannot change later.
function intakeParticipant(raw) {
  let participant;
  try {
    participant = structuredClone(raw);
  } catch (error) {
    // structuredClone rejects functions and other non-data values, and rethrows what a getter throws.
    const logFields = participantIdLogFieldsOfUncloneable(raw);
    return { ok: false, reason: "participantInvalid", logFields, error: describeError(error, "participant-uncloneable") };
  }
  const id = participant?.id;
  const logFields = idLogFields("participantId", id, MAX_PARTICIPANT_ID_LENGTH);
  const hasValidId = typeof id === "string" && id !== "" && id.length <= MAX_PARTICIPANT_ID_LENGTH;
  if (!hasValidId) return { ok: false, reason: "participantInvalid", logFields };
  if (!isValidTimeZone(participant.timeZone)) return { ok: false, reason: "participantInvalidTimezone", logFields };
  return { ok: true, participant: deepFreeze(participant) };
}

// The row could not be copied, possibly because its id getter throws, so the id is read once more,
// guarded.
function participantIdLogFieldsOfUncloneable(raw) {
  try {
    return idLogFields("participantId", raw?.id, MAX_PARTICIPANT_ID_LENGTH);
  } catch {
    return { participantId: null, participantIdType: "unreadable" };
  }
}

async function evaluateSubject(tickContext, task, participant, timeZone) {
  const { engine, tick, window, logger, occurrenceMemo } = tickContext;
  const scheduleInput = { task, participant, timeZone, window, occurrenceMemo, preferenceResolver: engine.preferenceResolver, pluginTimeoutMs: engine.options.pluginTimeoutMs, logger };
  const { due, outcomes } = await findDueOccurrences(scheduleInput);
  const decisionOutcomes = [];
  for (const occurrence of due) {
    const point = { task, participant, timeZone, ...occurrence };
    decisionOutcomes.push("occurrence", ...(await processDecision(engine, tick, point)));
  }
  return [...outcomes, ...decisionOutcomes];
}

function summarize(tick, window, outcomes, { completed, startedAt, failedStage }) {
  return Object.freeze({
    tickId: tick.tickId,
    now: tick.now.toISOString(),
    window: window === null ? null : { from: window.from.toISOString(), to: window.to.toISOString() },
    completed,
    ...(failedStage === undefined ? {} : { failedStage }),
    counts: tallyOutcomes(outcomes),
    durationMs: Math.round(performance.now() - startedAt),
  });
}

function deepFreeze(value) {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

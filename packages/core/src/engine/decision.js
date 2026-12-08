import { randomUUID } from "node:crypto";
import { boundError } from "../boundedError.js";
import { evaluateEligibility } from "../eligibility.js";
import { computeDecisionId, decisionSubject } from "../identity.js";
import { evaluatePrecondition } from "../precondition.js";
import { randomize } from "../randomization.js";
import { bindLogger, describeError } from "./logging.js";
import { MAX_PAYLOAD_BYTES, capPayload, invokeIsolated, normalizeActionResult } from "./plugins.js";

export const DECISION_RECORD_SCHEMA = "time-fit.decision/v1";

/**
 * Runs one (task, participant, occurrence) through the ADR 0004 §5 pipeline:
 * eligibility → availability → claim → execute → complete/fail.
 * @param {object} engine    resolved engine config (ports, registries, services, options)
 * @param {{ tickId: string, now: Date }} tick
 * @param {{ task: { spec: object, taskVersion: string }, participant: object | null,
 *           timeZone: string, checkpointId: string, scheduledAt: Date }} point
 * @returns {Promise<import("./summary.js").TickOutcome[]>}
 */
export async function processDecision(engine, tick, point) {
  const { task, participant, scheduledAt } = point;
  const eligibility = evaluateEligibility({ task: task.spec, participant, scheduledAt });
  if (!eligibility.eligible) return ["ineligible"];

  const identity = decisionIdentity(point);
  const logger = bindLogger(engine.logger, {
    tickId: tick.tickId,
    decisionId: identity.decisionId,
    taskId: task.spec.id,
    participantId: identity.participantId,
  });
  const context = { engine, tick, point, identity, logger };
  const availability = await evaluateAvailability(context);
  const record = baseRecord(context, availability);
  if (!availability.available) return recordUnavailable(context, record);
  return claimAndExecute(context, record);
}

function decisionIdentity({ task, participant, checkpointId, scheduledAt }) {
  const participantId = task.spec.scope === "system" ? null : participant.id;
  const subject = decisionSubject({ scope: task.spec.scope, participantId });
  const decisionId = computeDecisionId({ subject, taskId: task.spec.id, checkpointId, scheduledAt });
  return { decisionId, participantId };
}

async function evaluateAvailability(context) {
  const { engine, point, identity, logger } = context;
  const evaluateCondition = (condition, path) => {
    const { type, ...params } = condition;
    const plugin = engine.conditionTypes.get(type);
    const pluginContext = pluginContextFor(context, `condition:${path}`);
    return invokeIsolated((signal) => plugin.evaluate(params, { ...pluginContext, signal }), engine.options.pluginTimeoutMs).then(
      capConditionEvidence,
    );
  };
  const evaluation = await evaluatePrecondition(point.task.spec.precondition, evaluateCondition);
  if (evaluation.state === "error") {
    logger.warn("decision-condition-error", { decisionId: identity.decisionId, conditions: evaluation.conditions });
  }
  const reasons = { met: [], "not-met": ["precondition-not-met"], error: ["condition-error"] }[evaluation.state];
  return Object.freeze({ available: evaluation.state === "met", reasons, conditions: evaluation.conditions });
}

function pluginContextFor(context, purpose) {
  const { point, identity, logger } = context;
  return {
    decisionId: identity.decisionId,
    taskId: point.task.spec.id,
    checkpointId: point.checkpointId,
    scheduledAt: new Date(point.scheduledAt),
    timeZone: point.timeZone,
    participant: point.participant,
    logger: bindLogger(logger, { purpose }),
  };
}

function capConditionEvidence(result) {
  return result?.ok === true && result.evidence !== undefined ? { ...result, evidence: capPayload(result.evidence) } : result;
}

function baseRecord({ engine, tick, point, identity, logger }, availability) {
  const snapshot = takeSnapshot(engine, point.participant, logger);
  return {
    schema: DECISION_RECORD_SCHEMA,
    decisionId: identity.decisionId,
    tickId: tick.tickId,
    scope: point.task.spec.scope,
    participantId: identity.participantId,
    taskId: point.task.spec.id,
    taskVersion: point.task.taskVersion,
    checkpointId: point.checkpointId,
    scheduledAt: point.scheduledAt.toISOString(),
    timeZone: point.timeZone,
    evaluatedAt: tick.now.toISOString(),
    latenessMs: tick.now.getTime() - point.scheduledAt.getTime(),
    availability,
    ...(snapshot === undefined ? {} : { snapshot }),
  };
}

function takeSnapshot(engine, participant, logger) {
  if (engine.snapshot === null || participant === null) return undefined;
  try {
    const snapshot = engine.snapshot(participant);
    if (!isThenable(snapshot)) return capPayload(snapshot);
    logLateRejection(snapshot, logger);
    return snapshotFailure({ code: "snapshot-async", message: "snapshot returned a promise or other thenable; it must return its value synchronously" });
  } catch (error) {
    return snapshotFailure(boundError(describeError(error, "snapshot-threw")));
  }
}

// JSON.stringify turns a promise into {}, so an async snapshot would silently store an empty one.
function isThenable(value) {
  return typeof value?.then === "function";
}

// The record does not wait for the promise. A rejection nobody handles would crash the process,
// so it is handled here and logged, keeping its cause.
function logLateRejection(thenable, logger) {
  Promise.resolve(thenable).catch((error) => logger.debug("snapshot-async-rejected", { error: boundError(describeError(error)) }));
}

// The failure marker obeys the same serialized-size cap as a snapshot (ADR 0003). Without its
// stack, a bounded error always fits, so the stack is the part given up when needed.
function snapshotFailure({ stack, ...withoutStack }) {
  const withStack = { snapshotFailed: stack === undefined ? withoutStack : { ...withoutStack, stack } };
  return serializedBytes(withStack) <= MAX_PAYLOAD_BYTES ? withStack : { snapshotFailed: withoutStack };
}

function serializedBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

async function recordUnavailable(context, record) {
  if (!context.point.task.spec.logUnavailable) return ["unavailable"];
  const unavailableRecord = { ...record, randomization: null, action: null, state: "unavailable", claimedAt: context.tick.now.toISOString() };
  const claim = await tryClaim(context, unavailableRecord);
  if (claim === "failed") return ["unavailable", "claimFailed"];
  return claim === "claimed" ? ["unavailable", "unavailableRecorded"] : ["unavailable", "skippedClaimed"];
}

async function claimAndExecute(context, record) {
  const { engine, point, identity } = context;
  const randomization = randomize({
    outcomes: point.task.spec.outcomes,
    decisionId: identity.decisionId,
    studySalt: engine.studySalt,
    random: engine.random,
  });
  const action = point.task.spec.outcomes.find((outcome) => outcome.id === randomization.armId).action;
  const claimedRecord = { ...record, randomization, action, state: "claimed", claimedAt: context.tick.now.toISOString() };
  const claim = await tryClaim(context, claimedRecord);
  if (claim === "failed") return ["claimFailed"];
  if (claim === "skipped") return ["skippedClaimed"];
  const result = action === null ? { ok: true, delivery: null } : await executeAction(context, action);
  return ["claimed", ...(await finalize(context, result))];
}

// One token per logical claim (ADR 0013): an adapter's internal retry of this call reuses it,
// while a second evaluation of the same decision in the same tick gets a different one.
async function tryClaim({ engine, identity, logger }, record) {
  try {
    const { claimed } = await engine.decisionLog.claim(Object.freeze(record), { token: randomUUID() });
    if (!claimed) logger.debug("decision-already-claimed", {});
    return claimed === true ? "claimed" : "skipped";
  } catch (error) {
    logger.error("decision-claim-failed", { decisionId: identity.decisionId, error: describeError(error) });
    return "failed";
  }
}

async function executeAction(context, action) {
  const { engine } = context;
  const { type, ...params } = action;
  const plugin = engine.actionTypes.get(type);
  const pluginContext = pluginContextFor(context, `action:${type}`);
  const raw = await invokeIsolated((signal) => plugin.execute(params, { ...pluginContext, signal }), engine.options.pluginTimeoutMs);
  return normalizeActionResult(raw);
}

async function finalize({ engine, tick, identity, logger }, result) {
  const finishedAt = tick.now.toISOString();
  try {
    if (result.ok) {
      await engine.decisionLog.complete(identity.decisionId, { finishedAt, delivery: result.delivery ?? null });
      return ["completed"];
    }
    logger.warn("decision-action-failed", { error: result.error });
    await engine.decisionLog.fail(identity.decisionId, { finishedAt, error: result.error });
    return ["failed"];
  } catch (error) {
    // The record stays "claimed": visible and never re-sent (ADR 0004 §6).
    logger.error("decision-finalize-failed", { error: describeError(error) });
    return [result.ok ? "completed" : "failed", "finalizeFailed"];
  }
}

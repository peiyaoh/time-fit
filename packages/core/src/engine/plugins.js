import { boundError } from "../boundedError.js";
import { describeError } from "./logging.js";

/**
 * @typedef {import("../contracts.js").ConditionPlugin} ConditionPlugin
 * @typedef {import("../contracts.js").ActionPlugin} ActionPlugin
 * @typedef {import("../contracts.js").ActionResult} ActionResult
 * @typedef {import("../contracts.js").PluginContext} PluginContext
 */

export const PLUGIN_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const MAX_PAYLOAD_BYTES = 8 * 1024;
const TIMED_OUT = Symbol("timed-out");
const UNREADABLE_CONDITION_RESULT = Object.freeze({
  ok: false,
  error: Object.freeze({ code: "invalid-condition-result", message: "condition returned a ConditionResult that could not be read" }),
});

/**
 * Runs one plugin call with a timeout and converts throws/timeouts into error results, so
 * a faulty plugin can never break the tick (ADR 0003 "Isolation").
 * @param {(signal: AbortSignal) => Promise<unknown>} invoke
 * @param {number} timeoutMs
 * @returns {Promise<unknown | { ok: false, error: object }>}
 */
export async function invokeIsolated(invoke, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    timer.unref(); // never keep the process alive just for a plugin timeout
  });
  const race = Promise.race([Promise.resolve().then(() => invoke(controller.signal)), timeout]).finally(() => clearTimeout(timer));
  try {
    const outcome = await race;
    if (outcome !== TIMED_OUT) return outcome;
    controller.abort();
    return { ok: false, error: { code: "plugin-timeout", message: `plugin exceeded ${timeoutMs} ms` } };
  } catch (error) {
    return { ok: false, error: describeError(error, "plugin-threw") };
  }
}

/**
 * Validates an action's return value against ActionResult and caps payload size.
 * @param {unknown} result
 * @returns {ActionResult}
 */
export function normalizeActionResult(result) {
  try {
    return normalizeReadableActionResult(result);
  } catch {
    // A getter or toString in the plugin's result threw: the result is malformed, and the tick
    // goes on (ADR 0003 "Isolation").
    return { ok: false, error: { code: "invalid-action-result", message: "action returned an ActionResult that could not be read" } };
  }
}

// Reads each field once, so a getter cannot pass a check and then return something else.
function normalizeReadableActionResult(result) {
  const resultOk = result?.ok;
  if (resultOk === true) {
    const delivery = capReadPayload(() => result.delivery);
    return delivery === undefined ? { ok: true } : { ok: true, delivery };
  }
  const error = resultOk === false ? result.error : undefined;
  const code = error?.code;
  if (typeof code === "string") return { ok: false, error: boundError({ code, message: error.message }) };
  return { ok: false, error: { code: "invalid-action-result", message: "action returned a malformed ActionResult" } };
}

/**
 * Copies a condition plugin's result into plain data, reading each field once, with its evidence
 * capped. The precondition bounds the error and records any other shape as malformed.
 * @param {unknown} result
 * @returns {unknown}
 */
export function normalizeConditionResult(result) {
  try {
    const resultOk = result?.ok;
    if (resultOk === true) return { ok: true, met: result.met, evidence: capReadPayload(() => result.evidence) };
    if (resultOk !== false) return undefined;
    const error = result.error;
    return { ok: false, error: { code: error?.code, message: error?.message } };
  } catch {
    return UNREADABLE_CONDITION_RESULT;
  }
}

// Like capPayload, for a payload read from a plugin's result: a getter that throws while the
// payload is read is stored as unserializable, as a nested getter that throws already is.
function capReadPayload(readPayload) {
  let payload;
  try {
    payload = readPayload();
  } catch (error) {
    return { unserializable: true, reason: serializationFailureReason(error) };
  }
  return capPayload(payload);
}

/**
 * Keeps plugin-supplied evidence/delivery bounded in decision records (ADR 0003).
 * @param {unknown} payload
 * @returns {unknown} a detached JSON copy of the payload (exactly what was size-checked), or a
 *   marker when it is too large or not serializable
 */
export function capPayload(payload) {
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch (error) {
    // Circular or BigInt payloads cannot be stored; record that fact and why instead of the value.
    return { unserializable: true, reason: serializationFailureReason(error) };
  }
  // undefined, functions, symbols, and toJSON() returning undefined have no JSON form.
  if (serialized === undefined) return undefined;
  const sizeBytes = Buffer.byteLength(serialized, "utf8");
  return sizeBytes > MAX_PAYLOAD_BYTES ? { truncated: true, sizeBytes } : JSON.parse(serialized);
}

// The first line of the error's message: JSON.stringify's names the problem ("Converting circular
// structure to JSON", "Do not know how to serialize a BigInt") and later lines quote the payload's
// key path; a getter's is the plugin's own text. describeError has already bounded the message.
function serializationFailureReason(error) {
  return describeError(error).message.split("\n", 1)[0];
}

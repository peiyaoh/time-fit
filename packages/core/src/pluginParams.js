import { err, ok } from "./result.js";

/**
 * @typedef {object} PluginValidator
 * @property {string} type
 * @property {(params: object) => import("./result.js").Result<void>} [validate]
 */

/**
 * @typedef {object} ValidationContext
 * @property {ReadonlyMap<string, PluginValidator>} conditionTypes
 * @property {ReadonlyMap<string, PluginValidator>} actionTypes
 * @property {boolean} hasPreferenceResolver
 */

/**
 * Splits `{ type, ...params }` and runs the registered plugin's `validate(params)`.
 * @param {ReadonlyMap<string, PluginValidator>} registry
 * @param {{ type: unknown }} typedSpec
 * @param {string} location  human-readable position for error details (e.g. "outcomes[1].action")
 * @returns {import("./result.js").Result<void>}
 */
export function validatePluginParams(registry, typedSpec, location) {
  const { type, ...params } = typedSpec;
  if (typeof type !== "string" || !registry.has(type)) {
    return err("unknown-plugin-type", `no plugin registered for type "${type}"`, { location, type });
  }
  const plugin = registry.get(type);
  if (typeof plugin.validate !== "function") return ok(undefined);
  return runPluginValidate(plugin, params, location);
}

/**
 * @param {unknown} context
 * @returns {ValidationContext}
 */
export function assertValidationContext(context) {
  const isMap = (value) => value instanceof Map;
  if (
    typeof context !== "object" ||
    context === null ||
    !isMap(context.conditionTypes) ||
    !isMap(context.actionTypes) ||
    typeof context.hasPreferenceResolver !== "boolean"
  ) {
    throw new TypeError(
      "validation context must be { conditionTypes: Map, actionTypes: Map, hasPreferenceResolver: boolean }",
    );
  }
  return context;
}

// A plugin bug must surface as an invalid task, not crash validation of other tasks.
function runPluginValidate(plugin, params, location) {
  const details = { location, type: plugin.type };
  let result;
  try {
    result = plugin.validate(params);
  } catch (error) {
    return err("plugin-params-invalid", `validate() threw: ${thrownMessage(error)}`, details);
  }
  try {
    return validateResultVerdict(result, details);
  } catch {
    return err("plugin-params-invalid", "validate() returned a Result that could not be read", details);
  }
}

// Reads ok once, so a getter cannot fail the check and then accept the params.
function validateResultVerdict(result, details) {
  const verdict = typeof result === "object" && result !== null ? result.ok : undefined;
  if (typeof verdict !== "boolean") return err("plugin-params-invalid", "validate() must return a Result", details);
  if (verdict) return ok(undefined);
  const pluginError = result.error;
  const message = pluginError?.message;
  return err("plugin-params-invalid", typeof message === "string" ? message : "params rejected", { ...details, pluginError });
}

// A plugin can throw anything, including values with no string form.
function thrownMessage(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return `[unprintable ${typeof error}]`;
  }
}


/**
 * Serializes JSON-compatible data with object keys sorted recursively, so logically equal
 * values always produce the same string (used for `taskVersion`, ADR 0004 §2).
 * Arrays keep their order; object members whose value is `undefined` are dropped.
 *
 * @param {unknown} value
 * @returns {string}
 * @throws {TypeError} for values JSON cannot represent faithfully (functions, bigint,
 *   symbols, non-finite numbers, non-plain objects such as Date).
 */
export function canonicalJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") return serializeFiniteNumber(value);
  if (Array.isArray(value)) return `[${value.map(canonicalArrayElement).join(",")}]`;
  if (isPlainObject(value)) return serializeObject(value);
  throw new TypeError(`canonicalJson: unsupported value of type ${describeType(value)}`);
}

/**
 * Copies JSON data that `canonicalJson` can serialize, reading each member once, so a getter
 * cannot pass the check and then return something else. A getter that throws propagates.
 * Members whose value is `undefined` are kept as they are. Also reports circular references,
 * which would otherwise recurse without end.
 *
 * @param {unknown} value
 * @param {string} path  label for the root value, used as the prefix of a reported path
 * @returns {{ ok: true, value: unknown } | { ok: false, found: { path: string, problem: string } }}
 */
export function copyJsonData(value, path) {
  return copyJsonDataWithin(value, path, new Set());
}

function copyJsonDataWithin(value, path, ancestors) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return { ok: true, value };
  if (typeof value === "number") return Number.isFinite(value) ? { ok: true, value } : notJson(path, `non-finite number ${value}`);
  if (!Array.isArray(value) && !isPlainObject(value)) return notJson(path, `unsupported value of type ${describeType(value)}`);
  if (ancestors.has(value)) return notJson(path, "circular reference");
  const nested = new Set([...ancestors, value]);
  const isArray = Array.isArray(value);
  const keys = isArray ? Array.from({ length: value.length }, (_, index) => index) : Object.keys(value);
  const entries = [];
  for (const key of keys) {
    const member = value[key];
    // canonicalJson writes undefined array elements as null and drops undefined object members.
    const copied = member === undefined ? { ok: true, value: undefined } : copyJsonDataWithin(member, isArray ? `${path}[${key}]` : `${path}.${key}`, nested);
    if (!copied.ok) return copied;
    entries.push([key, copied.value]);
  }
  // fromEntries defines own members, so a "__proto__" key stays data instead of setting the prototype.
  return { ok: true, value: isArray ? entries.map(([, member]) => member) : Object.fromEntries(entries) };
}

function notJson(path, problem) {
  return { ok: false, found: { path, problem } };
}

function serializeFiniteNumber(value) {
  if (!Number.isFinite(value)) {
    throw new TypeError(`canonicalJson: non-finite number ${value}`);
  }
  return JSON.stringify(value);
}

// JSON.stringify writes `undefined` array holes as null; mirror that.
function canonicalArrayElement(element) {
  return element === undefined ? "null" : canonicalJson(element);
}

function serializeObject(object) {
  const members = Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${members.join(",")}}`;
}

// Compares prototype *shape*, not identity, so objects from another realm (vm contexts,
// worker threads, structuredClone in a test VM) still count as plain.
function isPlainObject(value) {
  if (typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function describeType(value) {
  return typeof value === "object" ? Object.prototype.toString.call(value) : typeof value;
}

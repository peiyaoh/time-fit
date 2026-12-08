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
 * Finds the first value `canonicalJson` cannot serialize, so callers can reject it with a path
 * instead of failing later. Also reports circular references, which would otherwise recurse
 * without end.
 *
 * @param {unknown} value
 * @param {string} [path]  label for the root value, used as the prefix of the returned path
 * @returns {{ path: string, problem: string } | null}
 */
export function findNonJsonValue(value, path = "value") {
  return findNonJsonValueWithin(value, path, new Set());
}

function findNonJsonValueWithin(value, path, ancestors) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : { path, problem: `non-finite number ${value}` };
  if (!Array.isArray(value) && !isPlainObject(value)) return { path, problem: `unsupported value of type ${describeType(value)}` };
  if (ancestors.has(value)) return { path, problem: "circular reference" };
  const nested = new Set([...ancestors, value]);
  const members = Array.isArray(value)
    ? value.map((element, index) => [`${path}[${index}]`, element])
    : Object.keys(value).map((key) => [`${path}.${key}`, value[key]]);
  for (const [memberPath, member] of members) {
    // canonicalJson writes undefined array elements as null and drops undefined object members.
    if (member === undefined) continue;
    const found = findNonJsonValueWithin(member, memberPath, nested);
    if (found !== null) return found;
  }
  return null;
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

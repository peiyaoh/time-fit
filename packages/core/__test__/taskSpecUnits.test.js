import * as core from "../src/index.js";
import { validateOutcomes } from "../src/outcomes.js";
import { assertValidationContext, validatePluginParams } from "../src/pluginParams.js";
import { ok, err } from "../src/result.js";
import { validateTaskSet, validateTaskSpec } from "../src/taskSpec.js";
import { fixtureValidationContext } from "./support/fixtures.js";

const context = fixtureValidationContext();
const baseTask = () => ({
  id: "walk-prompt",
  scope: "participant",
  checkpoints: [{ id: "morning", time: "09:00" }],
  outcomes: [{ id: "notify", probability: 1, action: { type: "fixture-record" } }],
});
const codeOf = (spec) => validateTaskSpec(spec, context).error?.code;
const withAction = (id, action) => ({ ...baseTask(), id, outcomes: [{ id: "notify", probability: 1, action }] });
const withGetter = (spec, key, get) => Object.defineProperty(spec, key, { enumerable: true, get });

describe("validateTaskSpec units", () => {
  test("normalizes with defaults, UTC instants, and deep freezing", () => {
    const spec = { ...baseTask(), activeFrom: "2026-09-22T05:00:00-04:00", eligibility: { participantIds: ["alice"] }, precondition: { condition: { type: "fixture-met" } } };
    const { value } = validateTaskSpec(spec, context);
    expect(value).toMatchObject({ enabled: true, priority: 100, logUnavailable: true, activeFrom: "2026-09-22T09:00:00.000Z" });
    expect(value.checkpoints[0]).toEqual({ id: "morning", time: "09:00", daysOfWeek: [1, 2, 3, 4, 5, 6, 7], offsetMinutes: 0 });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.checkpoints)).toBe(true);
    expect(Object.isFrozen(value.eligibility.participantIds)).toBe(true);
    expect(Object.isFrozen(value.outcomes[0].action)).toBe(true);
    expect(value.eligibility).not.toBe(spec.eligibility);
  });

  test("keeps explicit values and system timeZone", () => {
    const spec = { ...baseTask(), scope: "system", timeZone: "America/Detroit", enabled: false, priority: -5, logUnavailable: false, activeUntil: "2026-12-31T00:00:00Z" };
    expect(validateTaskSpec(spec, context).value).toMatchObject({ enabled: false, priority: -5, logUnavailable: false, timeZone: "America/Detroit", activeUntil: "2026-12-31T00:00:00.000Z" });
  });

  test.each([
    ["non-object spec", null, "invalid-spec"],
    ["array spec", [], "invalid-spec"],
    ["non-boolean enabled", { enabled: "yes" }, "invalid-field"],
    ["non-boolean logUnavailable", { logUnavailable: 1 }, "invalid-field"],
    ["fractional priority", { priority: 1.5 }, "invalid-field"],
    ["huge priority", { priority: 2_000_000 }, "invalid-field"],
    ["activeFrom without offset", { activeFrom: "2026-09-22T09:00:00" }, "invalid-active-range"],
    ["activeFrom not a date", { activeFrom: "2026-02-30T09:00:00Z" }, "invalid-active-range"],
    ["too many checkpoints", { checkpoints: Array.from({ length: 51 }, (_, i) => ({ id: `c${i}`, time: "09:00" })) }, "invalid-checkpoint"],
    ["checkpoints not array", { checkpoints: {} }, "invalid-checkpoint"],
    ["one malformed checkpoint", { checkpoints: [{ id: "a", time: "09:00" }, { id: "b", time: "25:00" }] }, "invalid-checkpoint"],
    ["system task with eligibility", { scope: "system", timeZone: "UTC", eligibility: { participantIds: ["a"] } }, "invalid-eligibility"],
  ])("%s -> %s", (_label, overrides, code) => {
    const spec = overrides === null || Array.isArray(overrides) ? overrides : { ...baseTask(), ...overrides };
    expect(codeOf(spec)).toBe(code);
  });

  test("error details carry the task id", () => {
    expect(validateTaskSpec({ ...baseTask(), priority: 0.5 }, context).error.details).toEqual({ taskId: "walk-prompt" });
  });

  test("rejects a malformed validation context", () => {
    expect(() => validateTaskSpec(baseTask(), { conditionTypes: new Map() })).toThrow(TypeError);
    expect(() => assertValidationContext(null)).toThrow(TypeError);
  });
});

describe("validateTaskSet", () => {
  test("rejects duplicates and over-cap specs individually and versions the rest", () => {
    const specs = [baseTask(), baseTask(), { ...baseTask(), id: "other" }, { ...baseTask(), id: "bad", scope: "team" }, { ...baseTask(), id: "late" }];
    const { tasks, rejected } = validateTaskSet(specs, context, { maxTasks: 4 });
    expect(tasks.map((task) => task.spec.id)).toEqual(["walk-prompt", "other"]);
    expect(tasks[0].taskVersion).toMatch(/^[0-9a-f]{64}$/);
    expect(rejected.map(({ index, taskId, error }) => [index, taskId, error.code])).toEqual([
      [1, "walk-prompt", "duplicate-task-id"],
      [3, "bad", "invalid-scope"],
      [4, "late", "task-cap-exceeded"],
    ]);
  });

  test("a spec whose getter throws is rejected on its own, with its id when the id can be read", () => {
    const lazy = { ...baseTask(), id: "lazy" };
    withGetter(lazy, "outcomes", () => { throw new Error("lazy load failed"); });
    const lazyId = { ...baseTask() };
    withGetter(lazyId, "id", () => { throw Object.create(null); });
    const { tasks, rejected } = validateTaskSet([lazy, lazyId, { ...baseTask(), id: "fine" }], context);
    expect(tasks.map((task) => task.spec.id)).toEqual(["fine"]);
    expect(rejected).toMatchObject([
      { index: 0, taskId: "lazy", error: { code: "invalid-spec", message: "task spec could not be read: lazy load failed", details: { taskId: "lazy" } } },
      { index: 1, taskId: undefined, error: { code: "invalid-spec", message: "task spec could not be read: [unprintable object]" } },
    ]);
  });

  test.each([
    ["validateTaskSpec", (spec) => validateTaskSpec(spec, context).value],
    ["validateTaskSet", (spec) => validateTaskSet([spec], context).tasks[0]?.spec],
  ])("%s reads each spec field once, so a getter cannot pass a check and then change", (_name, validate) => {
    let reads = 0;
    const shifting = { ...baseTask() };
    const valid = baseTask().checkpoints;
    withGetter(shifting, "checkpoints", () => { reads += 1; return reads === 1 ? valid : [{ id: 5 }]; });
    expect(validate(shifting).checkpoints.map(({ id }) => id)).toEqual(["morning"]);
    expect(reads).toBe(1);
  });

  test("a plugin validate() cannot change nested params: the write rejects only its task", () => {
    const coercing = { type: "coercing", validate: (params) => { if (params.window) params.window.at = new Date(0); return ok(undefined); } };
    const coercingContext = { ...context, actionTypes: new Map([...context.actionTypes, ["coercing", coercing]]) };
    const { tasks, rejected } = validateTaskSet(
      [withAction("dated", { type: "coercing", window: { at: "2026-01-01" } }), withAction("plain", { type: "coercing" })],
      coercingContext,
    );
    expect(tasks.map((task) => task.spec.id)).toEqual(["plain"]);
    expect(rejected).toMatchObject([{ taskId: "dated", error: { code: "plugin-params-invalid", details: { location: "outcomes[0].action" } } }]);
  });

  test("an object used twice in a spec is copied, not treated as circular", () => {
    const window = { from: "09:00" };
    expect(validateTaskSpec(withAction("shared", { type: "fixture-record", first: window, second: window }), context).ok).toBe(true);
  });

  test("a validated spec is a copy: arrays are copied element by element, holes and undefined kept in place", () => {
    const list = [undefined, "b", , "d"];
    let reads = 0;
    const counted = [];
    withGetter(counted, 0, () => { reads += 1; return reads === 1 ? "first" : "later"; });
    const spec = { ...baseTask(), outcomes: [{ id: "notify", probability: 1, action: { type: "fixture-record", list, counted, numbers: [1, 2] } }] };
    const { value } = validateTaskSpec(spec, context);
    spec.outcomes[0].action.numbers.push(3);
    const action = value.outcomes[0].action;
    expect(action.numbers).toEqual([1, 2]);
    expect(Object.isFrozen(spec.outcomes)).toBe(false);
    expect(action.list).toStrictEqual([undefined, "b", undefined, "d"]);
    expect(action.counted).toEqual(["first"]);
    expect(reads).toBe(1);
  });

  test("a spec that cannot be copied reports the same id in taskId and in its error", () => {
    let reads = 0;
    const spec = { ...baseTask(), activeFrom: new Date(0) };
    withGetter(spec, "id", () => { reads += 1; return `id-${reads}`; });
    const { rejected } = validateTaskSet([spec], context);
    expect(rejected[0].taskId).toBe(rejected[0].error.details.taskId);
  });

  test("an over-cap spec whose id getter throws is still rejected for the cap", () => {
    const lazyId = { ...baseTask() };
    withGetter(lazyId, "id", () => { throw new Error("lazy"); });
    const { rejected } = validateTaskSet([baseTask(), lazyId], context, { maxTasks: 1 });
    expect(rejected).toMatchObject([{ index: 1, taskId: undefined, error: { code: "task-cap-exceeded" } }]);
  });

  test("a revoked Proxy as a spec is rejected on its own", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const { tasks, rejected } = validateTaskSet([proxy, baseTask()], context);
    expect(tasks).toHaveLength(1);
    expect(rejected).toMatchObject([{ index: 0, error: { code: "invalid-spec", message: expect.stringContaining("task spec could not be read") } }]);
  });

  test("a non-JSON spec names the task it came from", () => {
    expect(validateTaskSpec({ ...baseTask(), id: "dated", activeFrom: new Date(0) }, context).error).toMatchObject({
      code: "invalid-spec",
      details: { path: "task.activeFrom", taskId: "dated" },
    });
  });

  test("a __proto__ key in a spec is copied as data, not as the prototype", () => {
    const spec = JSON.parse('{"id":"p","scope":"participant","checkpoints":[{"id":"m","time":"09:00"}],"outcomes":[{"id":"n","probability":1,"action":{"type":"fixture-record","__proto__":{"polluted":true}}}]}');
    const result = validateTaskSpec(spec, context);
    expect(result.ok).toBe(true);
    const action = result.value.outcomes[0].action;
    expect(Object.hasOwn(action, "__proto__")).toBe(true);
    expect(action.polluted).toBeUndefined();
  });

  test("uses the default cap and tolerates null entries", () => {
    const { rejected } = validateTaskSet([null], context);
    expect(rejected[0]).toMatchObject({ index: 0, taskId: undefined, error: { code: "invalid-spec" } });
  });

  test("rejects only the spec holding non-JSON data, naming where it is", () => {
    const circular = { type: "fixture-record" };
    circular.self = circular;
    const specs = [
      withAction("date", { type: "fixture-record", at: new Date(0) }),
      baseTask(),
      withAction("nan", { type: "fixture-record", count: Number.NaN }),
      withAction("function", { type: "fixture-record", format: () => "x" }),
      withAction("circular", circular),
      withAction("holes", { type: "fixture-record", list: [1, undefined], note: undefined }),
    ];
    const { tasks, rejected } = validateTaskSet(specs, context);
    expect(tasks.map((task) => task.spec.id)).toEqual(["walk-prompt", "holes"]);
    expect(rejected.map(({ taskId, error }) => [taskId, error.code, error.message])).toEqual([
      ["date", "invalid-spec", "task.outcomes[0].action.at: unsupported value of type [object Date] is not JSON data"],
      ["nan", "invalid-spec", "task.outcomes[0].action.count: non-finite number NaN is not JSON data"],
      ["function", "invalid-spec", "task.outcomes[0].action.format: unsupported value of type function is not JSON data"],
      ["circular", "invalid-spec", "task.outcomes[0].action.self: circular reference is not JSON data"],
    ]);
  });

  test.each([
    ["non-array specs", () => validateTaskSet({}, context)],
    ["zero cap", () => validateTaskSet([], context, { maxTasks: 0 })],
  ])("rejects %s", (_label, run) => {
    expect(run).toThrow(TypeError);
  });
});

describe("outcomes and plugin params", () => {
  test.each([
    ["not an array", {}],
    ["too many", Array.from({ length: 21 }, (_, i) => ({ id: `o${i}`, probability: 1 / 21, action: null }))],
    ["non-object outcome", [null]],
    ["unknown key", [{ id: "a", probability: 1, action: null, weight: 1 }]],
    ["missing action", [{ id: "a", probability: 1 }]],
    ["array action", [{ id: "a", probability: 1, action: [] }]],
    ["action without type", [{ id: "a", probability: 1, action: {} }]],
    ["duplicate ids", [{ id: "a", probability: 0.5, action: null }, { id: "a", probability: 0.5, action: null }]],
    ["NaN probability", [{ id: "a", probability: Number.NaN, action: null }]],
  ])("rejects %s", (_label, outcomes) => {
    expect(validateOutcomes(outcomes, context).error.code).toBe("invalid-outcomes");
  });

  const registryOf = (plugin) => new Map([[plugin.type, plugin]]);
  test("plugins without validate accept any params", () => {
    expect(validatePluginParams(registryOf({ type: "plain" }), { type: "plain", x: 1 }, "here")).toEqual(ok(undefined));
  });

  test.each([
    ["throws", () => { throw new Error("bad"); }, "validate() threw: bad"],
    ["throws a non-Error", () => { throw "bad"; }, "validate() threw: bad"],
    ["returns a non-Result", () => true, "validate() must return a Result"],
    ["returns an error without message", () => ({ ok: false }), "params rejected"],
    ["returns an error", () => err("nope", "no x"), "no x"],
    ["throws a Symbol", () => { throw Symbol("bad"); }, "validate() threw: Symbol(bad)"],
    ["throws an object with no string form", () => { throw Object.create(null); }, "validate() threw: [unprintable object]"],
    ["returns an error whose message is not a string", () => ({ ok: false, error: { code: "c", message: Object.create(null) } }), "params rejected"],
    ["returns a Result whose error getter throws", () => ({ ok: false, get error() { throw new Error("x"); } }), "validate() returned a Result that could not be read"],
  ])("a validate() that %s becomes plugin-params-invalid", (_label, validate, message) => {
    const result = validatePluginParams(registryOf({ type: "p", validate }), { type: "p" }, "here");
    expect(result.error).toMatchObject({ code: "plugin-params-invalid", message, details: { location: "here", type: "p" } });
  });

  test("a validate() result's ok is read once, so a rejection cannot turn into acceptance", () => {
    let reads = 0;
    const validate = () => ({ get ok() { reads += 1; return reads !== 1; }, error: { message: "rejected" } });
    const result = validatePluginParams(registryOf({ type: "p", validate }), { type: "p" }, "here");
    expect(result.error).toMatchObject({ code: "plugin-params-invalid", message: "rejected" });
    expect(reads).toBe(1);
  });

  test("a validate() error is kept as details.pluginError", () => {
    const pluginError = { code: "nope", message: "no x" };
    const result = validatePluginParams(registryOf({ type: "p", validate: () => ({ ok: false, error: pluginError }) }), { type: "p" }, "here");
    expect(result.error.details.pluginError).toBe(pluginError);
  });

  test("a non-string type is an unknown plugin type", () => {
    expect(validatePluginParams(new Map(), { type: 3 }, "here").error.code).toBe("unknown-plugin-type");
  });
});

test("public entry point exposes the kernel", () => {
  expect(Object.keys(core).sort()).toEqual([
    "DECISION_ID_VERSION", "DECISION_RECORD_SCHEMA", "EngineConfigError", "canonicalJson", "checkpointKind",
    "computeDecisionId", "computeTaskVersion", "createTimeEngine", "decisionSubject", "deriveSeed", "err", "evaluateEligibility", "evaluatePrecondition", "isValidTimeZone",
    "localDatesForWindow", "normalizeCheckpoint", "occurrences", "ok", "randomize", "readOwnPath",
    "seededRandom", "selectArm", "timeWindowCondition", "validateEligibility", "validateOutcomes", "validatePrecondition",
    "validateTaskSet", "validateTaskSpec",
  ]);
});

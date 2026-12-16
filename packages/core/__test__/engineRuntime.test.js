import { jest } from "@jest/globals";
import { createTimeEngine, timeWindowCondition } from "../src/index.js";
import { createMemoryStore } from "../src/memory/index.js";
import { mapWithConcurrency } from "../src/engine/pool.js";
import { findDueOccurrences } from "../src/engine/schedule.js";
import { tallyOutcomes } from "../src/engine/summary.js";
import { bindLogger, describeError } from "../src/engine/logging.js";
import { capPayload, invokeIsolated, normalizeActionResult } from "../src/engine/plugins.js";
import { MAX_ERROR_CODE_LENGTH, MAX_ERROR_MESSAGE_LENGTH, MAX_ERROR_STACK_LENGTH } from "../src/boundedError.js";
import { NINE, alice, captureLogger, engineWith, participantTask, recordingAction } from "./support/engineKit.js";

const counts = async (engine, now = NINE) => (await engine.tick(now)).counts;
const tickTimes = (events) => events.filter(({ event }) => event === "tick-completed").map(({ fields }) => fields.now);

// An Error whose message cannot be read: reading it throws, so describing it must not.
class UnreadableMessageError extends Error {
  get message() {
    throw new Error("message getter throws");
  }
}

// A custom participants port: the memory store itself refuses participants it cannot clone.
function engineOverRawParticipants(people) {
  const participants = { iterate: async () => ({ items: people, nextCursor: null }) };
  const capture = captureLogger();
  const engine = createTimeEngine({ participants, decisionLog: createMemoryStore().decisionLog, tasks: [participantTask()], actions: [recordingAction()], logger: capture.logger });
  return { engine, events: capture.events };
}

describe("tick failure handling", () => {
  test("tasks port failure aborts the tick without advancing the window", async () => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    let fail = true;
    const tasks = { listActive: async () => (fail ? Promise.reject(new Error("db down")) : [participantTask()]) };
    const capture = captureLogger();
    const engine = createTimeEngine({ participants, decisionLog, tasks, actions: [recordingAction()], logger: capture.logger });
    const failed = await engine.tick(NINE);
    expect(failed).toMatchObject({ completed: false, failedStage: "tasks" });
    expect(capture.names()).toContain("tick-failed");
    fail = false;
    const recovered = await engine.tick(new Date("2026-09-22T09:01:00.000Z"));
    expect(recovered.counts.completed).toBe(1);
  });

  test("a task spec whose getter throws is rejected, and the other tasks still run", async () => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    const lazy = { ...participantTask(), id: "lazy" };
    Object.defineProperty(lazy, "scope", { enumerable: true, get() { throw new Error("lazy load failed"); } });
    const capture = captureLogger();
    const engine = createTimeEngine({ participants, decisionLog, tasks: { listActive: async () => [lazy, null, participantTask()] }, actions: [recordingAction()], logger: capture.logger });
    expect((await engine.tick(NINE)).counts).toMatchObject({ taskRejected: 2, completed: 1 });
    const { fields } = capture.events.find(({ event }) => event === "task-invalid");
    expect(fields).toMatchObject({ taskId: "lazy", error: { code: "invalid-spec", message: "task spec could not be read: lazy load failed" } });
  });

  test("a task list whose element getter throws aborts at the tasks stage", async () => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    const list = [participantTask()];
    Object.defineProperty(list, 0, { get() { throw new Error("lazy list"); } });
    const engine = createTimeEngine({ participants, decisionLog, tasks: { listActive: async () => list }, actions: [recordingAction()] });
    expect(await engine.tick(NINE)).toMatchObject({ completed: false, failedStage: "tasks" });
  });

  test("tasks port returning a non-array aborts the tick", async () => {
    const { decisionLog } = createMemoryStore();
    const engine = createTimeEngine({ decisionLog, tasks: { listActive: async () => ({}) } });
    expect(await engine.tick(NINE)).toMatchObject({ completed: false, failedStage: "tasks" });
  });

  test.each([
    ["throws", async () => Promise.reject(new Error("down"))],
    ["malformed page", async () => ({ items: "nope", nextCursor: null })],
    ["bad cursor", async () => ({ items: [], nextCursor: 5 })],
    ["page larger than limit", async () => ({ items: [alice, alice], nextCursor: null })],
    ["page without items", async () => ({ nextCursor: null })],
    ["items getter that throws", async () => ({ get items() { throw new Error("lazy"); }, nextCursor: null })],
    ["nextCursor getter that throws", async () => ({ items: [], get nextCursor() { throw new Error("lazy"); } })],
    ["item getter that throws", async () => { const items = [alice]; Object.defineProperty(items, 0, { get() { throw new Error("lazy"); } }); return { items, nextCursor: null }; }],
  ])("participants port %s aborts but keeps earlier work", async (_label, iterate) => {
    const { decisionLog } = createMemoryStore();
    const systemTask = { ...participantTask({ id: "sys", scope: "system", timeZone: "UTC" }) };
    const engine = createTimeEngine({ decisionLog, participants: { iterate }, tasks: [systemTask, participantTask()], actions: [recordingAction()], options: { pageSize: 1 } });
    const summary = await engine.tick(NINE);
    expect(summary).toMatchObject({ completed: false, failedStage: "participants" });
    expect(summary.counts.completed).toBe(1);
  });

  test("a page's nextCursor is read once, so a getter cannot pass the check and then change", async () => {
    const { decisionLog } = createMemoryStore();
    let reads = 0;
    const cursors = [];
    const iterate = async ({ cursor }) => {
      cursors.push(cursor);
      return { items: [alice], get nextCursor() { reads += 1; return reads === 1 ? null : { not: "a cursor" }; } };
    };
    const engine = createTimeEngine({ decisionLog, participants: { iterate }, tasks: [participantTask()], actions: [recordingAction()] });
    expect(await engine.tick(NINE)).toMatchObject({ completed: true, counts: { completed: 1 } });
    expect(reads).toBe(1);
    expect(cursors).toEqual([null]);
  });

  test("a page's items are read once, so the evaluated rows are the ones that were checked", async () => {
    const { decisionLog } = createMemoryStore();
    let reads = 0;
    const iterate = async () => ({ get items() { reads += 1; return reads === 1 ? [alice] : [alice, alice, alice]; }, nextCursor: null });
    const engine = createTimeEngine({ decisionLog, participants: { iterate }, tasks: [participantTask()], actions: [recordingAction()], options: { pageSize: 1 } });
    expect(await engine.tick(NINE)).toMatchObject({ completed: true, counts: { completed: 1 } });
    expect(reads).toBe(1);
  });

  test("a failure after some pages keeps outcomes from finished pages", async () => {
    const { decisionLog } = createMemoryStore();
    const iterate = async ({ cursor }) => (cursor === null ? { items: [alice], nextCursor: "1" } : Promise.reject(new Error("boom")));
    const engine = createTimeEngine({ decisionLog, participants: { iterate }, tasks: [participantTask()], actions: [recordingAction()] });
    const summary = await engine.tick(NINE);
    expect(summary).toMatchObject({ completed: false, failedStage: "participants" });
    expect(summary.counts.completed).toBe(1);
  });

  test("a port error is bounded before it is logged", async () => {
    const huge = Object.assign(new Error("m".repeat(200_000)), { code: "c".repeat(500) });
    const decisionLog = { ...createMemoryStore().decisionLog, claim: async () => Promise.reject(huge) };
    const { participants } = createMemoryStore({ participants: [alice] });
    const capture = captureLogger();
    const engine = createTimeEngine({ decisionLog, participants, tasks: [participantTask()], actions: [recordingAction()], logger: capture.logger });
    await engine.tick(NINE);
    const { error } = capture.events.find(({ event }) => event === "decision-claim-failed").fields;
    expect(error.code).toHaveLength(MAX_ERROR_CODE_LENGTH);
    expect(error.message).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
    expect(error.stack.length).toBeLessThanOrEqual(MAX_ERROR_STACK_LENGTH);
  });

  test("claim failure skips execution; finalize failure is counted", async () => {
    const base = createMemoryStore().decisionLog;
    const calls = [];
    const decisionLog = { ...base, claim: async () => Promise.reject(new Error("claim down")) };
    const { participants } = createMemoryStore({ participants: [alice] });
    const engine = createTimeEngine({ decisionLog, participants, tasks: [participantTask()], actions: [recordingAction(calls)] });
    expect((await counts(engine)).claimFailed).toBe(1);
    expect(calls).toHaveLength(0);

    const finalizing = { ...base, complete: async () => Promise.reject(new Error("write down")), fail: async () => Promise.reject(new Error("write down")) };
    const second = createTimeEngine({ decisionLog: finalizing, participants, tasks: [participantTask()], actions: [recordingAction()] });
    expect(await counts(second)).toMatchObject({ completed: 1, finalizeFailed: 1 });
    const third = createTimeEngine({
      decisionLog: { ...createMemoryStore().decisionLog, fail: finalizing.fail },
      participants,
      tasks: [participantTask({ outcomes: [{ id: "x", probability: 1, action: { type: "boom" } }] })],
      actions: [{ type: "boom", execute: async () => ({ ok: false, error: { code: "provider-down", message: "503" } }) }],
    });
    expect(await counts(third)).toMatchObject({ failed: 1, finalizeFailed: 1 });
  });

  test("a full memory store skips decisions instead of running any decision twice", async () => {
    const store = createMemoryStore({ participants: [alice, { id: "bob", timeZone: "UTC" }], maxRecords: 1 });
    const calls = [];
    const newEngine = () => createTimeEngine({ storage: store, tasks: [participantTask()], actions: [recordingAction(calls)] });
    expect(await counts(newEngine())).toMatchObject({ completed: 1, claimFailed: 1 });
    expect(await counts(newEngine(), new Date("2026-09-22T09:01:00.000Z"))).toMatchObject({ skippedClaimed: 1, claimFailed: 1 });
    expect(calls.map((call) => call.ctx.participant.id)).toEqual(["alice"]);
  });

  test("unavailable claim failure and duplicate unavailable claims are counted", async () => {
    const task = participantTask({ precondition: { condition: { type: "never" } } });
    const never = { type: "never", evaluate: async () => ({ ok: true, met: false }) };
    const { participants, decisionLog } = createMemoryStore({ participants: [alice] });
    const failing = { ...decisionLog, claim: async () => Promise.reject(new Error("x")) };
    const broken = createTimeEngine({ participants, decisionLog: failing, tasks: [task], conditions: [never], actions: [recordingAction()] });
    expect(await counts(broken)).toMatchObject({ unavailable: 1, claimFailed: 1 });
    const first = createTimeEngine({ participants, decisionLog, tasks: [task], conditions: [never], actions: [recordingAction()] });
    const second = createTimeEngine({ participants, decisionLog, tasks: [task], conditions: [never], actions: [recordingAction()] });
    expect(await counts(first)).toMatchObject({ unavailableRecorded: 1 });
    expect(await counts(second)).toMatchObject({ skippedClaimed: 1 });
  });

  test("recordGap failure is logged and the tick continues", async () => {
    const { participants, decisionLog } = createMemoryStore({ participants: [alice] });
    const capture = captureLogger();
    const log = { ...decisionLog, recordGap: async () => Promise.reject(new Error("x")) };
    const engine = createTimeEngine({ participants, decisionLog: log, tasks: [participantTask()], actions: [recordingAction()], logger: capture.logger });
    await engine.tick(new Date("2026-09-22T08:00:00.000Z"));
    expect((await engine.tick(NINE)).completed).toBe(true);
    expect(capture.names()).toContain("decision-log-record-gap-failed");
  });

  test("a stretch missed while ticks keep failing is recorded once", async () => {
    const { participants, decisionLog } = createMemoryStore({ participants: [alice] });
    let tasksDown = false;
    const tasks = { listActive: async () => (tasksDown ? Promise.reject(new Error("db down")) : [participantTask()]) };
    const engine = createTimeEngine({ participants, decisionLog, tasks, actions: [recordingAction()] });
    const at = (minute) => new Date(`2026-09-22T14:${minute}:00.000Z`);
    await engine.tick(at("00"));
    tasksDown = true;
    for (const minute of ["06", "07", "08", "09"]) await engine.tick(at(minute));
    tasksDown = false;
    expect((await engine.tick(at("10"))).completed).toBe(true);
    await engine.tick(at("20"));
    expect(decisionLog.gaps().map(({ from, to }) => [from.slice(11, 16), to.slice(11, 16)])).toEqual([
      ["14:00", "14:01"],
      ["14:01", "14:02"],
      ["14:02", "14:03"],
      ["14:03", "14:04"],
      ["14:04", "14:05"],
      ["14:10", "14:15"],
    ]);
  });

  test("a stretch whose recordGap failed is recorded by the next tick", async () => {
    const { participants, decisionLog } = createMemoryStore({ participants: [alice] });
    let tasksDown = false;
    let gapLogDown = true;
    const tasks = { listActive: async () => (tasksDown ? Promise.reject(new Error("db down")) : [participantTask()]) };
    const recordGap = async (gap) => (gapLogDown ? Promise.reject(new Error("x")) : decisionLog.recordGap(gap));
    const engine = createTimeEngine({ participants, decisionLog: { ...decisionLog, recordGap }, tasks, actions: [recordingAction()] });
    await engine.tick(new Date("2026-09-22T14:00:00.000Z"));
    tasksDown = true;
    expect((await engine.tick(new Date("2026-09-22T14:06:00.000Z"))).completed).toBe(false);
    gapLogDown = false;
    await engine.tick(new Date("2026-09-22T14:07:00.000Z"));
    expect(decisionLog.gaps().map(({ from, to }) => [from.slice(11, 16), to.slice(11, 16)])).toEqual([["14:00", "14:02"]]);
  });

  test("a gap without recordGap is only logged", async () => {
    const { participants, decisionLog } = createMemoryStore({ participants: [alice] });
    const { recordGap, ...withoutGap } = decisionLog;
    expect(typeof recordGap).toBe("function");
    const capture = captureLogger();
    const engine = createTimeEngine({ participants, decisionLog: withoutGap, tasks: [participantTask()], actions: [recordingAction()], logger: capture.logger });
    await engine.tick(new Date("2026-09-22T08:00:00.000Z"));
    await engine.tick(NINE);
    expect(capture.names()).toContain("scheduler-missed-window");
  });

  test("a clock that does not advance produces an empty, incomplete tick", async () => {
    const { engine, names } = engineWith();
    await engine.tick(NINE);
    expect(await engine.tick(NINE)).toMatchObject({ completed: false, window: null });
    expect(names()).toContain("tick-clock-not-advanced");
  });

  test("a bug inside tick rejects to the caller", async () => {
    const { participants } = createMemoryStore({ participants: [alice] });
    const decisionLog = { claim: async () => ({ claimed: true }), complete: async () => ({ applied: true }), fail: async () => ({ applied: true }) };
    const engine = createTimeEngine({ participants, decisionLog, tasks: [participantTask()], actions: [recordingAction()], random: () => 2 });
    const twoArms = createTimeEngine({ participants, decisionLog, actions: [recordingAction()], random: () => 2, tasks: [participantTask({ outcomes: [{ id: "a", probability: 0.5, action: null }, { id: "b", probability: 0.5, action: null }] })] });
    expect((await engine.tick(NINE)).completed).toBe(true);
    await expect(twoArms.tick(NINE)).rejects.toThrow(TypeError);
  });

  test("tick validates its argument and defaults to the clock", async () => {
    const { engine } = engineWith({ clock: { now: () => NINE } });
    await expect(engine.tick(new Date("nope"))).rejects.toThrow(TypeError);
    expect((await engine.tick()).now).toBe(NINE.toISOString());
  });
});

describe("dynamic tasks", () => {
  test("invalid, over-cap, and participant tasks without a participants port are rejected individually", async () => {
    const { decisionLog } = createMemoryStore();
    const capture = captureLogger();
    const specs = [
      participantTask({ id: "sys", scope: "system", timeZone: "UTC" }),
      participantTask({ id: "needs-people" }),
      { id: "broken" },
      participantTask({ id: "over-cap", scope: "system", timeZone: "UTC" }),
    ];
    const engine = createTimeEngine({ decisionLog, tasks: { listActive: async () => specs }, actions: [recordingAction()], logger: capture.logger, options: { maxTasks: 3 } });
    const summary = await engine.tick(NINE);
    expect(summary.counts).toMatchObject({ taskRejected: 2, completed: 1 });
    expect(capture.names()).toEqual(expect.arrayContaining(["tasks-cap-reached", "task-invalid"]));
  });

  test("a task holding non-JSON data is rejected and the other tasks still run", async () => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    const calls = [];
    const capture = captureLogger();
    const dated = participantTask({ id: "dated", outcomes: [{ id: "notify", probability: 1, action: { type: "record", at: new Date(0) } }] });
    const engine = createTimeEngine({ decisionLog, participants, tasks: { listActive: async () => [dated, participantTask()] }, actions: [recordingAction(calls)], logger: capture.logger });
    const summary = await engine.tick(NINE);
    expect(summary).toMatchObject({ completed: true, counts: { taskRejected: 1, completed: 1 } });
    expect(calls.map((call) => call.ctx.taskId)).toEqual(["walk-prompt"]);
    const rejection = capture.events.find((entry) => entry.event === "task-invalid");
    expect(rejection.fields).toMatchObject({ taskId: "dated", error: { code: "invalid-spec", details: { path: "task.outcomes[0].action.at" } } });
  });
});

describe("task-invalid logging", () => {
  test("a rejected task's id and error are logged in bounded form", async () => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    const longField = `f${"x".repeat(5_000)}`;
    const specs = [
      { ...participantTask(), id: { whole: "record" } },
      { ...participantTask(), id: `t${"x".repeat(10_000)}` },
      { ...participantTask(), id: "typo", [longField]: 1 },
      participantTask(),
      participantTask(),
    ];
    const capture = captureLogger();
    const engine = createTimeEngine({ participants, decisionLog, tasks: { listActive: async () => specs }, actions: [recordingAction()], logger: capture.logger });
    expect((await engine.tick(NINE)).counts).toMatchObject({ taskRejected: 4, completed: 1 });
    const logged = capture.events.filter(({ event }) => event === "task-invalid").map(({ fields: { tickId, ...rest } }) => rest);
    expect(logged[0]).toStrictEqual({ taskId: null, taskIdType: "object", error: { code: "invalid-id", message: expect.any(String) } });
    expect(logged[1].taskId).toHaveLength(128);
    expect(logged[2]).toMatchObject({ taskId: "typo", error: { code: "unknown-field" } });
    expect(logged[2].error.message).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
    expect(logged[2].error).not.toHaveProperty("details");
    expect(logged[3]).toStrictEqual({ taskId: "walk-prompt", error: { code: "duplicate-task-id", message: 'task id "walk-prompt" appears more than once' } });
  });

  test.each([
    ["a message with no string form", () => ({ ok: false, error: { code: "c", message: Object.create(null) } }), "params rejected"],
    ["a message whose toString throws", () => ({ ok: false, error: { code: "c", message: { toString() { throw new Error("x"); } } } }), "params rejected"],
  ])("a plugin validate() with %s rejects only its task", async (_label, validate, message) => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    const strict = { type: "strict", validate, execute: async () => ({ ok: true }) };
    const specs = [participantTask({ id: "strict", outcomes: [{ id: "n", probability: 1, action: { type: "strict" } }] }), participantTask()];
    const capture = captureLogger();
    const engine = createTimeEngine({ participants, decisionLog, tasks: { listActive: async () => specs }, actions: [recordingAction(), strict], logger: capture.logger });
    expect((await engine.tick(NINE)).counts).toMatchObject({ taskRejected: 1, completed: 1 });
    const { fields } = capture.events.find(({ event }) => event === "task-invalid");
    expect(fields.error).toMatchObject({ code: "plugin-params-invalid", message });
  });

  test("a rejected task's error details keep numbers and booleans", async () => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    const specs = [
      participantTask({ id: "numbered", checkpoints: [{ id: 5, time: "09:00" }] }),
      participantTask({ id: "flagged", checkpoints: [{ id: true, time: "09:00" }] }),
      participantTask(),
    ];
    const capture = captureLogger();
    const engine = createTimeEngine({ participants, decisionLog, tasks: { listActive: async () => specs }, actions: [recordingAction()], logger: capture.logger });
    await engine.tick(NINE);
    const details = capture.events.filter(({ event }) => event === "task-invalid").map(({ fields }) => fields.error.details);
    expect(details).toMatchObject([{ id: 5 }, { id: true }]);
  });

  test("a rejected task's error details keep only bounded strings", async () => {
    const { decisionLog, participants } = createMemoryStore({ participants: [alice] });
    const strict = { type: "strict", validate: () => ({ ok: false, error: { code: "bad-params", message: "no", extra: { big: true } } }), execute: async () => ({ ok: true }) };
    const longKey = `k${"x".repeat(5_000)}`;
    const specs = [
      participantTask({ id: "dated", outcomes: [{ id: "n", probability: 1, action: { type: "record", [longKey]: new Date(0) } }] }),
      participantTask({ id: "strict", outcomes: [{ id: "n", probability: 1, action: { type: "strict" } }] }),
    ];
    const capture = captureLogger();
    const engine = createTimeEngine({ participants, decisionLog, tasks: { listActive: async () => specs }, actions: [recordingAction(), strict], logger: capture.logger });
    await engine.tick(NINE);
    const [dated, strictLog] = capture.events.filter(({ event }) => event === "task-invalid").map(({ fields }) => fields);
    expect(dated.error.details.path).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
    expect(strictLog.error).toStrictEqual({ code: "plugin-params-invalid", message: "no", details: { location: "outcomes[0].action", type: "strict" } });
  });
});

describe("task ordering", () => {
  test("equal priorities run in id order", async () => {
    const calls = [];
    const system = (id) => participantTask({ id, scope: "system", timeZone: "UTC" });
    const { engine } = engineWith({ tasks: [system("zeta"), system("alpha"), system("mid")], actions: [recordingAction(calls)] });
    await engine.tick(NINE);
    expect(calls.map((call) => call.ctx.taskId)).toEqual(["alpha", "mid", "zeta"]);
  });

  test("concurrent participants preserve priority order independently", async () => {
    const participants = ["a", "b", "c", "d"].map((id) => ({ id, timeZone: "UTC" }));
    const tasks = [
      participantTask({ id: "third", priority: 30 }),
      participantTask({ id: "first", priority: 10 }),
      participantTask({ id: "second", priority: 20 }),
    ];
    const calls = [];
    const { engine } = engineWith({ participants, tasks, actions: [recordingAction(calls)], options: { concurrency: 3, pageSize: 2 } });
    await engine.tick(NINE);
    for (const participant of participants) {
      const taskIds = calls.filter((call) => call.ctx.participant.id === participant.id).map((call) => call.ctx.taskId);
      expect(taskIds).toEqual(["first", "second", "third"]);
    }
  });

  test("the default clock is the system clock", async () => {
    const { engine } = engineWith();
    const before = Date.now();
    const summary = await engine.tick();
    expect(Date.parse(summary.now)).toBeGreaterThanOrEqual(before);
  });
});

describe("participants", () => {
  test("invalid participants are skipped and counted; participants are frozen copies", async () => {
    const seen = [];
    const spy = { type: "record", execute: async (_params, ctx) => { seen.push(ctx.participant); return { ok: true }; } };
    // A custom port: the memory store itself refuses non-cloneable participants.
    const people = [{ id: "", timeZone: "UTC" }, { id: "fn", timeZone: "UTC", callback: () => 1 }, { ...alice, profile: { arm: "A" } }];
    const participants = { iterate: async () => ({ items: people, nextCursor: null }) };
    const { engine } = engineWith({ participants: [], actions: [spy] });
    const custom = createTimeEngine({ participants, decisionLog: createMemoryStore().decisionLog, tasks: [participantTask()], actions: [spy] });
    expect(engine).toBeDefined();
    expect(await counts(custom)).toMatchObject({ participantInvalid: 2, completed: 1 });
    expect(Object.isFrozen(seen[0].profile)).toBe(true);
  });

  test("an invalid participant id is logged only as a bounded string", async () => {
    const longId = "x".repeat(10_000);
    const { engine, events } = engineOverRawParticipants([
      { id: longId, timeZone: "UTC" },
      { id: { nested: { record: true } }, timeZone: "UTC" },
      { id: 7n, timeZone: "UTC" },
      { id: null, timeZone: "UTC" },
      { timeZone: "UTC" },
      { id: "tz-bad", timeZone: "Not/AZone" },
    ]);
    expect(await counts(engine)).toMatchObject({ participantInvalid: 5, participantInvalidTimezone: 1 });
    const logged = events.filter(({ event }) => event === "participant-invalid").map(({ fields: { tickId, ...rest } }) => rest);
    expect(logged).toStrictEqual([
      { participantId: `${"x".repeat(255)}…` },
      { participantId: null, participantIdType: "object" },
      { participantId: null, participantIdType: "bigint" },
      { participantId: null, participantIdType: "null" },
      { participantId: null, participantIdType: "undefined" },
    ]);
    const timeZoneEvent = events.find(({ event }) => event === "participant-invalid-timezone");
    expect(timeZoneEvent.fields).toStrictEqual({ tickId: expect.any(String), participantId: "tz-bad" });
  });

  test("a participant that cannot be cloned is logged with the clone error", async () => {
    const { engine, events } = engineOverRawParticipants([{ id: "", timeZone: "UTC" }, { id: "fn", timeZone: "UTC", callback: () => 1 }]);
    await engine.tick(NINE);
    const invalid = events.filter(({ event }) => event === "participant-invalid").map(({ fields }) => fields);
    expect(invalid[0]).toStrictEqual({ tickId: expect.any(String), participantId: "" });
    expect(invalid[1]).toMatchObject({ participantId: "fn", error: { code: "participant-uncloneable", message: expect.stringContaining("could not be cloned") } });
  });

  test("a clone error message is bounded in the log", async () => {
    // structuredClone reads getters and rethrows what they throw.
    const person = { id: "getter", timeZone: "UTC", get profile() { throw new Error("m".repeat(5000)); } };
    const { engine, events } = engineOverRawParticipants([person]);
    await engine.tick(NINE);
    const { fields } = events.find(({ event }) => event === "participant-invalid");
    expect(fields.error.code).toBe("participant-uncloneable");
    expect(fields.error.message).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
    expect(fields.error.message.endsWith("…")).toBe(true);
    expect(fields.error.stack.length).toBeLessThanOrEqual(MAX_ERROR_STACK_LENGTH);
  });

  test("a participant whose clone error cannot be read is still counted as invalid", async () => {
    const unreadable = { id: "unreadable", timeZone: "UTC", get profile() { throw new UnreadableMessageError(); } };
    const { engine, events } = engineOverRawParticipants([unreadable, alice]);
    expect(await counts(engine)).toMatchObject({ participantInvalid: 1, completed: 1 });
    const { fields } = events.find(({ event }) => event === "participant-invalid");
    expect(fields).toMatchObject({ participantId: "unreadable", error: { code: "participant-uncloneable" } });
  });

  test("a participant whose id getter throws is counted as invalid without failing the tick", async () => {
    const lazy = { get id() { throw new Error("lazy load failed"); }, timeZone: "UTC" };
    const { engine, events } = engineOverRawParticipants([lazy, alice]);
    expect(await counts(engine)).toMatchObject({ participantInvalid: 1, completed: 1 });
    const { fields } = events.find(({ event }) => event === "participant-invalid");
    expect(fields).toMatchObject({ participantId: null, participantIdType: "unreadable", error: { message: "lazy load failed" } });
  });

  test("a participant's id is read once, so a getter that changes it cannot pass validation and then fail eligibility", async () => {
    let reads = 0;
    const shifting = { get id() { reads += 1; return reads === 1 ? "shifting" : { not: "a string" }; }, timeZone: "UTC" };
    const { decisionLog } = createMemoryStore();
    const engine = createTimeEngine({
      participants: { iterate: async () => ({ items: [shifting, alice], nextCursor: null }) },
      decisionLog,
      tasks: [participantTask({ eligibility: { participantIds: ["shifting", "alice"] } })],
      actions: [recordingAction()],
    });
    expect(await counts(engine)).toMatchObject({ completed: 2 });
    expect(decisionLog.records().map(({ participantId }) => participantId).sort()).toEqual(["alice", "shifting"]);
    expect(reads).toBe(1);
  });

  test("a participant's time zone is read once, so a getter cannot fail the check and then pass", async () => {
    let reads = 0;
    const flip = { id: "flip", get timeZone() { reads += 1; return reads === 1 ? "Bad/Zone" : "UTC"; } };
    const { engine } = engineOverRawParticipants([flip, alice]);
    expect(await counts(engine)).toMatchObject({ participantInvalidTimezone: 1, completed: 1 });
    expect(reads).toBe(1);
  });

  test("a class instance whose id is a prototype getter is counted as invalid, not a failed tick", async () => {
    class Entity {
      constructor(id) { this._id = id; this.timeZone = "UTC"; }
      get id() { return this._id; }
    }
    const { engine, events } = engineOverRawParticipants([new Entity("entity"), alice]);
    expect(await counts(engine)).toMatchObject({ participantInvalid: 1, completed: 1 });
    const { fields } = events.find(({ event }) => event === "participant-invalid");
    expect(fields).toMatchObject({ participantId: null, participantIdType: "undefined" });
  });

  test("the participant cap stops iteration and is logged", async () => {
    const people = ["a", "b", "c"].map((id) => ({ id, timeZone: "UTC" }));
    const { engine, names } = engineWith({ participants: people, options: { maxParticipants: 2, pageSize: 1 } });
    expect((await counts(engine)).completed).toBe(2);
    expect(names()).toContain("participants-cap-reached");
  });

  test("concurrency > 1 processes every participant once", async () => {
    const people = Array.from({ length: 7 }, (_, i) => ({ id: `p${i}`, timeZone: "UTC" }));
    const { engine, calls } = engineWith({ participants: people, options: { concurrency: 3, pageSize: 5 } });
    expect((await counts(engine)).completed).toBe(7);
    expect(calls.map((call) => call.ctx.participant.id).sort()).toEqual(people.map(({ id }) => id));
  });

  test("a slow action keeps page fetches and started work bounded by concurrency", async () => {
    const people = Array.from({ length: 6 }, (_, index) => ({ id: `p${index}`, timeZone: "UTC" }));
    const requestedCursors = [];
    let activePageFetches = 0;
    let maximumPageFetches = 0;
    const participants = {
      async iterate({ cursor, limit }) {
        activePageFetches += 1;
        maximumPageFetches = Math.max(maximumPageFetches, activePageFetches);
        requestedCursors.push(cursor);
        try {
          await new Promise((resolve) => setImmediate(resolve));
          const offset = cursor === null ? 0 : Number(cursor);
          const items = people.slice(offset, offset + limit);
          return { items, nextCursor: offset + items.length < people.length ? String(offset + items.length) : null };
        } finally {
          activePageFetches -= 1;
        }
      },
    };
    let releaseAction;
    const actionGate = new Promise((resolve) => { releaseAction = resolve; });
    const actionStarts = [];
    let activeActions = 0;
    let maximumActions = 0;
    const blockingAction = {
      type: "blocking",
      execute: async (_params, context) => {
        actionStarts.push(context.participant.id);
        activeActions += 1;
        maximumActions = Math.max(maximumActions, activeActions);
        try {
          await actionGate;
          return { ok: true };
        } finally {
          activeActions -= 1;
        }
      },
    };
    const engine = createTimeEngine({
      participants,
      decisionLog: createMemoryStore().decisionLog,
      tasks: [participantTask({ outcomes: [{ id: "send", probability: 1, action: { type: "blocking" } }] })],
      actions: [blockingAction],
      options: { concurrency: 2, pageSize: 2 },
    });
    const pending = engine.tick(NINE);
    await waitForAsynchronousCondition(() => actionStarts.length === 2);
    expect(actionStarts).toEqual(["p0", "p1"]);
    expect(requestedCursors).toEqual([null]);
    expect(maximumPageFetches).toBe(1);
    expect(maximumActions).toBe(2);
    releaseAction();
    await pending;
    expect(requestedCursors).toEqual([null, "2", "4"]);
    expect([...actionStarts].sort()).toEqual(people.map(({ id }) => id));
  });

  test("snapshot is stored, capped, and a throwing snapshot is recorded", async () => {
    const ok = engineWith({ snapshot: (participant) => ({ id: participant.id }) });
    await ok.engine.tick(NINE);
    expect(ok.store.decisionLog.records()[0].snapshot).toEqual({ id: "alice" });
    const failing = engineWith({ snapshot: () => { throw new Error("nope"); } });
    await failing.engine.tick(NINE);
    expect(failing.store.decisionLog.records()[0].snapshot.snapshotFailed.code).toBe("snapshot-threw");
  });

  test.each([
    ["an async function", async (participant) => ({ id: participant.id })],
    ["a function returning a thenable", () => ({ then: (resolve) => resolve({ id: "alice" }) })],
  ])("a snapshot from %s is recorded as snapshot-async and the decision still runs", async (_label, snapshot) => {
    const { engine, store, calls } = engineWith({ snapshot });
    expect((await engine.tick(NINE)).counts.completed).toBe(1);
    const [record] = store.decisionLog.records();
    expect(record.snapshot).toEqual({ snapshotFailed: { code: "snapshot-async", message: expect.stringContaining("synchronously") } });
    expect(record.state).toBe("completed");
    expect(calls).toHaveLength(1);
  });

  test("a rejected async snapshot is logged with its cause, not surfaced as an unhandled rejection", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { engine, store, events } = engineWith({ snapshot: async () => { throw new Error("late ".repeat(300)); } });
      await engine.tick(NINE);
      // A rejection nobody handles is reported after the current macrotask.
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.decisionLog.records()[0].snapshot.snapshotFailed.code).toBe("snapshot-async");
      expect(unhandled).toEqual([]);
      const rejected = events.find(({ event }) => event === "snapshot-async-rejected");
      expect(rejected).toMatchObject({ level: "debug", fields: { decisionId: expect.any(String), error: { message: expect.stringMatching(/^late late/), stack: expect.any(String) } } });
      expect(rejected.fields.error.message).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

async function waitForAsynchronousCondition(condition) {
  for (let attempts = 0; attempts < 50; attempts += 1) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("asynchronous condition was not met");
}

describe("occurrence memoization", () => {
  const fixedCheckpoint = Object.freeze({ id: "fixed", time: "09:00", daysOfWeek: [1, 2, 3, 4, 5, 6, 7], offsetMinutes: 0 });
  const preferenceCheckpoint = Object.freeze({ id: "wake", preference: "wakeTime", daysOfWeek: [1, 2, 3, 4, 5, 6, 7], offsetMinutes: 0 });
  test("keys fixed-time occurrences by task version, checkpoint, zone, and window", async () => {
    const occurrenceMemo = new Map();
    const input = scheduleInput({ checkpoint: fixedCheckpoint, occurrenceMemo });
    expect((await findDueOccurrences(input)).due).toHaveLength(1);
    expect((await findDueOccurrences(input)).due).toHaveLength(1);
    expect(occurrenceMemo.size).toBe(1);
    await findDueOccurrences(scheduleInput({ checkpoint: fixedCheckpoint, occurrenceMemo, taskVersion: "version-two" }));
    await findDueOccurrences(scheduleInput({ checkpoint: fixedCheckpoint, occurrenceMemo, timeZone: "Etc/GMT" }));
    await findDueOccurrences(scheduleInput({ checkpoint: fixedCheckpoint, occurrenceMemo, window: { from: new Date("2026-09-22T08:58:00.000Z"), to: NINE } }));
    expect(occurrenceMemo.size).toBe(4);
  });

  test("preference occurrences remain per participant", async () => {
    const occurrenceMemo = new Map();
    let resolutions = 0;
    const preferenceResolver = async () => {
      resolutions += 1;
      return { ok: true, value: "09:00" };
    };
    const input = scheduleInput({ checkpoint: preferenceCheckpoint, occurrenceMemo, preferenceResolver });
    await findDueOccurrences(input);
    await findDueOccurrences(input);
    expect(resolutions).toBe(2);
    expect(occurrenceMemo.size).toBe(0);
  });
});

function scheduleInput({ checkpoint, occurrenceMemo, taskVersion = "version-one", timeZone = "UTC", window: requestedWindow = defaultMemoizationWindow(), preferenceResolver = async () => ({ ok: true, value: "09:00" }) }) {
  return {
    task: { taskVersion, spec: { id: "task", checkpoints: [checkpoint] } },
    participant: alice,
    timeZone,
    window: requestedWindow,
    occurrenceMemo,
    preferenceResolver,
    pluginTimeoutMs: 1_000,
    logger: Object.freeze({ debug() {} }),
  };
}

function defaultMemoizationWindow() {
  return { from: new Date("2026-09-22T08:59:00.000Z"), to: new Date(NINE) };
}

describe("preference checkpoints", () => {
  const task = participantTask({ checkpoints: [{ id: "wake", preference: "wakeupTime", offsetMinutes: 15 }] });
  test("resolved times schedule decisions; failures are counted, not fatal", async () => {
    const requests = [];
    const resolver = async (participant, request, localDate) => {
      requests.push({ participantId: participant.id, request, localDate });
      if (participant.id === "bad") return { ok: false, error: { code: "no-wake-time", message: "unset" } };
      if (participant.id === "junk") return { ok: true, value: "7am" };
      if (participant.id === "boom") throw new Error("resolver crashed");
      return { ok: true, value: "08:45" };
    };
    const people = ["alice", "bad", "junk", "boom"].map((id) => ({ id, timeZone: "UTC" }));
    const { engine, store } = engineWith({ participants: people, tasks: [task], preferenceResolver: resolver });
    const summary = await engine.tick(NINE);
    expect(summary.counts).toMatchObject({ completed: 1, preferenceUnresolved: 3 });
    expect(store.decisionLog.records()[0]).toMatchObject({ participantId: "alice", scheduledAt: NINE.toISOString() });
    expect(requests[0]).toEqual({ participantId: "alice", request: { taskId: "walk-prompt", checkpointId: "wake", preference: "wakeupTime" }, localDate: "2026-09-22" });
  });

  test("an unresolved preference logs a bounded code and message and drops the resolver's other fields", async () => {
    const resolver = async (participant) => {
      if (participant.id === "huge") return { ok: false, error: { code: "c".repeat(500), message: "m".repeat(200_000), stack: "at resolver", extra: { secret: 1 } } };
      return { ok: true, value: "7am" };
    };
    const people = ["huge", "junk"].map((id) => ({ id, timeZone: "UTC" }));
    const { engine, events } = engineWith({ participants: people, tasks: [task], preferenceResolver: resolver });
    await engine.tick(NINE);
    const errors = events.filter(({ event }) => event === "preference-unresolved").map(({ fields }) => fields.error);
    expect(errors).toStrictEqual([
      { code: `${"c".repeat(MAX_ERROR_CODE_LENGTH - 1)}…`, message: `${"m".repeat(MAX_ERROR_MESSAGE_LENGTH - 1)}…` },
      { code: "invalid-preference-result" },
    ]);
  });

  test("an unreadable resolver error is counted as unresolved without failing the tick", async () => {
    const resolver = async (participant) => {
      if (participant.id === "value") return { ok: true, get value() { throw new Error("x"); } };
      if (participant.id === "codeflip") return { ok: false, error: { get code() { codeReads += 1; return codeReads === 1 ? "first" : "second"; }, message: "m" } };
      if (participant.id === "shifting") return { ok: true, get value() { shiftingReads += 1; if (shiftingReads > 1) throw new Error("read again"); return "08:45"; } };
      if (participant.id === "getter") return { ok: false, error: { get code() { throw new Error("x"); } } };
      if (participant.id === "tostring") return { ok: false, error: { code: "x", message: { toString() { throw new Error("x"); } } } };
      return { ok: true, value: "08:45" };
    };
    let shiftingReads = 0;
    let codeReads = 0;
    const people = ["getter", "tostring", "value", "codeflip", "shifting", "alice"].map((id) => ({ id, timeZone: "UTC" }));
    const { engine, events } = engineWith({ participants: people, tasks: [task], preferenceResolver: resolver });
    expect((await engine.tick(NINE)).counts).toMatchObject({ preferenceUnresolved: 4, completed: 2 });
    expect(shiftingReads).toBe(1);
    expect(codeReads).toBe(1);
    const errors = events.filter(({ event }) => event === "preference-unresolved").map(({ fields }) => fields.error);
    expect(errors).toStrictEqual([
      { code: "invalid-preference-result" },
      { code: "invalid-preference-result" },
      { code: "invalid-preference-result" },
      { code: "first", message: "m" },
    ]);
  });
});

describe("plugins", () => {
  test("condition evidence and action delivery are passed and capped; context is complete", async () => {
    const contexts = [];
    const big = "x".repeat(9000);
    const condition = { type: "big", evaluate: async (_p, ctx) => { contexts.push(ctx); return { ok: true, met: true, evidence: { big } }; } };
    const action = { type: "record", execute: async () => ({ ok: true, delivery: { big } }) };
    const task = participantTask({ precondition: { condition: { type: "big", threshold: 3 } } });
    const { engine, store } = engineWith({ tasks: [task], conditions: [condition], actions: [action] });
    await engine.tick(NINE);
    const [record] = store.decisionLog.records();
    expect(record.availability.conditions[0].evidence).toEqual({ truncated: true, sizeBytes: 9010 });
    expect(record.result.delivery).toEqual({ truncated: true, sizeBytes: 9010 });
    expect(Object.keys(contexts[0]).sort()).toEqual(["checkpointId", "decisionId", "logger", "participant", "scheduledAt", "signal", "taskId", "timeZone"]);
    expect(contexts[0].timeZone).toBe("UTC");
  });

  test("an unserializable delivery is stored with the serializer's reason", async () => {
    const delivery = { list: [] };
    delivery.list.push(delivery);
    const action = { type: "record", execute: async () => ({ ok: true, delivery }) };
    const { engine, store } = engineWith({ actions: [action] });
    await engine.tick(NINE);
    const [record] = store.decisionLog.records();
    expect(record.state).toBe("completed");
    expect(record.result.delivery).toEqual({ unserializable: true, reason: "Converting circular structure to JSON" });
  });

  test("a delivery whose toJSON throws an unreadable error still completes", async () => {
    const action = { type: "record", execute: async () => ({ ok: true, delivery: { toJSON: () => { throw new UnreadableMessageError(); } } }) };
    const { engine, store } = engineWith({ actions: [action] });
    expect((await engine.tick(NINE)).counts.completed).toBe(1);
    const [record] = store.decisionLog.records();
    expect(record.state).toBe("completed");
    expect(record.result.delivery).toEqual({ unserializable: true, reason: "[unprintable object]" });
  });

  test.each([
    ["a message whose toString throws", { ok: false, error: { code: "x", message: { toString() { throw new Error("boom"); } } } }],
    ["an error getter that throws", { ok: false, get error() { throw new Error("boom"); } }],
    ["an error code getter that throws", { ok: false, error: { get code() { throw new Error("boom"); } } }],
    ["an ok getter that throws", { get ok() { throw new Error("boom"); } }],
  ])("an action result with %s fails that decision, and the tick goes on", async (_label, result) => {
    const people = [{ id: "a", timeZone: "UTC" }, { id: "b", timeZone: "UTC" }];
    let first = true;
    const action = { type: "record", execute: async () => { if (first) { first = false; return result; } return { ok: true }; } };
    const { engine, store } = engineWith({ participants: people, actions: [action] });
    expect((await engine.tick(NINE)).counts).toMatchObject({ failed: 1, completed: 1 });
    const failed = store.decisionLog.records().find(({ state }) => state === "failed");
    expect(failed.error).toEqual({ code: "invalid-action-result", message: "action returned an ActionResult that could not be read" });
  });

  test("an action that succeeds with a delivery getter that throws completes, with the delivery marked unserializable", async () => {
    const action = { type: "record", execute: async () => ({ ok: true, get delivery() { throw new Error("lazy delivery"); } }) };
    const { engine, store } = engineWith({ actions: [action] });
    expect((await engine.tick(NINE)).counts).toMatchObject({ completed: 1 });
    expect(store.decisionLog.records()[0].result.delivery).toEqual({ unserializable: true, reason: "lazy delivery" });
  });

  test("a condition that is met with an evidence getter that throws stays met, with the evidence marked unserializable", async () => {
    const condition = { type: "check", evaluate: async () => ({ ok: true, met: true, get evidence() { throw new Error("lazy evidence"); } }) };
    const task = participantTask({ precondition: { condition: { type: "check" } } });
    const { engine, store } = engineWith({ tasks: [task], conditions: [condition] });
    expect((await engine.tick(NINE)).counts).toMatchObject({ completed: 1 });
    expect(store.decisionLog.records()[0].availability.conditions).toEqual([
      { path: "root", type: "check", ok: true, met: true, evidence: { unserializable: true, reason: "lazy evidence" } },
    ]);
  });

  test("an action's error code is read once, so the recorded code is the one that was checked", async () => {
    let reads = 0;
    const action = { type: "record", execute: async () => ({ ok: false, error: { get code() { reads += 1; return reads === 1 ? "first" : "second"; }, message: "m" } }) };
    const { engine, store } = engineWith({ actions: [action] });
    await engine.tick(NINE);
    expect(store.decisionLog.records()[0]).toMatchObject({ state: "failed", error: { code: "first", message: "m" } });
    expect(reads).toBe(1);
  });

  test("a condition's met is read once, so a getter cannot pass the check and then change", async () => {
    let reads = 0;
    const condition = { type: "check", evaluate: async () => ({ ok: true, get met() { reads += 1; return reads === 1 ? true : "yes"; } }) };
    const task = participantTask({ precondition: { condition: { type: "check" } } });
    const { engine, store } = engineWith({ tasks: [task], conditions: [condition] });
    expect((await engine.tick(NINE)).counts).toMatchObject({ completed: 1 });
    expect(store.decisionLog.records()[0].availability.conditions[0]).toMatchObject({ ok: true, met: true });
    expect(reads).toBe(1);
  });

  test.each([
    ["a message whose toString throws", { ok: false, error: { code: "x", message: { toString() { throw new Error("boom"); } } } }, "could not be read"],
    ["an ok getter that throws", { get ok() { throw new Error("boom"); } }, "could not be read"],
    ["a met getter that throws", { ok: true, get met() { throw new Error("boom"); } }, "could not be read"],
    ["an error code getter that throws", { ok: false, error: { get code() { throw new Error("boom"); } } }, "could not be read"],
    ["an ok that is not a boolean", { ok: "yes", met: true, error: { code: "x", message: "m" } }, "malformed"],
    ["no error", { ok: false }, "malformed"],
  ])("a condition result with %s makes that decision unavailable, and the tick goes on", async (_label, result, messagePart) => {
    const people = [{ id: "a", timeZone: "UTC" }, { id: "b", timeZone: "UTC" }];
    let first = true;
    const condition = { type: "check", evaluate: async () => { if (first) { first = false; return result; } return { ok: true, met: true }; } };
    const task = participantTask({ precondition: { condition: { type: "check" } } });
    const { engine, store } = engineWith({ participants: people, tasks: [task], conditions: [condition] });
    expect((await engine.tick(NINE)).counts).toMatchObject({ unavailable: 1, completed: 1 });
    const unavailable = store.decisionLog.records().find(({ state }) => state === "unavailable");
    expect(unavailable.availability).toMatchObject({ reasons: ["condition-error"], conditions: [{ ok: false, error: { code: "invalid-condition-result", message: expect.stringContaining(messagePart) } }] });
  });

  test("a hanging action times out, is aborted, and records failed", async () => {
    let aborted = false;
    const hang = { type: "record", execute: (_p, ctx) => new Promise(() => ctx.signal.addEventListener("abort", () => { aborted = true; })) };
    const { engine, store } = engineWith({ actions: [hang], options: { pluginTimeoutMs: 20 } });
    await engine.tick(NINE);
    expect(store.decisionLog.records()[0]).toMatchObject({ state: "failed", error: { code: "plugin-timeout" } });
    expect(aborted).toBe(true);
  });

  test("malformed action results fail the decision", async () => {
    const weird = { type: "record", execute: async () => "sent!" };
    const { engine, store } = engineWith({ actions: [weird] });
    await engine.tick(NINE);
    expect(store.decisionLog.records()[0].error.code).toBe("invalid-action-result");
  });

  test("helpers: normalizeActionResult, capPayload, invokeIsolated", async () => {
    expect(normalizeActionResult({ ok: true })).toEqual({ ok: true });
    expect(normalizeActionResult({ ok: false, error: { code: "c" } })).toEqual({ ok: false, error: { code: "c", message: "" } });
    const circular = {};
    circular.self = circular;
    expect(capPayload(circular)).toEqual({ unserializable: true, reason: "Converting circular structure to JSON" });
    expect(capPayload(undefined)).toBeUndefined();
    expect(capPayload(() => "f")).toBeUndefined();
    expect(capPayload(Symbol("s"))).toBeUndefined();
    expect(capPayload({ toJSON: () => undefined })).toBeUndefined();
    expect(capPayload(10n)).toEqual({ unserializable: true, reason: "Do not know how to serialize a BigInt" });
    expect(capPayload({ toJSON: () => { throw new Error(`first line ${"y".repeat(2000)}\nsecond line`); } }).reason).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
    expect(capPayload({ toJSON: () => { throw new Error("bad\nquoted path"); } })).toEqual({ unserializable: true, reason: "bad" });
    expect(capPayload({ toJSON: () => { throw Object.create(null); } })).toEqual({ unserializable: true, reason: "[unprintable object]" });
    expect(capPayload({ text: "x".repeat(9000) })).toEqual({ truncated: true, sizeBytes: 9011 });
    const original = { list: [1, { deep: true }] };
    const capped = capPayload(original);
    expect(capped).toEqual(original);
    expect(capped).not.toBe(original);
    expect(capped.list[1]).not.toBe(original.list[1]);
    expect(await invokeIsolated(() => { throw "plain"; }, 50)).toEqual({ ok: false, error: { code: "plugin-threw", message: "plain" } });
  });
});

describe("time-window condition", () => {
  const evaluate = (params, participant = { id: "a", timeZone: "UTC", activateAt: "2026-09-15T13:00:00.000Z" }) =>
    timeWindowCondition.evaluate(params, { scheduledAt: NINE, timeZone: "America/Detroit", participant });

  test("day 7 to day 14 after activation, in the decision's zone", async () => {
    const params = { start: { reference: "activateAt", startOf: "day", offset: { days: 7 } }, end: { reference: "activateAt", startOf: "day", offset: { days: 14 } } };
    const result = await evaluate(params);
    expect(result).toMatchObject({ ok: true, met: true, evidence: { start: "2026-09-22T04:00:00.000Z", end: "2026-09-29T04:00:00.000Z" } });
    expect((await evaluate(params, { id: "a", timeZone: "UTC", activateAt: new Date("2026-09-01T00:00:00Z") })).met).toBe(false);
  });

  test("inclusive end by default, exclusive when asked", async () => {
    const endAtNow = { start: { reference: "scheduledAt", offset: { hours: -1 } }, end: { reference: "scheduledAt" } };
    expect((await evaluate(endAtNow)).met).toBe(true);
    expect((await evaluate({ ...endAtNow, inclusive: false })).met).toBe(false);
  });

  test("a missing or invalid reference is a condition error", async () => {
    const params = { start: { reference: "activateAt" }, end: { reference: "scheduledAt" } };
    expect((await evaluate(params, { id: "a", timeZone: "UTC" })).error.code).toBe("time-window-reference-missing");
    expect((await evaluate(params, { id: "a", timeZone: "UTC", activateAt: 5 })).ok).toBe(false);
    expect((await evaluate(params, { id: "a", timeZone: "UTC", activateAt: "not a date" })).ok).toBe(false);
  });

  test.each([
    [{ start: { reference: "scheduledAt" }, end: { reference: "scheduledAt" }, extra: 1 }],
    [{ start: { reference: "scheduledAt" }, end: { reference: "scheduledAt" }, inclusive: "yes" }],
    [{ start: null, end: { reference: "scheduledAt" } }],
    [{ start: { reference: "scheduledAt", when: 1 }, end: { reference: "scheduledAt" } }],
    [{ start: { reference: "a..b" }, end: { reference: "scheduledAt" } }],
    [{ start: { reference: "scheduledAt", startOf: "year" }, end: { reference: "scheduledAt" } }],
    [{ start: { reference: "scheduledAt", offset: [] }, end: { reference: "scheduledAt" } }],
    [{ start: { reference: "scheduledAt", offset: {} }, end: { reference: "scheduledAt" } }],
    [{ start: { reference: "scheduledAt", offset: { weeks: 1 } }, end: { reference: "scheduledAt" } }],
    [{ start: { reference: "scheduledAt", offset: { days: 1.5 } }, end: { reference: "scheduledAt" } }],
  ])("validate rejects %j", (params) => {
    expect(timeWindowCondition.validate(params).ok).toBe(false);
  });

  test("validate accepts a full definition", () => {
    const params = { start: { reference: "profile.activateAt", startOf: "week", offset: { days: 1, hours: 2 } }, end: { reference: "scheduledAt" }, inclusive: true };
    expect(timeWindowCondition.validate(params).ok).toBe(true);
  });
});

describe("start / stop", () => {
  afterEach(() => jest.useRealTimers());

  test("start ticks at each minute boundary until stopped", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    const { engine, calls } = engineWith({ clock: { now: () => new Date() } });
    engine.start();
    engine.start();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);
    await engine.stop();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(1);
  });

  test("a timer that fires before the clock reaches the boundary ticks at the boundary", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let clockLagMs = 0;
    const store = createMemoryStore({ participants: [alice] });
    // A tasks port that takes timer time keeps the tick in flight past a 1 ms follow-up timer.
    const tasks = { listActive: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return [participantTask()]; } };
    const calls = [];
    const capture = captureLogger();
    const engine = createTimeEngine({
      storage: store,
      tasks,
      actions: [recordingAction(calls)],
      clock: { now: () => new Date(Date.now() - clockLagMs) },
      logger: capture.logger,
    });
    engine.start();
    clockLagMs = 1;
    await jest.advanceTimersByTimeAsync(30_010);
    expect(calls).toHaveLength(1);
    const [record] = store.decisionLog.records();
    expect(record).toMatchObject({ scheduledAt: "2026-09-22T09:00:00.000Z", evaluatedAt: "2026-09-22T09:00:00.000Z", latenessMs: 0 });
    expect(capture.names()).not.toContain("tick-skipped-in-flight");
    await jest.advanceTimersByTimeAsync(60_000);
    const windows = capture.events.filter(({ event }) => event === "tick-completed").map(({ fields }) => fields.window);
    expect(windows.at(-1)).toEqual({ from: "2026-09-22T09:00:00.000Z", to: "2026-09-22T09:01:00.000Z" });
    expect(capture.names()).not.toContain("tick-skipped-in-flight");
    await engine.stop();
  });

  test("a clock stepped back a few seconds during a slow tick still ticks at the boundary", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let clockOffsetMs = 0;
    const store = createMemoryStore({ participants: [alice] });
    // A tick that outlasts the step-back would still be in flight when the clock reaches 09:00.
    const tasks = { listActive: async () => { await new Promise((resolve) => setTimeout(resolve, 10_000)); return [participantTask()]; } };
    const capture = captureLogger();
    const engine = createTimeEngine({
      storage: store,
      tasks,
      actions: [recordingAction()],
      clock: { now: () => new Date(Date.now() + clockOffsetMs) },
      logger: capture.logger,
    });
    engine.start();
    await jest.advanceTimersByTimeAsync(29_000);
    clockOffsetMs = -5_000;
    await jest.advanceTimersByTimeAsync(90_000);
    const [record] = store.decisionLog.records();
    expect(record).toMatchObject({ scheduledAt: "2026-09-22T09:00:00.000Z", evaluatedAt: "2026-09-22T09:00:00.000Z", latenessMs: 0 });
    expect(capture.names()).not.toContain("tick-skipped-in-flight");
    await engine.stop();
  });

  test("a wall clock that runs slower than the timers still ticks at every minute boundary", async () => {
    const startMs = new Date("2026-09-22T08:59:30.000Z").getTime();
    jest.useFakeTimers({ now: startMs });
    // 500 ppm slow: each timer fires about 30 ms before clock.now() reaches its boundary.
    const { engine, events } = engineWith({ clock: { now: () => new Date(startMs + (Date.now() - startMs) * 0.9995) } });
    engine.start();
    await jest.advanceTimersByTimeAsync(60 * 60_000);
    const nows = tickTimes(events);
    expect(nows).toHaveLength(60);
    expect(nows.filter((now) => !now.endsWith(":00.000Z"))).toEqual([]);
    await engine.stop();
  });

  test("a late timer ticks at the current time and the next tick is at the following boundary", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let clockLeadMs = 0;
    const { engine, events } = engineWith({ clock: { now: () => new Date(Date.now() + clockLeadMs) } });
    engine.start();
    clockLeadMs = 250;
    await jest.advanceTimersByTimeAsync(30_000);
    clockLeadMs = 0;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(tickTimes(events)).toEqual(["2026-09-22T09:00:00.250Z", "2026-09-22T09:01:00.000Z"]);
    await engine.stop();
  });

  test("a clock stepped back an hour is trusted, so nothing is sent early", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let clockOffsetMs = 0;
    const { engine, store, events } = engineWith({ clock: { now: () => new Date(Date.now() + clockOffsetMs) } });
    engine.start();
    clockOffsetMs = -3_600_000;
    await jest.advanceTimersByTimeAsync(30_000);
    expect(store.decisionLog.records()).toEqual([]);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(tickTimes(events)).toEqual(["2026-09-22T08:01:00.000Z", "2026-09-22T08:02:00.000Z"]);
    await engine.stop();
  });

  test("start with an invalid clock reading retries a minute later", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let clockValid = false;
    const { engine, events, names } = engineWith({ clock: { now: () => (clockValid ? new Date() : new Date(Number.NaN)) } });
    engine.start();
    clockValid = true;
    await jest.advanceTimersByTimeAsync(90_000);
    expect(names()).not.toContain("tick-crashed");
    expect(tickTimes(events)).toEqual(["2026-09-22T09:00:30.000Z", "2026-09-22T09:01:00.000Z"]);
    await engine.stop();
  });

  test.each([
    ["throws", () => { throw new Error("ntp down"); }, "ntp down"],
    ["returns a number", () => Date.now(), "tick: now must be a valid Date"],
    ["returns an invalid Date", () => new Date(Number.NaN), "tick: now must be a valid Date"],
  ])("a clock that %s at one boundary crashes that tick and the timer recovers at the next minute", async (_label, badNow, message) => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let clockBroken = false;
    const { engine, events } = engineWith({ clock: { now: () => (clockBroken ? badNow() : new Date()) } });
    engine.start();
    clockBroken = true;
    await jest.advanceTimersByTimeAsync(30_000);
    clockBroken = false;
    await jest.advanceTimersByTimeAsync(120_000);
    const crashes = events.filter(({ event }) => event === "tick-crashed");
    expect(crashes).toHaveLength(1);
    expect(crashes[0].fields.error.message).toContain(message);
    expect(tickTimes(events)).toEqual(["2026-09-22T09:01:00.000Z", "2026-09-22T09:02:00.000Z"]);
    await engine.stop();
  });

  test("a Date-like clock reading is retried once a minute, not every millisecond", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    const { engine, names } = engineWith({ clock: { now: () => ({ getTime: () => Infinity }) } });
    engine.start();
    await jest.advanceTimersByTimeAsync(150_000);
    expect(names().filter((name) => name === "tick-crashed")).toHaveLength(2);
    await engine.stop();
  });

  test("start with a clock that throws fails, and a later start runs the timer", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let clockBroken = true;
    const { engine, events } = engineWith({ clock: { now: () => { if (clockBroken) throw new Error("ntp down"); return new Date(); } } });
    expect(() => engine.start()).toThrow("ntp down");
    clockBroken = false;
    engine.start();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(tickTimes(events)).toEqual(["2026-09-22T09:00:00.000Z"]);
    await engine.stop();
  });

  test("a logger that throws while reporting a crashed tick leaves no unhandled rejection", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:59.000Z"), doNotFake: ["setImmediate"] });
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const infos = [];
      const logger = { debug() {}, info: (event, fields) => infos.push({ event, fields }), warn() { throw new Error("sink down"); }, error() { throw new Error("sink down"); } };
      let crash = true;
      const { participants } = createMemoryStore({ participants: [alice] });
      const decisionLog = { claim: async () => ({ claimed: true }), complete: async () => ({ applied: true }), fail: async () => ({ applied: true }) };
      const tasks = [participantTask({ checkpoints: [{ id: "every-minute", cron: "* * * * *" }], outcomes: [{ id: "a", probability: 0.5, action: null }, { id: "b", probability: 0.5, action: null }] })];
      // An out-of-range draw makes randomize throw: a bug inside tick, which tick-crashed reports.
      const engine = createTimeEngine({ participants, decisionLog, tasks, random: () => (crash ? 5 : 0.1), clock: { now: () => new Date() }, logger });
      engine.start();
      await jest.advanceTimersByTimeAsync(1_000);
      // A rejection nobody handles is reported after the current macrotask.
      await new Promise((resolve) => setImmediate(resolve));
      crash = false;
      await jest.advanceTimersByTimeAsync(60_000);
      expect(infos.map(({ event }) => event)).toEqual(["tick-completed"]);
      expect(unhandled).toEqual([]);
      await engine.stop();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a logger that throws cannot turn a skipped tick into a rejection", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = { type: "record", execute: async () => { await gate; return { ok: true }; } };
    const throwingWarn = { ...captureLogger().logger, warn() { throw new Error("sink down"); } };
    const { engine } = engineWith({ actions: [slow], logger: throwingWarn });
    const pending = engine.tick(NINE);
    await expect(engine.tick(new Date("2026-09-22T09:01:00.000Z"))).resolves.toEqual({ skipped: "in-flight" });
    release();
    await pending;
  });

  test("a crashing tick is logged and the loop continues", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:59.000Z") });
    const { participants } = createMemoryStore({ participants: [alice] });
    const capture = captureLogger();
    const decisionLog = { claim: async () => ({ claimed: true }), complete: async () => ({ applied: true }), fail: async () => ({ applied: true }) };
    const tasks = [participantTask({ outcomes: [{ id: "a", probability: 0.5, action: null }, { id: "b", probability: 0.5, action: null }] })];
    const engine = createTimeEngine({ participants, decisionLog, tasks, random: () => 5, clock: { now: () => new Date() }, logger: capture.logger });
    engine.start();
    await jest.advanceTimersByTimeAsync(61_000);
    expect(capture.names().filter((name) => name === "tick-crashed")).toHaveLength(2);
    await engine.stop();
  });

  test("stop waits for an in-flight tick", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = { type: "record", execute: async () => { await gate; return { ok: true }; } };
    const { engine, store } = engineWith({ actions: [slow] });
    const pending = engine.tick(NINE);
    let stopSettled = false;
    const stopped = engine.stop().then(() => { stopSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopSettled).toBe(false);
    release();
    await stopped;
    expect(store.decisionLog.records()[0].state).toBe("completed");
    await pending;
  });

  test("stop during a timer-started tick cancels the next minute's tick", async () => {
    jest.useFakeTimers({ now: new Date("2026-09-22T08:59:30.000Z") });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let actionCalls = 0;
    const gated = { type: "record", execute: async () => { actionCalls += 1; await gate; return { ok: true }; } };
    // A 09:01 occurrence gives a tick after stop() something to send.
    const task = participantTask({ checkpoints: [{ id: "morning", time: "09:00" }, { id: "next", time: "09:01" }] });
    const { engine } = engineWith({ tasks: [task], actions: [gated], clock: { now: () => new Date() } });
    engine.start();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(actionCalls).toBe(1);
    const stopped = engine.stop();
    release();
    await stopped;
    await jest.advanceTimersByTimeAsync(120_000);
    expect(actionCalls).toBe(1);
  });
});

describe("small engine helpers", () => {
  test("mapWithConcurrency preserves order and validates concurrency", async () => {
    expect(await mapWithConcurrency([3, 1, 2], 2, async (n) => n * 2)).toEqual([6, 2, 4]);
    expect(await mapWithConcurrency([], 4, async (n) => n)).toEqual([]);
    await expect(mapWithConcurrency([1], 0, async (n) => n)).rejects.toThrow(TypeError);
  });

  test("tallyOutcomes rejects unknown outcomes", () => {
    expect(tallyOutcomes(["completed", "completed"]).completed).toBe(2);
    expect(() => tallyOutcomes(["exploded"])).toThrow(TypeError);
  });

  test("bindLogger survives a throwing sink; describeError handles codes and non-errors", () => {
    const throwing = { debug() { throw new Error("sink down"); }, info() {}, warn() {}, error() {} };
    expect(() => bindLogger(throwing, { tickId: "t" }).debug("event")).not.toThrow();
    const coded = Object.assign(new Error("m"), { code: "E_CODE" });
    expect(describeError(coded)).toMatchObject({ code: "E_CODE", message: "m" });
    const stackless = new Error("s");
    stackless.stack = undefined;
    expect(describeError(stackless)).toEqual({ code: "unexpected-error", message: "s" });
    expect(describeError(42, "fallback")).toEqual({ code: "fallback", message: "42" });
    expect(describeError(Object.create(null))).toEqual({ code: "unexpected-error", message: "[unprintable object]" });
    expect(describeError(Object.assign(new Error("m"), { message: 42 }))).toMatchObject({ message: "42" });
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(describeError(new UnreadableMessageError())).toEqual({ code: "unexpected-error", message: "[unprintable object]" });
    expect(describeError(revoked)).toEqual({ code: "unexpected-error", message: "[unprintable object]" });
    const long = Object.assign(new Error("m".repeat(5_000)), { code: "c".repeat(500) });
    const bounded = describeError(long);
    expect([bounded.code.length, bounded.message.length]).toEqual([MAX_ERROR_CODE_LENGTH, MAX_ERROR_MESSAGE_LENGTH]);
    expect(bounded.stack).toHaveLength(MAX_ERROR_STACK_LENGTH);
    expect(describeError("s".repeat(5_000)).message).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
  });
});

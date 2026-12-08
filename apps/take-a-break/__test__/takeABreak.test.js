import { expect, test } from "@jest/globals";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTakeABreakTick } from "../engine.js";

const APP_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "..");

function promiseNotifier() {
  const shown = [];
  return { shown, notifier: { notify: async (options) => { shown.push(options); return "shown"; } } };
}

// Each case uses a fresh engine, so only the default five-minute catch-up window is evaluated.
test.each([
  ["a Detroit weekday half hour", "2026-09-22T14:30:00.000Z", 1],
  ["a Detroit weekday quarter hour", "2026-09-22T14:15:00.000Z", 0],
  ["Friday 20:30 in Detroit, already Saturday in UTC", "2026-09-26T00:30:00.000Z", 1],
  ["a Detroit Saturday half hour", "2026-09-26T14:30:00.000Z", 0],
])("%s (%s) notifies %i time(s)", async (_label, instant, expected) => {
  const { shown, notifier } = promiseNotifier();
  const summary = await runTakeABreakTick(new Date(instant), { desktopNotifier: notifier });
  expect(summary.counts.completed).toBe(expected);
  expect(shown).toHaveLength(expected);
  if (expected > 0) expect(shown[0]).toMatchObject({ title: "TimeFit", message: expect.stringContaining("Take a break") });
});

test("a node-notifier-style notifier that calls back later completes the decision", async () => {
  const notifier = { notify(options, callback) { setTimeout(() => callback(null, "timeout"), 5); return this; } };
  const summary = await runTakeABreakTick(new Date("2026-09-22T14:30:00.000Z"), { desktopNotifier: notifier });
  expect(summary.counts).toMatchObject({ completed: 1, failed: 0 });
});

test("a notifier callback error is recorded as a failed decision", async () => {
  const notifier = { notify(options, callback) { setTimeout(() => callback(new Error("notifications disabled")), 5); return this; } };
  const summary = await runTakeABreakTick(new Date("2026-09-22T14:30:00.000Z"), { desktopNotifier: notifier });
  expect(summary.counts).toMatchObject({ completed: 0, failed: 1 });
});

// The engine's minute timer keeps the process alive, so a process still running after a
// moment has started the engine; one that exits right away scheduled nothing.
test.each([
  ["the app directory", APP_DIRECTORY],
  ["index.js", join(APP_DIRECTORY, "index.js")],
])("running %s starts the engine", async (_label, entry) => {
  const app = spawn(process.execPath, [entry], { stdio: "ignore" });
  const exitCode = await new Promise((resolve) => {
    const stillRunning = setTimeout(() => resolve("running"), 1_000);
    app.once("exit", (code) => {
      clearTimeout(stillRunning);
      resolve(code);
    });
  });
  app.kill();
  expect(exitCode).toBe("running");
});

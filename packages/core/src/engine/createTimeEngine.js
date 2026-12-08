import { resolveEngineConfig } from "./config.js";
import { describeError } from "./logging.js";
import { runTick } from "./tick.js";

const MILLISECONDS_PER_MINUTE = 60_000;
const EARLY_TIMER_TOLERANCE_MS = 1_000;

/**
 * Creates an engine instance. Configuration is validated up front; an unusable config throws
 * `EngineConfigError` listing every problem. Nothing is global: two engines never share state.
 * @param {import("../contracts.js").EngineConfig} config  see ADR 0002 / docs for fields
 * @returns {Readonly<import("../contracts.js").TimeEngine>}
 */
export function createTimeEngine(config) {
  const engine = resolveEngineConfig(config);
  let lastTick = null;
  let gapReportedUntil = null;
  let inFlightTick = null;
  let timer = null;
  let running = false;

  async function tick(now = engine.clock.now()) {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("tick: now must be a valid Date");
    if (inFlightTick !== null) {
      engine.logger.warn("tick-skipped-in-flight", { now: now.toISOString() });
      return Object.freeze({ skipped: "in-flight" });
    }
    const tickTime = new Date(now);
    inFlightTick = runTick(engine, lastTick, tickTime, gapReportedUntil)
      .then((result) => {
        if (result.advanceLastTick) lastTick = tickTime;
        gapReportedUntil = result.gapReportedUntil;
        return result.summary;
      })
      .finally(() => {
        inFlightTick = null;
      });
    return inFlightTick;
  }

  function start() {
    if (running) return;
    running = true;
    scheduleNextMinute(engine.clock.now().getTime());
  }

  async function stop() {
    running = false;
    clearTimeout(timer);
    timer = null;
    // Only waiting for completion here; a failing tick already rejected to its own caller.
    if (inFlightTick !== null) await inFlightTick.catch(() => undefined);
  }

  // Re-armed before each tick runs, so stop() during a tick clears the next timer too. The delay
  // counts from the clock reading, so an early firing does not carry into the next minute. A clock
  // that returned an invalid Date is read again a minute later, not in a 1 ms loop.
  function scheduleNextMinute(afterMs, nowMs = afterMs) {
    const boundaryMs = nextMinuteBoundary(afterMs);
    const delay = Number.isNaN(boundaryMs) ? MILLISECONDS_PER_MINUTE : boundaryMs - nowMs;
    timer = setTimeout(() => onMinuteBoundary(boundaryMs), delay);
  }

  async function onMinuteBoundary(boundaryMs) {
    const nowMs = engine.clock.now().getTime();
    const tickMs = minuteTickTime(boundaryMs, nowMs);
    scheduleNextMinute(tickMs, nowMs);
    try {
      await tick(new Date(tickMs));
    } catch (error) {
      // A bug inside tick must not kill the timer loop; the next minute tries again.
      engine.logger.error("tick-crashed", { error: describeError(error) });
    }
  }

  return Object.freeze({ tick, start, stop });
}

function nextMinuteBoundary(afterMs) {
  return (Math.floor(afterMs / MILLISECONDS_PER_MINUTE) + 1) * MILLISECONDS_PER_MINUTE;
}

// Timers run on a monotonic clock and can fire just before clock.now() reaches their boundary.
// Within the tolerance the tick runs at the boundary, so that minute's occurrences are in it. A
// clock further behind was stepped back, and is trusted so that nothing is sent early.
function minuteTickTime(boundaryMs, nowMs) {
  const earlyByMs = boundaryMs - nowMs;
  return earlyByMs > 0 && earlyByMs <= EARLY_TIMER_TOLERANCE_MS ? boundaryMs : nowMs;
}

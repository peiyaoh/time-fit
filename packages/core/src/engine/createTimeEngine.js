import { resolveEngineConfig } from "./config.js";
import { bindLogger, describeError } from "./logging.js";
import { runTick } from "./tick.js";

const MILLISECONDS_PER_MINUTE = 60_000;

/**
 * Creates an engine instance. Configuration is validated up front; an unusable config throws
 * `EngineConfigError` listing every problem. Two engines share no state either can change; the
 * only module-level cache maps frozen `participantIds` lists to lookup Sets.
 * @param {import("../contracts.js").EngineConfig} config  see ADR 0002 / docs for fields
 * @returns {Readonly<import("../contracts.js").TimeEngine>}
 */
export function createTimeEngine(config) {
  const engine = resolveEngineConfig(config);
  const logger = bindLogger(engine.logger, {});
  let lastTick = null;
  let gapReportedUntil = null;
  let inFlightTick = null;
  let timer = null;
  let running = false;

  async function tick(now = engine.clock.now()) {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError("tick: now must be a valid Date");
    if (inFlightTick !== null) {
      logger.warn("tick-skipped-in-flight", { now: now.toISOString() });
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
    // Read first: a clock that throws here fails start() without leaving it marked as running.
    const nowMs = clockReadingMs(engine.clock.now());
    running = true;
    scheduleNextMinute(nowMs);
  }

  async function stop() {
    running = false;
    clearTimeout(timer);
    timer = null;
    // Only waiting for completion here; a failing tick already rejected to its own caller.
    if (inFlightTick !== null) await inFlightTick.catch(() => undefined);
  }

  // Re-armed before each tick runs, so stop() during a tick clears the next timer too. A clock
  // that returned an invalid Date is read again a minute later, not in a 1 ms loop.
  function scheduleNextMinute(nowMs) {
    const boundaryMs = nextMinuteBoundary(nowMs);
    const delay = Number.isNaN(boundaryMs) ? MILLISECONDS_PER_MINUTE : boundaryMs - nowMs;
    timer = setTimeout(() => onMinuteBoundary(boundaryMs), delay);
  }

  async function onMinuteBoundary(boundaryMs) {
    let rearmed = false;
    try {
      const now = engine.clock.now();
      const nowMs = clockReadingMs(now);
      scheduleNextMinute(nowMs);
      rearmed = true;
      // Timers run on a monotonic clock, so one can fire before clock.now() reaches its boundary,
      // and a clock stepped back is further behind still. The timer set above waits for the clock
      // instead of ticking early.
      if (nowMs < boundaryMs) return;
      await tick(now);
    } catch (error) {
      // A bug inside tick, or a clock that throws or returns a non-Date, must not kill the timer
      // loop; the next minute tries again.
      if (!rearmed) scheduleNextMinute(Number.NaN);
      logger.error("tick-crashed", { error: describeError(error) });
    }
  }

  return Object.freeze({ tick, start, stop });
}

// An injected clock may return anything; a non-Date takes the invalid-reading path, so tick()
// reports it and the timer retries a minute later instead of every millisecond.
function clockReadingMs(now) {
  return now instanceof Date ? now.getTime() : Number.NaN;
}

function nextMinuteBoundary(afterMs) {
  return (Math.floor(afterMs / MILLISECONDS_PER_MINUTE) + 1) * MILLISECONDS_PER_MINUTE;
}

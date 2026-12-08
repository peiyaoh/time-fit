// Starts the reminders. The engine setup lives in engine.js so tests can import it without
// starting a timer.
import { createTakeABreakEngine } from "./engine.js";

createTakeABreakEngine().start();

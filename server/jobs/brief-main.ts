// Run-once entrypoint for a scheduled (cron) service: `npm run job:brief`.
// Runs one Morning Brief tick, closes the database pool and exits; non-zero
// when a due brief was not delivered or the run itself failed.
import { pool } from "../db";
import { storage } from "../storage";
import { briefTick } from "../morning-brief/scheduler";
import { getRuntimeBriefConfig } from "../morning-brief/recipients";
import { shouldRunNow } from "../morning-brief/schedule-logic";
import { runBriefJob } from "./brief";

(async () => {
  let exitCode = 0;
  try {
    const outcome = await runBriefJob({
      connect: () => pool.connect(),
      getConfig: getRuntimeBriefConfig,
      shouldRunNow,
      tick: (now) => briefTick(now),
      getBriefByDate: (dateStr) => storage.getRealBriefByDate(dateStr),
    });
    if (outcome === "incomplete") exitCode = 1;
  } catch (error) {
    console.error("Brief job failed:", error);
    exitCode = 1;
  } finally {
    await pool.end().catch(() => {});
  }
  process.exit(exitCode);
})();

// One switch for every timer the web process runs for itself: the startup feed
// fetch, the RSS and NewsAPI refresh intervals, the Morning Brief scheduler,
// hourly article retention and the session-store prune timer.
//
// Default is ON. Set IN_PROCESS_JOBS to "false" or "0" only once the scheduled
// job entrypoints (server/jobs/ingest-main.ts and server/jobs/brief-main.ts)
// run this work instead. With the flag off an idle web process makes no
// outbound network or database call on a timer, which is what lets the host
// put it to sleep.
export function inProcessJobsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.IN_PROCESS_JOBS?.trim().toLowerCase();
  return value !== "false" && value !== "0";
}

/** Runs `start` only when in-process jobs are enabled; reports whether it ran. */
export function startInProcessJob(start: () => void, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!inProcessJobsEnabled(env)) return false;
  start();
  return true;
}

// connect-pg-simple deletes expired sessions on a self-rearming timer (about
// every 15 minutes), which is a database call on an otherwise idle process.
// When jobs run elsewhere the ingest job prunes sessions instead.
export function sessionPruneOptions(env: NodeJS.ProcessEnv = process.env): { pruneSessionInterval?: false } {
  return inProcessJobsEnabled(env) ? {} : { pruneSessionInterval: false };
}

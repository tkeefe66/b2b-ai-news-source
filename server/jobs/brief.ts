// Core of the run-once Morning Brief job (entrypoint: ./brief-main.ts). It runs
// the same briefTick the in-process scheduler runs every five minutes, once.
//
// Safe to fire several times a day:
// - before the configured hour, on a weekend, or with the brief disabled,
//   briefTick returns without touching the briefs table;
// - once today's brief is sent, nextAction() is "done" and nothing is composed
//   or sent again (one scheduled brief per date: briefs_real_daily_uniq);
// - a failed compose or send is retried by the next firing, and the send
//   carries the provider idempotency key morning-brief/<id>.
// The cross-process lock below covers the one gap those leave: two job
// processes overlapping while a brief is still being composed.

const LOCK_NAMESPACE = 724302; // article retention uses 724301
const LOCK_KEY = 1;

interface LockClient {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
  release(destroy?: boolean): void;
}

export interface BriefJobDeps {
  connect(): Promise<LockClient>;
  getConfig(): Promise<{ enabled: boolean; hour: number; timeZone: string; disabledReason?: string }>;
  shouldRunNow(now: Date, cfg: { hour: number; timeZone: string }): { run: boolean; dateStr: string; reason: string };
  tick(now: Date): Promise<void>;
  getBriefByDate(dateStr: string): Promise<{ status: string; error?: string | null } | undefined>;
  log?(message: string): void;
}

export type BriefJobOutcome = "disabled" | "not-due" | "locked" | "sent" | "incomplete";

const DELIVERED = new Set(["sent", "sent_fallback"]);

/**
 * Returns "incomplete" when a brief was due but is not delivered after this
 * run (the entrypoint exits non-zero so the schedule's next firing, and the
 * operator, can see it). Every other outcome is a clean exit.
 */
export async function runBriefJob(deps: BriefJobDeps, now: Date = new Date()): Promise<BriefJobOutcome> {
  const log = deps.log ?? console.log;
  const cfg = await deps.getConfig();
  if (!cfg.enabled) {
    log(`Brief job: nothing to do, the brief is not configured (${cfg.disabledReason ?? "disabled"})`);
    return "disabled";
  }
  const due = deps.shouldRunNow(now, cfg);
  if (!due.run) {
    log(`Brief job: nothing to do for ${due.dateStr} (${due.reason})`);
    return "not-due";
  }

  const client = await deps.connect();
  let locked = false;
  let discardClient = false;
  try {
    const claim = await client.query("SELECT pg_try_advisory_lock($1, $2) AS acquired", [LOCK_NAMESPACE, LOCK_KEY]);
    locked = claim.rows[0].acquired === true;
    if (!locked) {
      log("Brief job: another brief run is in progress, skipped");
      return "locked";
    }
    await deps.tick(now);
    const brief = await deps.getBriefByDate(due.dateStr);
    if (brief && DELIVERED.has(brief.status)) {
      log(`Brief job: ${due.dateStr} is ${brief.status}`);
      return "sent";
    }
    console.error(`Brief job: ${due.dateStr} is not delivered (status ${brief?.status ?? "missing"}${brief?.error ? `: ${brief.error}` : ""}); the next scheduled run retries`);
    return "incomplete";
  } finally {
    if (locked) {
      try { await client.query("SELECT pg_advisory_unlock($1, $2)", [LOCK_NAMESPACE, LOCK_KEY]); }
      catch { discardClient = true; }
    }
    client.release(discardClient);
  }
}

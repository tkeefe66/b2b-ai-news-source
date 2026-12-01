// Core of the run-once ingest job (entrypoint: ./ingest-main.ts). It does what
// the web process does on timers when IN_PROCESS_JOBS is on: RSS refresh,
// NewsAPI on its own slower cadence, search indexing, article retention, and
// expired-session pruning. Dependencies are injected so the orchestration is
// testable without a database or the network.

export const NEWSAPI_INTERVAL_MS = 4 * 60 * 60 * 1000; // free tier: 100 requests/day
// The job is scheduled on the hour and never starts at exactly the same
// second, so allow a few minutes of slack; otherwise a run that starts 3h59m
// after the last claim would wait a fifth hour.
const NEWSAPI_CLAIM_SLACK_MS = 10 * 60 * 1000;
// Stored in article_seen_keys, the existing (key, timestamp) ledger, so the
// cadence needs no schema change. Real receipts are 64 hex characters, so this
// key cannot collide with one. If retention ever expires it (90 days without
// a run) the next run simply claims again.
export const NEWSAPI_CLAIM_KEY = "job:newsapi:last-run";

interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }>;
}

/**
 * Atomically claims the NewsAPI slot if the last claim is at least the
 * interval old (or absent). The timestamp is persisted, so the cadence
 * survives missed, late and overlapping runs. The slot is claimed before the
 * fetch: a failed fetch waits for the next slot instead of retrying hourly
 * against the request quota.
 */
export async function claimNewsApiRun(
  db: Queryable, now: Date = new Date(), intervalMs: number = NEWSAPI_INTERVAL_MS - NEWSAPI_CLAIM_SLACK_MS,
): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO article_seen_keys (key_hash, last_seen_at) VALUES ($1, $2::timestamp)
     ON CONFLICT (key_hash) DO UPDATE SET last_seen_at = excluded.last_seen_at
     WHERE article_seen_keys.last_seen_at <= $3::timestamp`,
    [NEWSAPI_CLAIM_KEY, now.toISOString(), new Date(now.getTime() - intervalMs).toISOString()],
  );
  return (result.rowCount ?? 0) > 0;
}

/** What connect-pg-simple's own timer does while IN_PROCESS_JOBS is on. */
export async function pruneExpiredSessions(db: Queryable): Promise<number> {
  const result = await db.query("DELETE FROM auth_sessions WHERE expire < now()");
  return result.rowCount ?? 0;
}

export interface IngestJobDeps {
  fetchFeeds(): Promise<{ total: number; errors: number; removed: string[] }>;
  claimNewsApi(): Promise<boolean>;
  fetchNewsApi(): Promise<{ total: number; errors: number }>;
  updateSearchVectors(): Promise<{ updated: number }>;
  runRetention(): Promise<unknown>;
  pruneSessions(): Promise<number>;
  log?(message: string): void;
}

export interface IngestJobResult {
  rss: number;
  newsApi: number | "skipped";
  indexed: number;
  sessionsPruned: number;
  failures: string[];
}

/**
 * Runs every step even when an earlier one fails (a broken feed fetch must not
 * stop retention), then reports all failures. The entrypoint exits non-zero
 * when `failures` is not empty.
 */
export async function runIngestJob(deps: IngestJobDeps): Promise<IngestJobResult> {
  const log = deps.log ?? console.log;
  const result: IngestJobResult = { rss: 0, newsApi: "skipped", indexed: 0, sessionsPruned: 0, failures: [] };
  const step = async (name: string, work: () => Promise<void>) => {
    try { await work(); }
    catch (error) {
      result.failures.push(name);
      console.error(`Ingest job: ${name} failed:`, error instanceof Error ? error.message : String(error));
    }
  };

  await step("rss", async () => {
    const rss = await deps.fetchFeeds();
    result.rss = rss.total;
    log(`Ingest job: ${rss.total} new articles from RSS`);
  });
  await step("newsapi", async () => {
    if (!(await deps.claimNewsApi())) { log("Ingest job: NewsAPI not due, skipped"); return; }
    const news = await deps.fetchNewsApi();
    result.newsApi = news.total;
    log(`Ingest job: ${news.total} new articles from NewsAPI (${news.errors} errors)`);
  });
  await step("search index", async () => {
    result.indexed = (await deps.updateSearchVectors()).updated;
  });
  await step("retention", async () => { await deps.runRetention(); });
  await step("session prune", async () => { result.sessionsPruned = await deps.pruneSessions(); });

  log(`Ingest job: finished ${JSON.stringify(result)}`);
  return result;
}

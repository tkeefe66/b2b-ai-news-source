import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { claimNewsApiRun, NEWSAPI_CLAIM_KEY, pruneExpiredSessions, runIngestJob, type IngestJobDeps } from "./ingest";

function deps(overrides: Partial<IngestJobDeps> = {}): IngestJobDeps {
  return {
    fetchFeeds: vi.fn().mockResolvedValue({ total: 3, errors: 0, removed: [] }),
    claimNewsApi: vi.fn().mockResolvedValue(true),
    fetchNewsApi: vi.fn().mockResolvedValue({ total: 2, errors: 0 }),
    updateSearchVectors: vi.fn().mockResolvedValue({ updated: 5 }),
    runRetention: vi.fn().mockResolvedValue({}),
    pruneSessions: vi.fn().mockResolvedValue(1),
    log: vi.fn(),
    ...overrides,
  };
}

describe("runIngestJob", () => {
  it("runs every step in order and reports the totals", async () => {
    const order: string[] = [];
    const d = deps({
      fetchFeeds: vi.fn(async () => { order.push("rss"); return { total: 3, errors: 0, removed: [] }; }),
      fetchNewsApi: vi.fn(async () => { order.push("newsapi"); return { total: 2, errors: 0 }; }),
      updateSearchVectors: vi.fn(async () => { order.push("index"); return { updated: 5 }; }),
      runRetention: vi.fn(async () => { order.push("retention"); }),
      pruneSessions: vi.fn(async () => { order.push("sessions"); return 1; }),
    });
    expect(await runIngestJob(d)).toEqual({ rss: 3, newsApi: 2, indexed: 5, sessionsPruned: 1, failures: [] });
    expect(order).toEqual(["rss", "newsapi", "index", "retention", "sessions"]);
  });

  it("does not call NewsAPI when the slot is not due", async () => {
    // Mutation: calling NewsAPI on every hourly run spends 192 of the 100 daily requests.
    const d = deps({ claimNewsApi: vi.fn().mockResolvedValue(false) });
    const result = await runIngestJob(d);
    expect(d.fetchNewsApi).not.toHaveBeenCalled();
    expect(result.newsApi).toBe("skipped");
    expect(result.failures).toEqual([]);
  });

  it("keeps going after a failed step and names every failure", async () => {
    // Mutation: aborting on the first error lets one bad fetch stop retention and indexing.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps({
      fetchFeeds: vi.fn().mockRejectedValue(new Error("database unavailable")),
      claimNewsApi: vi.fn().mockRejectedValue(new Error("claim failed")),
    });
    const result = await runIngestJob(d);
    expect(result.failures).toEqual(["rss", "newsapi"]);
    expect(d.fetchNewsApi).not.toHaveBeenCalled();
    expect(d.updateSearchVectors).toHaveBeenCalledTimes(1);
    expect(d.runRetention).toHaveBeenCalledTimes(1);
    expect(d.pruneSessions).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });
});

describe("claimNewsApiRun query", () => {
  it("claims with a conditional upsert on the persisted marker", async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1 });
    const now = new Date("2026-12-01T12:00:00Z");
    expect(await claimNewsApiRun({ query }, now, 4 * 3600_000)).toBe(true);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("ON CONFLICT (key_hash) DO UPDATE");
    expect(sql).toContain("WHERE article_seen_keys.last_seen_at <=");
    expect(params).toEqual([NEWSAPI_CLAIM_KEY, "2026-12-01T12:00:00.000Z", "2026-12-01T08:00:00.000Z"]);
    query.mockResolvedValue({ rowCount: 0 });
    expect(await claimNewsApiRun({ query }, now)).toBe(false);
  });
});

// Run with TEST_DATABASE_URL pointing to a disposable PostgreSQL instance.
const connectionString = process.env.TEST_DATABASE_URL;
const namespace = `ingest_job_test_${process.pid}`;
const admin = connectionString ? new pg.Pool({ connectionString }) : undefined;
const pool = connectionString ? new pg.Pool({ connectionString, options: `-c search_path=${namespace} -c timezone=UTC` }) : undefined;

describe.skipIf(!connectionString)("ingest job helpers in PostgreSQL", () => {
  beforeAll(async () => {
    await admin!.query(`CREATE SCHEMA ${namespace}`);
    await pool!.query(`
      CREATE TABLE article_seen_keys (key_hash varchar(64) PRIMARY KEY, last_seen_at timestamp NOT NULL);
      CREATE TABLE auth_sessions (sid varchar PRIMARY KEY, sess json NOT NULL, expire timestamp(6) NOT NULL);
    `);
  });
  beforeEach(async () => { await pool!.query("TRUNCATE article_seen_keys, auth_sessions"); });
  afterAll(async () => {
    await pool!.end();
    await admin!.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin!.end();
  });

  it("claims NewsAPI once per interval, including after missed runs and under a race", async () => {
    // Mutation: an `hour % 4` rule skips NewsAPI for eight hours when the one matching run is missed.
    const at = (iso: string) => new Date(iso);
    const interval = 4 * 3600_000;
    expect(await claimNewsApiRun(pool!, at("2026-12-01T00:00:10Z"), interval)).toBe(true);
    expect(await claimNewsApiRun(pool!, at("2026-12-01T01:00:10Z"), interval)).toBe(false);
    expect(await claimNewsApiRun(pool!, at("2026-12-01T03:59:59Z"), interval)).toBe(false);
    // 04:00 and 05:00 runs were missed; 06:00 claims at once and restarts the clock.
    expect(await claimNewsApiRun(pool!, at("2026-12-01T06:00:10Z"), interval)).toBe(true);
    expect(await claimNewsApiRun(pool!, at("2026-12-01T09:00:10Z"), interval)).toBe(false);
    const race = await Promise.all(Array.from({ length: 4 }, () => claimNewsApiRun(pool!, at("2026-12-01T10:00:10Z"), interval)));
    expect(race.filter(Boolean)).toHaveLength(1);
    expect((await pool!.query("SELECT count(*)::int AS n FROM article_seen_keys")).rows[0].n).toBe(1);
  });

  it("with the default slack, an hourly schedule claims every fourth run", async () => {
    // Mutation: a strict four-hour comparison makes a run starting a second early wait a fifth hour.
    const claimed: number[] = [];
    for (let hour = 0; hour < 12; hour++) {
      // Each run starts a few seconds earlier or later than the last.
      const jitter = (hour % 3) * 7_000;
      if (await claimNewsApiRun(pool!, new Date(Date.UTC(2026, 11, 1, hour, 0, 20) - jitter))) claimed.push(hour);
    }
    expect(claimed).toEqual([0, 4, 8]);
  });

  it("prunes only expired sessions", async () => {
    await pool!.query(`INSERT INTO auth_sessions VALUES ('old', '{}', now() - interval '1 minute'), ('live', '{}', now() + interval '1 day')`);
    expect(await pruneExpiredSessions(pool!)).toBe(1);
    expect((await pool!.query("SELECT sid FROM auth_sessions")).rows).toEqual([{ sid: "live" }]);
  });
});

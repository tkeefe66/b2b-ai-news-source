// Run-once entrypoint for a scheduled (cron) service: `npm run job:ingest`.
// Does the work, closes the database pools and exits; non-zero on any failure.
import { pool } from "../db";
import { fetchAllFeeds } from "../rss";
import { fetchNewsAPIArticles } from "../newsapi";
import { updateSearchVectors, closeSearchPool } from "../embeddings";
import { runArticleRetention } from "../article-retention";
import { claimNewsApiRun, pruneExpiredSessions, runIngestJob } from "./ingest";

(async () => {
  let exitCode = 0;
  try {
    const result = await runIngestJob({
      fetchFeeds: fetchAllFeeds,
      claimNewsApi: () => claimNewsApiRun(pool),
      fetchNewsApi: fetchNewsAPIArticles,
      updateSearchVectors,
      runRetention: () => runArticleRetention(pool),
      pruneSessions: () => pruneExpiredSessions(pool),
    });
    if (result.failures.length) exitCode = 1;
  } catch (error) {
    console.error("Ingest job failed:", error);
    exitCode = 1;
  } finally {
    await Promise.allSettled([pool.end(), closeSearchPool()]);
  }
  process.exit(exitCode);
})();

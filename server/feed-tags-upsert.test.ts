import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "@shared/schema";

// Run with TEST_DATABASE_URL pointing to a disposable PostgreSQL instance.
// The test uses a private schema, never the application's public tables.
const connectionString = process.env.TEST_DATABASE_URL;
const namespace = `feed_tags_test_${process.pid}`;
const admin = connectionString ? new pg.Pool({ connectionString }) : undefined;
const pool = connectionString ? new pg.Pool({ connectionString, options: `-c search_path=${namespace} -c timezone=UTC` }) : undefined;
const state: { db: unknown } = { db: pool ? drizzle(pool, { schema }) : undefined };

// storage.ts binds to ./db at import; hand it whichever database the test selects.
vi.mock("./db", () => ({ pool: {}, get db() { return state.db; } }));
const { storage } = await import("./storage");

describe("upsertFeedTags without a database", () => {
  function fakeDb(existing: { name: string; status: string }[]) {
    const inserted: unknown[] = [];
    let selects = 0;
    const db = {
      select: () => ({ from: () => ({ where: async () => { selects++; return selects === 1 ? existing : [...existing, { name: "new-tag", status: "pending" }]; } }) }),
      insert: () => ({ values: (rows: unknown[]) => { inserted.push(...rows); return { onConflictDoNothing: async () => {} }; } }),
      update: () => { throw new Error("upsertFeedTags must not update"); },
    };
    return { db, inserted, selects: () => selects };
  }

  it("issues no write when every tag already exists", async () => {
    // Mutation: the old ON CONFLICT DO UPDATE no-op rewrote every tag row on every fetch.
    const fake = fakeDb([{ name: "ai", status: "approved" }, { name: "sponsored", status: "blocked" }]);
    state.db = fake.db;
    expect(await storage.upsertFeedTags([{ name: "ai", displayName: "AI" }, { name: "sponsored", displayName: "Sponsored" }]))
      .toEqual({ ai: "approved", sponsored: "blocked" });
    expect(fake.inserted).toEqual([]);
    expect(fake.selects()).toBe(1);
  });

  it("inserts only the missing tags and returns every status", async () => {
    const fake = fakeDb([{ name: "ai", status: "approved" }]);
    state.db = fake.db;
    expect(await storage.upsertFeedTags([{ name: "ai", displayName: "AI" }, { name: "new-tag", displayName: "New Tag" }]))
      .toEqual({ ai: "approved", "new-tag": "pending" });
    expect(fake.inserted).toEqual([{ name: "new-tag", displayName: "New Tag", articleCount: 0 }]);
  });

  it("returns nothing and touches nothing for an empty list", async () => {
    state.db = { select: () => { throw new Error("no query expected"); } };
    expect(await storage.upsertFeedTags([])).toEqual({});
  });
});

describe.skipIf(!connectionString)("upsertFeedTags in PostgreSQL", () => {
  beforeAll(async () => {
    await admin!.query(`CREATE SCHEMA ${namespace}`);
    await pool!.query(`CREATE TABLE feed_tags (
      id serial PRIMARY KEY, name text NOT NULL UNIQUE, display_name text NOT NULL,
      status text NOT NULL DEFAULT 'pending', article_count integer NOT NULL DEFAULT 0,
      created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at timestamp,
      ai_summary text, ai_suggestion text, ai_annotated_at timestamp)`);
  });
  beforeEach(async () => {
    state.db = drizzle(pool!, { schema });
    await pool!.query("TRUNCATE feed_tags RESTART IDENTITY");
  });
  afterAll(async () => {
    await pool!.end();
    await admin!.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin!.end();
  });

  it("registers new tags once, reports stored statuses and leaves existing rows unwritten", async () => {
    await pool!.query("INSERT INTO feed_tags(name, display_name, status, article_count) VALUES ('sponsored', 'Sponsored', 'blocked', 7)");
    const versions = async () => (await pool!.query("SELECT name, display_name, status, article_count, xmin::text AS version FROM feed_tags ORDER BY name")).rows;
    const tags = [{ name: "ai", displayName: "AI" }, { name: "sponsored", displayName: "SPONSORED" }];
    expect(await storage.upsertFeedTags(tags)).toEqual({ ai: "pending", sponsored: "blocked" });
    const first = await versions();
    expect(first.map(({ version, ...row }) => row)).toEqual([
      { name: "ai", display_name: "AI", status: "pending", article_count: 0 },
      { name: "sponsored", display_name: "Sponsored", status: "blocked", article_count: 7 },
    ]);
    // Second sighting: same answer, and no row version changes (xmin is stable).
    expect(await storage.upsertFeedTags(tags)).toEqual({ ai: "pending", sponsored: "blocked" });
    expect(await versions()).toEqual(first);
  });

  it("returns every status when concurrent fetches register the same new tag", async () => {
    const results = await Promise.all(Array.from({ length: 4 }, () => storage.upsertFeedTags([{ name: "race", displayName: "Race" }])));
    expect(results).toEqual(Array.from({ length: 4 }, () => ({ race: "pending" })));
    expect((await pool!.query("SELECT count(*)::int AS n FROM feed_tags")).rows[0].n).toBe(1);
  });
});

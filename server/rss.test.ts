import { describe, it, expect, vi, afterEach } from "vitest";

const query = vi.fn();
vi.mock("./db", () => ({ pool: { query: (...args: unknown[]) => query(...args) }, db: {} }));
vi.mock("./storage", () => ({ storage: {} }));

const { recordBlockedItem, checkAndRemoveFailingSources } = await import("./rss");

describe("recordBlockedItem", () => {
  // NOTE: reset runs in afterEach, not beforeEach — see task-2-report.md for why
  // (a beforeEach reset immediately preceding a rejected-mock test triggers a false
  // "unhandled error" failure in this Vitest version; afterEach avoids the same race
  // while providing identical test-to-test isolation).
  afterEach(() => query.mockReset());

  it("inserts the source, link, and tag", async () => {
    query.mockResolvedValue({ rows: [] });
    await recordBlockedItem(7, "https://example.com/post", "sponsored");

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("INSERT INTO source_blocked_items");
    expect(sql).toContain("ON CONFLICT");
    expect(params).toEqual([7, "https://example.com/post", "sponsored"]);
  });

  it("swallows database errors so instrumentation never breaks ingest", async () => {
    query.mockRejectedValue(new Error("connection reset"));
    await expect(recordBlockedItem(7, "https://example.com/post", "sponsored")).resolves.toBeUndefined();
  });
});

describe("checkAndRemoveFailingSources", () => {
  afterEach(() => query.mockReset());

  it("pauses a failing source instead of deleting it", async () => {
    // Mutation: DELETE FROM sources is refused by the articles foreign key, so the
    // dead feed stays active and is refetched on every cycle.
    query.mockResolvedValueOnce({ rows: [{ source_id: 4, name: "Dead Feed", failure_days: 3 }] });
    query.mockResolvedValue({ rows: [] });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await checkAndRemoveFailingSources()).toEqual(["Dead Feed"]);
    log.mockRestore();

    const statements = query.mock.calls.map(([sql]) => String(sql));
    expect(statements[0]).toContain("WHERE s.is_active");
    expect(statements[1]).toBe("UPDATE sources SET is_active = false WHERE id = $1");
    expect(query.mock.calls[1][1]).toEqual([4]);
    expect(statements[2]).toContain("DELETE FROM source_fetch_failures");
    expect(statements.some(sql => /DELETE\s+FROM\s+sources\b/i.test(sql))).toBe(false);
  });

  it("keeps pausing the remaining sources when one update fails", async () => {
    query.mockResolvedValueOnce({ rows: [
      { source_id: 4, name: "First", failure_days: 3 }, { source_id: 9, name: "Second", failure_days: 5 },
    ] });
    query.mockRejectedValueOnce(new Error("lock timeout"));
    query.mockResolvedValue({ rows: [] });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await checkAndRemoveFailingSources()).toEqual(["Second"]);
    log.mockRestore();
    errors.mockRestore();
  });
});

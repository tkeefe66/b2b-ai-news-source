import { describe, expect, it, vi } from "vitest";
import { runBriefJob, type BriefJobDeps } from "./brief";
import { shouldRunNow } from "../morning-brief/schedule-logic";

const cfg = { enabled: true, hour: 7, timeZone: "America/Chicago" };

function setup(overrides: Partial<BriefJobDeps> = {}, lockAcquired = true) {
  const client = {
    query: vi.fn(async (text: string) => ({ rows: text.includes("pg_try_advisory_lock") ? [{ acquired: lockAcquired }] : [] })),
    release: vi.fn(),
  };
  const deps: BriefJobDeps = {
    connect: vi.fn(async () => client),
    getConfig: vi.fn(async () => cfg),
    shouldRunNow,
    tick: vi.fn(async () => {}),
    getBriefByDate: vi.fn(async () => ({ status: "sent" })),
    log: vi.fn(),
    ...overrides,
  };
  return { deps, client };
}

describe("runBriefJob", () => {
  it("is a clean no-op before the configured hour, on weekends and when disabled", async () => {
    // Mutation: treating an early or weekend firing as an error makes most scheduled runs fail.
    // 12:10 UTC on a winter Tuesday is 06:10 in Chicago: the daylight-saving guard firing.
    const early = setup();
    expect(await runBriefJob(early.deps, new Date("2026-12-01T12:10:00Z"))).toBe("not-due");
    const weekend = setup();
    expect(await runBriefJob(weekend.deps, new Date("2026-12-05T13:10:00Z"))).toBe("not-due");
    const disabled = setup({ getConfig: vi.fn(async () => ({ ...cfg, enabled: false, disabledReason: "RESEND_API_KEY is not set" })) });
    expect(await runBriefJob(disabled.deps, new Date("2026-12-01T13:10:00Z"))).toBe("disabled");
    for (const run of [early, weekend, disabled]) {
      expect(run.deps.tick).not.toHaveBeenCalled();
      expect(run.deps.connect).not.toHaveBeenCalled();
    }
  });

  it("runs one tick under the lock when due, in both daylight-saving offsets", async () => {
    for (const now of ["2026-12-01T13:10:00Z", "2026-07-01T12:10:00Z"]) {
      const { deps, client } = setup();
      expect(await runBriefJob(deps, new Date(now))).toBe("sent");
      expect(deps.tick).toHaveBeenCalledTimes(1);
      const statements = client.query.mock.calls.map(call => call[0]);
      expect(statements[0]).toContain("pg_try_advisory_lock");
      expect(statements[1]).toContain("pg_advisory_unlock");
      expect(client.release).toHaveBeenCalledWith(false);
    }
  });

  it("skips without ticking when another run holds the lock", async () => {
    // Mutation: two overlapping runs would both compose and race on the same brief row.
    const { deps, client } = setup({}, false);
    expect(await runBriefJob(deps, new Date("2026-12-01T13:10:00Z"))).toBe("locked");
    expect(deps.tick).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("reports a due brief that is not delivered, and still releases the lock when the tick throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = setup({ getBriefByDate: vi.fn(async () => ({ status: "failed_compose", error: "model timeout" })) });
    expect(await runBriefJob(failed.deps, new Date("2026-12-01T13:10:00Z"))).toBe("incomplete");
    const fallback = setup({ getBriefByDate: vi.fn(async () => ({ status: "sent_fallback" })) });
    expect(await runBriefJob(fallback.deps, new Date("2026-12-01T13:10:00Z"))).toBe("sent");
    const thrown = setup({ tick: vi.fn(async () => { throw new Error("database unavailable"); }) });
    await expect(runBriefJob(thrown.deps, new Date("2026-12-01T13:10:00Z"))).rejects.toThrow("database unavailable");
    expect(thrown.client.query.mock.calls.at(-1)![0]).toContain("pg_advisory_unlock");
    expect(thrown.client.release).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });
});

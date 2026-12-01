import { describe, expect, it, vi } from "vitest";
import { inProcessJobsEnabled, sessionPruneOptions, startInProcessJob } from "./in-process-jobs";

describe("IN_PROCESS_JOBS flag", () => {
  it("stays on unless explicitly set to false or 0", () => {
    // Mutation: treating unset or unknown values as off would silently stop ingest and the brief on deploy.
    for (const value of [undefined, "", "true", "1", "yes", "off", "no"]) {
      expect(inProcessJobsEnabled({ IN_PROCESS_JOBS: value })).toBe(true);
    }
    for (const value of ["false", "0", " FALSE ", "False"]) {
      expect(inProcessJobsEnabled({ IN_PROCESS_JOBS: value })).toBe(false);
    }
  });

  it("starts a job when on and never calls it when off", () => {
    const start = vi.fn();
    expect(startInProcessJob(start, {})).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(startInProcessJob(start, { IN_PROCESS_JOBS: "false" })).toBe(false);
    expect(startInProcessJob(start, { IN_PROCESS_JOBS: "0" })).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("keeps the session store's default prune timer when on and disables it when off", () => {
    expect(sessionPruneOptions({})).toEqual({});
    expect(sessionPruneOptions({ IN_PROCESS_JOBS: "false" })).toEqual({ pruneSessionInterval: false });
  });
});

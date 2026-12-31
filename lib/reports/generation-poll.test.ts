import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_FAILURE_CODES } from "@/lib/db/schema/jobs";
import { generateErrorMessage, JOB_ACCESS_ENDED, JOB_CONFIG_CHANGED, JOB_INTERRUPTED, JOB_TAKING_LONGER } from "./generate-messages";
import { GENERATION_LEASE_SECONDS, GENERATION_POLL_AFTER_SECONDS } from "./generation-limits";
import {
  cadenceMs,
  failureForJobCode,
  JOB_FAILURE_CODE_LIST,
  jobToAnswer,
  parseJobView,
  POLL_FAST_MS,
  POLL_GIVE_UP_MS,
  POLL_MAX_FAILURES,
  POLL_SLOW_MS,
  watchGeneration,
  type WatchEnd,
} from "./generation-poll";

const REPORT = "11111111-1111-4111-8111-111111111111";
const SECTION = "22222222-2222-4222-8222-222222222222";

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, ...init });
}
const job = (over: Record<string, unknown> = {}) => ({
  data: { status: "running", resultCode: null, failureCode: null, sectionId: SECTION, version: null, missing: [], sensitive: null, flags: [], startedAt: "2026-12-29T12:00:00.000Z", ...over },
});
const done = (over: Record<string, unknown> = {}) => job({ status: "succeeded", resultCode: "generated", version: 3, ...over });
const failedJob = (failureCode: string) => job({ status: "failed", resultCode: "failed", failureCode });

describe("the closed lists", () => {
  it("the failure codes equal the database's own list (this file is client code, so it cannot import it at runtime)", () => {
    expect([...JOB_FAILURE_CODE_LIST]).toEqual([...JOB_FAILURE_CODES]);
  });
  it("the cadence is 2 s for the first 30 s, then 5 s; the give-up is the lease plus 30 s (6.5 minutes)", () => {
    expect(POLL_FAST_MS).toBe(GENERATION_POLL_AFTER_SECONDS * 1000);
    expect(POLL_FAST_MS).toBe(2000);
    expect(cadenceMs(0)).toBe(2000);
    expect(cadenceMs(29_999)).toBe(2000);
    expect(cadenceMs(30_000)).toBe(5000);
    expect(POLL_SLOW_MS).toBe(5000);
    expect(POLL_GIVE_UP_MS).toBe((GENERATION_LEASE_SECONDS + 30) * 1000);
    expect(POLL_GIVE_UP_MS).toBe(390_000);
  });
});

describe("parseJobView", () => {
  it("null data is 'no job'; anything outside the closed shape is unreadable", () => {
    expect(parseJobView({ data: null })).toBeNull();
    for (const bad of [null, {}, { data: "x" }, { data: { status: "weird", sectionId: SECTION } }, { data: { status: "running", sectionId: "not-an-id" } }]) {
      expect(parseJobView(bad)).toBe("unreadable");
    }
  });
  it("keeps only closed values: unknown flags, categories, codes and a made-up version are dropped, and no other field survives", () => {
    const view = parseJobView(job({ status: "failed", failureCode: "LEAK", resultCode: "LEAK", version: 1.5, missing: ["quotes", "LEAK"], flags: ["insufficient_input", "LEAK"], sensitive: "yes", text: "SECRET-TEXT", jobId: "x" }));
    expect(view).toMatchObject({ status: "failed", failureCode: null, resultCode: null, version: null, missing: ["quotes"], flags: ["insufficient_input"], sensitive: false });
    expect(JSON.stringify(view)).not.toMatch(/SECRET|LEAK|jobId/);
  });
});

describe("jobToAnswer: the end of a job as the answer the page already understands", () => {
  const view = (over: Record<string, unknown>) => parseJobView(job(over)) as NonNullable<ReturnType<typeof parseJobView>> & object;
  it("queued and running are not an end", () => {
    expect(jobToAnswer(view({ status: "queued" }))).toBeNull();
    expect(jobToAnswer(view({ status: "running" }))).toBeNull();
  });
  it("succeeded: generated, thin notes, an edited text; anything else is unreadable", () => {
    expect(jobToAnswer(view({ status: "succeeded", resultCode: "generated", version: 4, flags: ["low_confidence_interpretation"] }))).toEqual({ kind: "generated", version: 4, flags: ["low_confidence_interpretation"] });
    expect(jobToAnswer(view({ status: "succeeded", resultCode: "needs_confirmation_thin", missing: ["observations", "quotes"], sensitive: true }))).toEqual({ kind: "thin_notes", missing: ["observations", "quotes"], sensitive: true });
    expect(jobToAnswer(view({ status: "succeeded", resultCode: "needs_confirmation_edited" }))).toEqual({ kind: "edited_text" });
    expect(jobToAnswer(view({ status: "succeeded", resultCode: null }))).toMatchObject({ kind: "failed", failure: { status: 0, code: "unreadable" } });
  });
  it("every failure code gets a sentence, and a code the synchronous route also has gets that route's sentence", () => {
    const sentence = (code: string) => {
      const answer = jobToAnswer(view({ status: "failed", resultCode: "failed", failureCode: code }));
      if (answer?.kind !== "failed") throw new Error("not a failure");
      return generateErrorMessage(answer.failure, answer.retryAfterSeconds, true);
    };
    // The same status the sync route answers for the same reason (lib/reports/generation.ts failureStatus).
    const sync = (status: number, code: string) => generateErrorMessage({ status, code }, null, true);
    for (const code of ["unreachable", "bad_response", "invalid_output", "invalid_config", "not_implemented"]) expect(sentence(code), code).toBe(sync(502, "inference_failed"));
    expect(sentence("timeout")).toBe(sync(504, "inference_failed"));
    expect(sentence("internal")).toBe(sync(500, "internal_error"));
    expect(sentence("stale")).toBe(sync(409, "conflict"));
    expect(sentence("interrupted")).toBe("The run did not finish. Try again.");
    expect(sentence("access_ended")).toBe("You no longer have access to this report.");
    expect(sentence("config_changed")).toBe("The practice settings changed. Try again.");
    expect(sentence("interrupted")).toBe(JOB_INTERRUPTED);
    expect(sentence("access_ended")).toBe(JOB_ACCESS_ENDED);
    expect(sentence("config_changed")).toBe(JOB_CONFIG_CHANGED);
    // Every code in the closed list is covered by a branch above, and none falls through to the blank default.
    for (const code of JOB_FAILURE_CODE_LIST) expect(sentence(code).length, code).toBeGreaterThan(10);
    expect(failureForJobCode(null)).toEqual({ status: 500, code: "internal_error" });
  });
});

describe("watchGeneration", () => {
  const fetchMock = vi.fn();
  let ctl: AbortController;
  const start = (over: Partial<{ originMs: number; firstDelayMs: number }> = {}) => watchGeneration({ reportId: REPORT, signal: ctl.signal, originMs: Date.now(), firstDelayMs: 2000, ...over });

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    ctl = new AbortController();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("waits the first delay, polls the documented path with GET, and ends on succeeded (queued, running, succeeded)", async () => {
    fetchMock.mockResolvedValueOnce(json(job({ status: "queued" }))).mockResolvedValueOnce(json(job({ status: "running" }))).mockResolvedValueOnce(json(done()));
    const end = start();
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/reports/${REPORT}/generation`);
    expect(init.method).toBe("GET");
    expect(init.cache).toBe("no-store");
    expect(init.body).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await end).toEqual({ kind: "ended", sectionId: SECTION, answer: { kind: "generated", version: 3, flags: [] } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("polls every 2 s for the first 30 s and every 5 s after", async () => {
    fetchMock.mockImplementation(async () => json(job()));
    const end = start();
    await vi.advanceTimersByTimeAsync(30_000);
    // polls at 2, 4, ... 30 s = 15
    expect(fetchMock).toHaveBeenCalledTimes(15);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetchMock).toHaveBeenCalledTimes(15);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(16);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(18);
    ctl.abort();
    expect(await end).toEqual({ kind: "aborted" });
  });

  it("'every 2 s' is start to start: a slow answer shortens the wait, but two polls are never closer than a second", async () => {
    const times: number[] = [];
    const t0 = Date.now();
    let took = 600;
    fetchMock.mockImplementation(async () => {
      times.push(Date.now() - t0);
      await new Promise((r) => setTimeout(r, took));
      return json(job());
    });
    const end = start();
    await vi.advanceTimersByTimeAsync(6000);
    expect(times).toEqual([2000, 4000, 6000]);
    took = 1800; // answers slower than the gap: the next poll still waits a second after the answer
    await vi.advanceTimersByTimeAsync(4800);
    expect(times).toEqual([2000, 4000, 6000, 8000, 10_800]);
    ctl.abort();
    await vi.advanceTimersByTimeAsync(2000);
    await end;
  });

  it("every failure code ends the watch with its failure", async () => {
    for (const code of JOB_FAILURE_CODE_LIST) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(json(failedJob(code)));
      const end = start();
      await vi.advanceTimersByTimeAsync(2000);
      const result = (await end) as Extract<WatchEnd, { kind: "ended" }>;
      expect(result.answer, code).toMatchObject({ kind: "failed", failure: failureForJobCode(code) });
    }
  });

  it("thin notes end the watch as a question, not a failure (nothing was generated)", async () => {
    fetchMock.mockResolvedValueOnce(json(job({ status: "succeeded", resultCode: "needs_confirmation_thin", missing: ["test_scores"], sensitive: true })));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await end).toMatchObject({ kind: "ended", answer: { kind: "thin_notes", missing: ["test_scores"], sensitive: true } });
  });

  it("data: null stops the watch with a failure (a job was just queued, so there must be one)", async () => {
    fetchMock.mockResolvedValueOnce(json({ data: null }));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await end).toMatchObject({ kind: "ended", answer: { kind: "failed", failure: { status: 0, code: "unreadable" } } });
  });

  it("a 429 honors Retry-After, keeps waiting, and is not counted as a failure", async () => {
    fetchMock
      .mockResolvedValueOnce(json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": "20" } }))
      .mockResolvedValueOnce(json(done({ version: 7 })));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await end).toMatchObject({ kind: "ended", answer: { kind: "generated", version: 7 } });
  });

  it("a 429 with no or a tiny Retry-After still waits the usual gap, and a huge one is capped at a minute", async () => {
    fetchMock.mockResolvedValue(json({ error: { code: "rate_limited" } }, { status: 429 }));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValue(json({ error: { code: "rate_limited" } }, { status: 429, headers: { "retry-after": "99999" } }));
    await vi.advanceTimersByTimeAsync(2000);
    const calls = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(calls + 1);
    ctl.abort();
    await end;
  });

  it("one failed poll is retried quietly and a good one after it carries on", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(json({ error: { code: "internal_error" } }, { status: 500 })).mockResolvedValueOnce(json(done()));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000 + 2000 + 2000);
    expect(await end).toMatchObject({ kind: "ended", answer: { kind: "generated" } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("no answer more than a few times in a row gives up with the 'could not reach the server' failure (null)", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000 * (POLL_MAX_FAILURES + 1));
    const result = (await end) as Extract<WatchEnd, { kind: "ended" }>;
    expect(result.answer).toEqual({ kind: "failed", failure: null, retryAfterSeconds: null });
    expect(fetchMock).toHaveBeenCalledTimes(POLL_MAX_FAILURES + 1);
    expect(generateErrorMessage(null, null, true)).toBe("Could not reach the server. Your notes are still here. Try again.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a 5xx behind the page is 'could not reach the server', never the model's sentence", async () => {
    fetchMock.mockResolvedValue(new Response("<html>bad gateway</html>", { status: 502 }));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000 * (POLL_MAX_FAILURES + 1));
    expect(((await end) as Extract<WatchEnd, { kind: "ended" }>).answer).toEqual({ kind: "failed", failure: null, retryAfterSeconds: null });
  });

  it("a refusal (signed out, no access, not found) ends at once with its own sentence and is not retried", async () => {
    fetchMock.mockResolvedValue(json({ error: { code: "unauthenticated", message: "LEAKED" } }, { status: 401 }));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000);
    const result = (await end) as Extract<WatchEnd, { kind: "ended" }>;
    expect(result.answer).toEqual({ kind: "failed", failure: { status: 401, code: "unauthenticated" }, retryAfterSeconds: null });
    expect(JSON.stringify(result)).not.toContain("LEAKED");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a run with no end after 6.5 minutes says 'Taking longer than expected. Try again.' and stops", async () => {
    fetchMock.mockImplementation(async () => json(job()));
    const origin = Date.now();
    const end = start({ originMs: origin });
    await vi.advanceTimersByTimeAsync(POLL_GIVE_UP_MS - 1000);
    let settled = false;
    void end.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(6000);
    const result = (await end) as Extract<WatchEnd, { kind: "ended" }>;
    expect(result.answer).toEqual({ kind: "failed", failure: { status: 0, code: "poll_timeout" }, retryAfterSeconds: null });
    if (result.answer.kind !== "failed") throw new Error("unreachable");
    expect(generateErrorMessage(result.answer.failure, null, true)).toBe("Taking longer than expected. Try again.");
    expect(JOB_TAKING_LONGER).toBe("Taking longer than expected. Try again.");
    expect(vi.getTimerCount()).toBe(0);
    const calls = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it("aborting (the page left) ends the watch at once and leaves no timer, even with a poll in flight", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctl.abort();
    expect(await end).toEqual({ kind: "aborted" });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborting during the wait between polls leaves no timer", async () => {
    const end = start();
    expect(vi.getTimerCount()).toBe(1);
    ctl.abort();
    expect(await end).toEqual({ kind: "aborted" });
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a poll that never answers is let go after its own limit and counted as a failed try", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    const end = start();
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    ctl.abort();
    await end;
  });

  it("an id that is not shaped like one sends nothing", async () => {
    const end = watchGeneration({ reportId: "../x", signal: ctl.signal, originMs: Date.now(), firstDelayMs: 2000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(await end).toMatchObject({ kind: "ended", answer: { kind: "failed", failure: { status: 400, code: "validation_failed" } } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

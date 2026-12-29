import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newRun, withThinConfirmed } from "./generate-flow";
import { GenerationJobWatcher } from "./generation-job";
import { POLL_GIVE_UP_MS } from "./generation-poll";

const REPORT = "11111111-1111-4111-8111-111111111111";
const SECTION = "22222222-2222-4222-8222-222222222222";

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, ...init });
}
const job = (over: Record<string, unknown> = {}) => ({
  data: { status: "running", resultCode: null, failureCode: null, sectionId: SECTION, version: null, missing: [], sensitive: null, flags: [], startedAt: new Date().toISOString(), ...over },
});
const done = (over: Record<string, unknown> = {}) => job({ status: "succeeded", resultCode: "generated", version: 2, ...over });

describe("GenerationJobWatcher", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T12:00:10.000Z"));
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("begin: active at once, then the outcome when the poll sees the end; the run it carried comes back with it", async () => {
    fetchMock.mockResolvedValueOnce(json(job())).mockResolvedValueOnce(json(done()));
    const w = new GenerationJobWatcher(REPORT);
    const seen: unknown[] = [];
    w.subscribe(() => seen.push(w.getState()));
    const run = withThinConfirmed(newRun());
    w.begin(SECTION, run, 2);
    expect(w.getState().active).toEqual({ sectionId: SECTION, originMs: Date.now() });
    expect(w.getState().outcome).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.getState().active).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.getState().active).toBeNull();
    expect(w.getState().outcome).toEqual({ id: 1, sectionId: SECTION, answer: { kind: "generated", version: 2, flags: [] }, run });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the first poll waits what the 202 said", async () => {
    fetchMock.mockResolvedValue(json(done()));
    const w = new GenerationJobWatcher(REPORT);
    w.begin(SECTION, newRun(), 5);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resume: reads the poll once on open, and a running job is picked up (active, not idle) and watched to its end", async () => {
    fetchMock.mockResolvedValueOnce(json(job({ startedAt: new Date(Date.now() - 20_000).toISOString() }))).mockResolvedValueOnce(json(job())).mockResolvedValueOnce(json(done({ version: 5 })));
    const w = new GenerationJobWatcher(REPORT);
    await w.resume(() => true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Elapsed counts from when the job was queued, not from when this page opened.
    expect(w.getState().active).toEqual({ sectionId: SECTION, originMs: Date.now() - 20_000 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(w.getState().outcome).toMatchObject({ sectionId: SECTION, answer: { kind: "generated", version: 5 }, run: null });
    expect(w.getState().active).toBeNull();
  });

  it("resume: a queued job is picked up too", async () => {
    fetchMock.mockResolvedValueOnce(json(job({ status: "queued" })));
    const w = new GenerationJobWatcher(REPORT);
    await w.resume(() => true);
    expect(w.getState().active).not.toBeNull();
    w.stop();
  });

  it("resume: no job, or one that already ended, shows an idle page and replays nothing", async () => {
    for (const body of [{ data: null }, done(), job({ status: "failed", resultCode: "failed", failureCode: "interrupted" })]) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(json(body));
      const w = new GenerationJobWatcher(REPORT);
      await w.resume(() => true);
      expect(w.getState()).toEqual({ active: null, outcome: null });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("resume of a page shown again: a job that ended while it was away is reported (so the page reads itself again); an old one, or a first open, is not", async () => {
    const hiddenAt = Date.now() - 60_000;
    const ended = (startedAgoMs: number) => json(done({ startedAt: new Date(Date.now() - startedAgoMs).toISOString() }));
    const since = hiddenAt - POLL_GIVE_UP_MS;
    const cases: [Response, number | null, string][] = [
      [ended(30_000), since, "ended_recently"],
      [ended(POLL_GIVE_UP_MS + 120_000), since, "nothing"],
      [ended(30_000), null, "nothing"],
      [json({ data: null }), since, "nothing"],
    ];
    for (const [reply, endedSince, expected] of cases) {
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(reply);
      const w = new GenerationJobWatcher(REPORT);
      expect(await w.resume(() => true, endedSince)).toBe(expected);
      expect(w.getState()).toEqual({ active: null, outcome: null });
      expect(vi.getTimerCount()).toBe(0);
    }
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json(job()));
    const running = new GenerationJobWatcher(REPORT);
    expect(await running.resume(() => true, since)).toBe("watching");
    running.stop();
  });

  it("resume: quiet when the read fails (an idle page, no retry loop, no message)", async () => {
    for (const reply of [new TypeError("Failed to fetch"), json({ error: { code: "rate_limited" } }, { status: 429 }), json({ error: { code: "not_found" } }, { status: 404 })]) {
      fetchMock.mockReset();
      if (reply instanceof Response) fetchMock.mockResolvedValueOnce(reply);
      else fetchMock.mockRejectedValueOnce(reply);
      const w = new GenerationJobWatcher(REPORT);
      await w.resume(() => true);
      expect(w.getState()).toEqual({ active: null, outcome: null });
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("resume does not take over when the person already started something while the read was out", async () => {
    fetchMock.mockResolvedValueOnce(json(job()));
    const w = new GenerationJobWatcher(REPORT);
    await w.resume(() => false);
    expect(w.getState().active).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a server clock ahead of this browser's, or a job from long ago, cannot make the elapsed time negative or older than the give-up window", async () => {
    fetchMock.mockResolvedValueOnce(json(job({ startedAt: new Date(Date.now() + 60_000).toISOString() })));
    const ahead = new GenerationJobWatcher(REPORT);
    await ahead.resume(() => true);
    expect(ahead.getState().active?.originMs).toBe(Date.now());
    ahead.stop();
    fetchMock.mockResolvedValueOnce(json(job({ startedAt: new Date(Date.now() - 3_600_000).toISOString() })));
    const old = new GenerationJobWatcher(REPORT);
    await old.resume(() => true);
    expect(old.getState().active?.originMs).toBe(Date.now() - POLL_GIVE_UP_MS);
    old.stop();
  });

  it("stop (unmount, or Next hiding the page): the poll and every timer end at once, even with a request in flight, and the state is forgotten", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    const w = new GenerationJobWatcher(REPORT);
    w.begin(SECTION, newRun(), 2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    w.stop();
    expect(w.getState()).toEqual({ active: null, outcome: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(w.getState().outcome).toBeNull();
  });

  it("stop during a resume read leaves nothing behind and a late answer changes nothing", async () => {
    let finish: (r: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (finish = resolve)));
    const w = new GenerationJobWatcher(REPORT);
    const pending = w.resume(() => true);
    w.stop();
    finish(json(job()));
    await pending;
    expect(w.getState()).toEqual({ active: null, outcome: null });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starting a second job replaces the first watch (one poll loop at a time)", async () => {
    fetchMock.mockResolvedValue(json(done()));
    const w = new GenerationJobWatcher(REPORT);
    w.begin(SECTION, newRun(), 2);
    w.begin(SECTION, newRun(), 2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(w.getState().outcome?.id).toBe(1);
  });

  it("clearOutcome forgets how the last job ended and keeps the active one", async () => {
    fetchMock.mockResolvedValueOnce(json(done()));
    const w = new GenerationJobWatcher(REPORT);
    w.begin(SECTION, newRun(), 2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.getState().outcome).not.toBeNull();
    w.clearOutcome();
    expect(w.getState()).toEqual({ active: null, outcome: null });
  });

  it("after the 6.5-minute wait the outcome is the 'taking longer' failure", async () => {
    fetchMock.mockImplementation(async () => json(job()));
    const w = new GenerationJobWatcher(REPORT);
    w.begin(SECTION, newRun(), 2);
    await vi.advanceTimersByTimeAsync(POLL_GIVE_UP_MS + 6000);
    expect(w.getState().outcome?.answer).toMatchObject({ kind: "failed", failure: { status: 0, code: "poll_timeout" } });
    expect(w.getState().active).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("nothing in what it holds can carry text: only ids, numbers and closed codes", async () => {
    fetchMock.mockResolvedValueOnce(json(done({ text: "SECRET-TEXT", notes: "SECRET-NOTE", jobId: "SECRET-JOB" })));
    const w = new GenerationJobWatcher(REPORT);
    w.begin(SECTION, newRun(), 2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(JSON.stringify(w.getState())).not.toMatch(/SECRET/);
  });
});

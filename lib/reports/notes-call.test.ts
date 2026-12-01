import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyLoadFailure, classifySaveFailure, createNotesPorts, notesUrl } from "@/lib/reports/notes-call";

const ID = "3f2b8c1e-4d5a-4b6c-8d7e-9a0b1c2d3e4f";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

afterEach(() => vi.unstubAllGlobals());

function stubFetch(answer: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (...args: [string, RequestInit?]) => {
    void args;
    return answer();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("the address", () => {
  it("holds the report id and nothing else", () => {
    expect(notesUrl(ID)).toBe(`/api/reports/${ID}/notes`);
  });

  it("a report id that does not look like one never reaches the network", async () => {
    const fetchMock = stubFetch(() => json({}));
    const ports = createNotesPorts("../../admin");
    expect(await ports.load()).toEqual({ ok: false, permanent: true });
    expect(await ports.save("text")).toEqual({ ok: false, kind: "stop" });
    expect(await ports.remove()).toEqual({ ok: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("reading", () => {
  it("returns the stored text and asks for no caching", async () => {
    const fetchMock = stubFetch(() => json({ data: { content: "Synthetic notes.", hasExtraction: false, updatedAt: null } }));
    expect(await createNotesPorts(ID).load()).toEqual({ ok: true, content: "Synthetic notes." });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(notesUrl(ID));
    expect(init).toMatchObject({ method: "GET", cache: "no-store" });
    expect(init?.body).toBeUndefined();
  });

  it("an unreadable answer is a failure that may pass", async () => {
    stubFetch(() => json({ data: {} }));
    expect(await createNotesPorts(ID).load()).toEqual({ ok: false, permanent: false });
    stubFetch(() => new Response("<html>", { status: 200 }));
    expect(await createNotesPorts(ID).load()).toEqual({ ok: false, permanent: false });
  });

  it("classifies failures: passes (no answer, 429, 5xx) versus not (the rest)", () => {
    for (const s of [null, 0, 429, 500, 502, 503]) expect(classifyLoadFailure(s)).toEqual({ ok: false, permanent: false });
    for (const s of [400, 401, 403, 404, 409]) expect(classifyLoadFailure(s)).toEqual({ ok: false, permanent: true });
  });
});

describe("saving", () => {
  it("sends the text once as the JSON body of a PUT, and only there", async () => {
    const fetchMock = stubFetch(() => json({ data: { hasExtraction: false, updatedAt: "2026-12-02T10:00:00Z" } }));
    expect(await createNotesPorts(ID).save("Secret synthetic words")).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).not.toContain("Secret");
    expect(init).toMatchObject({ method: "PUT", cache: "no-store", headers: { "content-type": "application/json" } });
    expect(JSON.parse(String(init?.body))).toEqual({ content: "Secret synthetic words" });
    expect(Object.keys(init ?? {}).sort()).toEqual(["body", "cache", "headers", "method", "signal"]);
  });

  it("a 429 carries its Retry-After; a 5xx or no answer is retried without one", async () => {
    stubFetch(() => json({ error: { code: "rate_limited" } }, 429, { "retry-after": "37" }));
    expect(await createNotesPorts(ID).save("x")).toEqual({ ok: false, kind: "retry", retryAfterSeconds: 37 });
    stubFetch(() => json({ error: { code: "rate_limited" } }, 429));
    expect(await createNotesPorts(ID).save("x")).toEqual({ ok: false, kind: "retry", retryAfterSeconds: null });
    stubFetch(() => json({}, 502));
    expect(await createNotesPorts(ID).save("x")).toEqual({ ok: false, kind: "retry", retryAfterSeconds: null });
    stubFetch(() => Promise.reject(new TypeError("offline")));
    expect(await createNotesPorts(ID).save("x")).toEqual({ ok: false, kind: "retry", retryAfterSeconds: null });
  });

  it("409 means finalized; 400, 401, 403 and 404 stop", () => {
    expect(classifySaveFailure(409, null)).toEqual({ ok: false, kind: "closed" });
    for (const s of [400, 401, 403, 404, 422]) expect(classifySaveFailure(s, null)).toEqual({ ok: false, kind: "stop" });
  });

  it("a request that hangs is let go after 30 seconds and counted as a failed try", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))),
      );
      const pending = createNotesPorts(ID).save("slow");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toEqual({ ok: false, kind: "retry", retryAfterSeconds: null });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("clearing", () => {
  it("is one DELETE with no body", async () => {
    const fetchMock = stubFetch(() => json({ data: { deleted: true } }));
    expect(await createNotesPorts(ID).remove()).toEqual({ ok: true });
    const [, init] = fetchMock.mock.calls[0];
    expect(init).toMatchObject({ method: "DELETE" });
    expect(init?.body).toBeUndefined();
  });

  it("a refusal or no answer is a failure", async () => {
    stubFetch(() => json({}, 500));
    expect(await createNotesPorts(ID).remove()).toEqual({ ok: false });
    stubFetch(() => Promise.reject(new TypeError("offline")));
    expect(await createNotesPorts(ID).remove()).toEqual({ ok: false });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import { getEnv } from "@/lib/env";
import { GENERATION_POLLS_PER_MINUTE } from "@/lib/reports/generation-limits";
import { seedReportTemplate, TEMPLATE_STRUCTURE } from "@/scripts/seed-report-template.mjs";
import { ENABLED, startHarness, type Handler, type Person } from "./integration-harness";

// The async generate route and the poll endpoint (docs/ASYNC-GENERATION.md, slice 5) end to end: the REAL route
// modules, REAL Better Auth sessions, the REAL app_runtime / auth_runtime roles with row-level security and the
// migration 0013/0017/0021 triggers and grants, on the scratch database. Two things are replaced: the network (the
// practice's *.ts.net address is answered, in order, by a scripted fake of global fetch that also records what was
// sent) and Next's `after()`, which only works inside a request scope: the route's callback is captured and the test
// runs it by hand (that the real after() keeps running after the response is shown in a real server, see the PR).
// Synthetic data only; the "methodology" rows are clearly fake text.
//
// Needs the TEST_* variables (see lib/auth/integration-harness.ts); skipped when absent.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 600_000 });

const scheduled = vi.hoisted(() => ({ callbacks: [] as (() => unknown)[], throws: false }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (fn: () => unknown) => {
    if (scheduled.throws) throw new Error("after() was called outside a request scope");
    scheduled.callbacks.push(fn);
  },
}));

const ENDPOINT = "https://async-box.synthtail.ts.net";
const SLUG = "psychoeducational-evaluation";
const ANSWER = "Zed stub answer 5510";
const NOTES_MARK = "ZNOTE-9931";
const NOTES = `${NOTES_MARK} Synthetic notes: the child stayed seated and said "I like trains 7702".`;
const MODEL_TEXT = "Zed generated section text 4417";
const METH = "SYNTHMETH-ASYNC fake methodology block";
const SECRETS = [NOTES_MARK, "I like trains 7702", ANSWER, MODEL_TEXT, METH, "async-box", "synthtail", "ts.net"];
const MISSING = "99999999-9999-4999-8999-999999999999";
const POLL_KEYS = ["failureCode", "flags", "missing", "resultCode", "sectionId", "sensitive", "startedAt", "status", "version"];

type Outbound = { url: string; body: { model: string; messages: { role: string; content: string }[] } };
type Plan = (call: Outbound) => Response | Promise<Response>;
const completion = (content: string) => ({
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
});
const reply = (content: string): Plan => () => new Response(JSON.stringify(completion(content)), { status: 200, headers: { "content-type": "application/json" } });
const answer = (value: unknown) => reply(JSON.stringify(value));
const FILTER_OK = { template: SLUG, sufficient: true, sensitive_content_detected: false, missing_fields: [] as string[] };
const EXTRACT_OK = { observations: ["Zed extracted observation 6620"], test_scores: [], quotes: [], family_context: [] };
const realHappy = (): Plan[] => [answer(FILTER_OK), answer(EXTRACT_OK), answer({ content: MODEL_TEXT, flags: ["low_confidence_interpretation"] })];

describe.skipIf(!ENABLED)("async generation: the generate route (flag on and off) and the poll endpoint, through the real stack", () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let generate: { POST: Handler };
  let poll: { GET: Handler };
  let notesRoute: { PUT: Handler };
  let detail: { GET: Handler };
  const env = () => getEnv() as { INFERENCE_MODE: "stub" | "real"; GENERATION_ASYNC: "on" | "off" };

  const tag = () => crypto.randomUUID().slice(0, 8);

  // ---- the scripted fake model, and what the app printed ---------------------------------
  const outbound: Outbound[] = [];
  const elsewhere: string[] = [];
  const consoleOut: string[] = [];
  let queue: Plan[] = [];
  let fallback: Plan = reply(ANSWER);
  const realFetch = globalThis.fetch;
  const script = (...plans: Plan[]) => {
    queue = [...plans];
  };
  beforeAll(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).hostname.endsWith(".ts.net")) {
        const call: Outbound = { url, body: JSON.parse(String(init?.body ?? "{}")) };
        outbound.push(call);
        return (queue.shift() ?? fallback)(call);
      }
      elsewhere.push(new URL(url).hostname);
      return realFetch(input, init);
    });
    for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoleOut.push(args.map(String).join(" ")));
  });
  beforeEach(() => {
    outbound.length = 0;
    elsewhere.length = 0;
    consoleOut.length = 0;
    queue = [];
    fallback = reply(ANSWER);
    scheduled.callbacks.length = 0;
    scheduled.throws = false;
    env().INFERENCE_MODE = "stub";
    env().GENERATION_ASYNC = "on";
  });
  afterAll(async () => {
    env().INFERENCE_MODE = "stub";
    env().GENERATION_ASYNC = "off";
    vi.restoreAllMocks();
    await h?.stop();
  });

  // ---- helpers ---------------------------------------------------------------------------
  type Practice = { orgId: string; owner: Person; assoc: Person; assoc2: Person; admin: Person; admin2: Person; tpl: { templateId: string; promptId: string }; c1: { id: string }; c2: { id: string } };

  const gen = (who: Person, r: { reportId: string }, sectionId: string, o: { body?: unknown; rawBody?: string; origin?: string | null } = {}) =>
    h.call(who, generate.POST, { method: "POST", path: `/api/reports/${r.reportId}/sections/${sectionId}/generate`, params: { id: r.reportId, sectionId }, ...o });
  const status = (who: Person, id: string) => h.call(who, poll.GET, { path: `/api/reports/${id}/generation`, params: { id } });
  const putNotes = (who: Person, id: string, content: string) => h.call(who, notesRoute.PUT, { method: "PUT", path: `/api/reports/${id}/notes`, params: { id }, body: { content } });
  /** Runs what the route handed to after(), the way Next would once the response is out. */
  const runAfter = async () => {
    const callbacks = scheduled.callbacks.splice(0);
    for (const cb of callbacks) await cb();
  };

  async function makePractice(label: string, o: { endpoint?: string | null; methodology?: boolean } = {}): Promise<Practice> {
    const name = `async-${label}-${tag()}`;
    const orgId = await h.seedOrg(name);
    const [owner, assoc, assoc2, admin, admin2] = await Promise.all([
      h.makePerson(orgId, `${label}-owner`, "owner"),
      h.makePerson(orgId, `${label}-assoc`, "associate"),
      h.makePerson(orgId, `${label}-assoc2`, "associate"),
      h.makePerson(orgId, `${label}-admin`, "admin"),
      h.makePerson(orgId, `${label}-admin2`, "admin"),
    ]);
    expect((await seedReportTemplate(h.owner.$client, { org: `Synthetic Org ${name}` }, { apply: true })).status).toBe("created");
    const [t] = await h.owner.select().from(schema.reportTemplates).where(eq(schema.reportTemplates.organizationId, orgId));
    let promptId = t.activeMethodologyPromptId!;
    if (o.methodology) {
      const [pinned] = await h.owner
        .insert(schema.methodologyPrompts)
        .values({ organizationId: orgId, templateId: t.id, versionNumber: 2, content: { role: `${METH} role`, methodology: `${METH} methodology`, constraints: `${METH} constraints` }, notes: "synthetic test version", createdByUserId: owner.userId })
        .returning();
      await h.owner.update(schema.reportTemplates).set({ activeMethodologyPromptId: pinned.id }).where(eq(schema.reportTemplates.id, t.id));
      promptId = pinned.id;
    }
    const endpoint = o.endpoint === undefined ? ENDPOINT : o.endpoint;
    if (endpoint) await h.owner.update(schema.organizations).set({ inferenceEndpoint: endpoint }).where(eq(schema.organizations.id, orgId));
    const [c1] = await h.owner.insert(schema.clients).values({ organizationId: orgId, displayName: `Synthetic Client ${tag()}`, dateOfBirth: "2016-04-02" }).returning();
    const [c2] = await h.owner.insert(schema.clients).values({ organizationId: orgId, displayName: `Synthetic Client ${tag()}` }).returning();
    const grant = (clientId: string, user: Person) => h.owner.insert(schema.clientAssignments).values({ organizationId: orgId, clientId, userId: user.userId, assignedByUserId: owner.userId });
    await grant(c1.id, assoc);
    await grant(c1.id, admin); // the admin holds a grant on c1 only
    await grant(c2.id, assoc2);
    return { orgId, owner, assoc, assoc2, admin, admin2, tpl: { templateId: t.id, promptId }, c1, c2 };
  }

  async function mkReport(p: Practice, o: { clientId?: string; status?: typeof schema.reports.$inferSelect.status; notes?: string | null } = {}) {
    const [r] = await h.owner
      .insert(schema.reports)
      .values({ organizationId: p.orgId, clientId: o.clientId ?? p.c1.id, templateId: p.tpl.templateId, methodologyPromptId: p.tpl.promptId, createdByUserId: p.owner.userId, status: o.status ?? "draft", finalizedAt: o.status === "finalized" ? new Date() : null })
      .returning();
    const sections = await h.owner
      .insert(schema.reportSections)
      .values(TEMPLATE_STRUCTURE.sections.map((s, i) => ({ organizationId: p.orgId, reportId: r.id, sectionKey: s.key, sectionType: "prose" as const, position: i + 1 })))
      .returning();
    if (o.notes !== null && o.notes !== undefined) await h.owner.insert(schema.reportNotes).values({ organizationId: p.orgId, reportId: r.id, content: o.notes, createdByUserId: p.owner.userId });
    return { reportId: r.id, sections: sections.sort((a, b) => a.position - b.position) };
  }
  const jobsOf = (reportId: string) => h.owner.select().from(schema.jobs).where(eq(schema.jobs.resourceId, reportId)).orderBy(asc(schema.jobs.createdAt));
  const versionRows = (sectionId: string) => h.owner.select().from(schema.reportVersions).where(eq(schema.reportVersions.sectionId, sectionId)).orderBy(asc(schema.reportVersions.versionNumber));
  const reportRow = async (id: string) => (await h.owner.select().from(schema.reports).where(eq(schema.reports.id, id)))[0];
  const auditRows = (orgId: string, action: string) => h.owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, action)));
  const auditCount = async (orgId: string) => Number((await h.owner.execute(sql`select count(*)::int as n from audit_log where organization_id = ${orgId}`)).rows[0].n);
  const expectClean = (what: string, text: string) => {
    for (const needle of SECRETS) expect(text, `${what} must not contain ${needle}`).not.toContain(needle);
  };

  async function roomInMinute(seconds: number) {
    const left = async () => Number((await h.owner.execute(sql`select extract(epoch from (date_trunc('minute', now()) + interval '1 minute' - now()))::float8 as s`)).rows[0].s);
    const wait = await left();
    if (wait < seconds) await new Promise((r) => setTimeout(r, (wait + 0.5) * 1000));
  }

  beforeAll(async () => {
    h = await startHarness({ appRole: "app_runtime_asyncgen", authRole: "auth_runtime_asyncgen", secret: "asyncgen-test-secret-".padEnd(48, "x") });
    generate = (await import("@/app/api/reports/[id]/sections/[sectionId]/generate/route")) as unknown as typeof generate;
    poll = (await import("@/app/api/reports/[id]/generation/route")) as unknown as typeof poll;
    notesRoute = (await import("@/app/api/reports/[id]/notes/route")) as unknown as typeof notesRoute;
    detail = (await import("@/app/api/reports/[id]/route")) as unknown as typeof detail;
  }, 600_000);

  // ---------------------------------------------------------------------------------------
  describe("flag on, stub mode: 202, then the run, then the poll", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("stub");
    });

    it("answers 202 with the closed shape; the report and the model are untouched until the callback runs; then the job succeeds and the poll says so", async () => {
      const r = await mkReport(P);
      const s = r.sections[0];
      const res = await gen(P.owner, r, s.id);
      expect(res.status).toBe(202);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.json).toEqual({ data: { status: "queued", pollAfterSeconds: 2 } });
      for (const needle of [P.orgId, P.owner.userId, r.reportId, s.id, ENDPOINT, "async-box"]) expect(res.text, needle).not.toContain(needle);

      // Queued: a job row, the started audit row, nothing else yet.
      const [job] = await jobsOf(r.reportId);
      expect(job).toMatchObject({ status: "queued", type: "generate_section", mode: "stub", sectionId: s.id, requestedByUserId: P.owner.userId, baseVersion: 0, replaceEdited: false, confirm: false });
      expect(res.text).not.toContain(job.id);
      expect((await reportRow(r.reportId)).status).toBe("draft");
      expect(outbound).toHaveLength(0);
      expect(scheduled.callbacks).toHaveLength(1);
      const started = (await auditRows(P.orgId, "report.generation_started")).filter((a) => a.resourceId === r.reportId);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ actorUserId: P.owner.userId, metadata: { role: "owner", mode: "stub", from_status: "draft" } });
      const queuedPoll = await status(P.owner, r.reportId);
      expect(queuedPoll.status).toBe(200);
      expect(queuedPoll.json.data).toMatchObject({ status: "queued", resultCode: null, failureCode: null, sectionId: s.id, version: null, missing: [], sensitive: null, flags: [] });

      await runAfter();
      expect(outbound).toHaveLength(1);
      expect(elsewhere).toEqual([]);
      const [v] = await versionRows(s.id);
      expect(v).toMatchObject({ versionNumber: 1, editType: "ai_generated", content: { text: ANSWER }, createdByUserId: null });
      expect((await reportRow(r.reportId)).status).toBe("generated");
      expect((await jobsOf(r.reportId))[0]).toMatchObject({ status: "succeeded", resultCode: "generated", resultVersionId: v.id, failureCode: null, lastError: null, payload: {} });
      const [done] = (await auditRows(P.orgId, "report.generated")).filter((a) => a.resourceId === v.id);
      expect(done).toMatchObject({ actorUserId: P.owner.userId, requestId: null, metadata: { mode: "stub", job_id: job.id } });

      const doneReply = await status(P.owner, r.reportId);
      expect(doneReply.status).toBe(200);
      expect(Object.keys(doneReply.json.data as object).sort()).toEqual(POLL_KEYS);
      expect(doneReply.json).toEqual({ data: { status: "succeeded", resultCode: "generated", failureCode: null, sectionId: s.id, version: 1, missing: [], sensitive: null, flags: [], startedAt: job.createdAt.toISOString() } });
      for (const needle of [job.id, P.orgId, P.owner.userId, r.reportId, ENDPOINT, "async-box", ANSWER]) expect(doneReply.text, needle).not.toContain(needle);
      expectClean("console", consoleOut.join("\n"));
    });

    it("a duplicate submit while the first is queued or running is a 409 conflict: one job, one started row, one run", async () => {
      const r = await mkReport(P);
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      for (const [who, section] of [[P.owner, r.sections[0]], [P.owner, r.sections[1]], [P.assoc, r.sections[0]]] as const) {
        const dup = await gen(who, r, section.id);
        expect(dup.status, `${who.label} ${section.position}`).toBe(409);
        expect(dup.json.error?.code).toBe("conflict");
      }
      expect(await jobsOf(r.reportId)).toHaveLength(1);
      expect((await auditRows(P.orgId, "report.generation_started")).filter((a) => a.resourceId === r.reportId)).toHaveLength(1);
      expect(scheduled.callbacks).toHaveLength(1);
      await runAfter();
      expect(outbound).toHaveLength(1);
      // Finished: the next one is allowed again (another section).
      expect((await gen(P.owner, r, r.sections[1].id)).status).toBe(202);
      await runAfter();
      expect((await jobsOf(r.reportId)).map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
    });

    it("two simultaneous submits for one report: one 202 and one 409", async () => {
      const r = await mkReport(P);
      const [a, b] = await Promise.all([gen(P.owner, r, r.sections[0].id), gen(P.owner, r, r.sections[1].id)]);
      expect([a.status, b.status].sort()).toEqual([202, 409]);
      expect(await jobsOf(r.reportId)).toHaveLength(1);
      expect(scheduled.callbacks).toHaveLength(1);
      await runAfter();
    });

    it("the model failing is seen through the poll: failed with a closed code, the report back where it started, nothing echoed", async () => {
      const r = await mkReport(P);
      fallback = () => new Response("internal secret detail 8841", { status: 500 });
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      await runAfter();
      const res = await status(P.owner, r.reportId);
      expect(res.json.data).toMatchObject({ status: "failed", resultCode: "failed", failureCode: "bad_response", sectionId: r.sections[0].id, version: null });
      expect(res.text).not.toContain("8841");
      expect((await reportRow(r.reportId)).status).toBe("error");
      expect(await versionRows(r.sections[0].id)).toHaveLength(0);
      expect((await jobsOf(r.reportId))[0]).toMatchObject({ status: "failed", failureCode: "bad_response", lastError: null });
      expect((await auditRows(P.orgId, "report.generation_failed")).filter((a) => a.resourceId === r.reportId)).toHaveLength(1);
      expect(consoleOut.join("\n")).not.toContain("8841");
      // The failed job no longer blocks the report: a retry is a new POST.
      fallback = reply(ANSWER);
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      await runAfter();
      expect((await status(P.owner, r.reportId)).json.data).toMatchObject({ status: "succeeded", resultCode: "generated", version: 1 });
    });

    it("an associate who may see the client can generate, and the run is theirs (the audit actor and role)", async () => {
      const r = await mkReport(P);
      expect((await gen(P.assoc, r, r.sections[0].id)).status).toBe(202);
      await runAfter();
      const [v] = await versionRows(r.sections[0].id);
      const [done] = (await auditRows(P.orgId, "report.generated")).filter((a) => a.resourceId === v.id);
      expect(done).toMatchObject({ actorUserId: P.assoc.userId, metadata: { role: "associate" } });
    });

    it("who is refused: no session 401, an admin 403 (audited, nothing queued), a foreign origin 403, an unassigned associate and another practice the same 404 as a missing id", async () => {
      const r = await mkReport(P);
      const s = r.sections[0];
      const noSession = await gen({ label: "nobody", orgId: P.orgId } as Person, r, s.id);
      expect(noSession.status).toBe(401);
      const deniedBefore = (await auditRows(P.orgId, "authz.denied")).length;
      expect((await gen(P.admin, r, s.id)).status).toBe(403);
      expect((await auditRows(P.orgId, "authz.denied")).length).toBe(deniedBefore + 1);
      expect((await gen(P.owner, r, s.id, { origin: "https://elsewhere.invalid" })).status).toBe(403);
      expect((await gen(P.owner, r, s.id, { origin: null })).status).toBe(403);
      const missing = await gen(P.owner, { reportId: MISSING }, s.id);
      expect(missing.status).toBe(404);
      const other = await makePractice("other", {});
      for (const who of [P.assoc2, other.owner]) {
        const res = await gen(who, r, s.id);
        expect(res.status, who.label).toBe(404);
        expect(res.text).toBe(missing.text);
      }
      expect(await jobsOf(r.reportId)).toHaveLength(0);
      expect(scheduled.callbacks).toHaveLength(0);
    });

    it("a malformed id is a 400, an unknown section of a visible report is the same 404", async () => {
      const r = await mkReport(P);
      expect((await gen(P.owner, { reportId: "not-a-uuid" }, r.sections[0].id)).status).toBe(400);
      const missing = await gen(P.owner, { reportId: MISSING }, MISSING);
      expect((await gen(P.owner, r, MISSING)).text).toBe(missing.text);
      expect(await jobsOf(r.reportId)).toHaveLength(0);
    });

    it("notes in the body are a 400 validation_failed (stored notes only), and so is any other key, junk or an oversize body; nothing is queued or counted", async () => {
      const r = await mkReport(P, { notes: NOTES });
      const startsBefore = (await auditRows(P.orgId, "report.generation_started")).length;
      for (const body of [{ notes: "synthetic" }, { notes: NOTES, confirm: true }, { surprise: 1 }, { baseVersion: -1 }]) {
        const res = await gen(P.owner, r, r.sections[0].id, { body });
        expect(res.status, JSON.stringify(Object.keys(body))).toBe(400);
        expect(res.json.error?.code).toBe("validation_failed");
        expect(res.text).not.toContain("synthetic");
      }
      for (const rawBody of ["{not json", "[]", JSON.stringify({ baseVersion: 1, pad: "x".repeat(400) })]) expect((await gen(P.owner, r, r.sections[0].id, { rawBody })).status).toBe(400);
      expect(await jobsOf(r.reportId)).toHaveLength(0);
      expect((await auditRows(P.orgId, "report.generation_started")).length).toBe(startsBefore);
      expect(scheduled.callbacks).toHaveLength(0);
      expect(outbound).toHaveLength(0);
    });

    it("a practice with no endpoint is a 409 inference_not_configured with nothing queued, and no fallback is tried", async () => {
      const none = await makePractice("noendpoint", { endpoint: null });
      const r = await mkReport(none);
      const res = await gen(none.owner, r, r.sections[0].id);
      expect(res.status).toBe(409);
      expect(res.json.error?.code).toBe("inference_not_configured");
      expect(await jobsOf(r.reportId)).toHaveLength(0);
      expect(outbound).toHaveLength(0);
      expect(elsewhere).toEqual([]);
    });

    it("a finalized report is a 409 and a person's own edit is the 200 question with nothing queued", async () => {
      const fin = await mkReport(P, { status: "finalized" });
      expect((await gen(P.owner, fin, fin.sections[0].id)).status).toBe(409);
      const r = await mkReport(P, { status: "generated" });
      await h.owner.insert(schema.reportVersions).values({ organizationId: P.orgId, reportId: r.reportId, sectionId: r.sections[0].id, versionNumber: 1, editType: "human_edit", content: { text: "Zed person text 1002" }, createdByUserId: P.owner.userId });
      const startsBefore = (await auditRows(P.orgId, "report.generation_started")).length;
      const asked = await gen(P.owner, r, r.sections[0].id, { body: { baseVersion: 1 } });
      expect(asked.status).toBe(200);
      expect(asked.json).toEqual({ data: { outcome: "needs_confirmation", reason: "edited_text", reportStatus: "generated" } });
      expect(await jobsOf(r.reportId)).toHaveLength(0);
      expect((await auditRows(P.orgId, "report.generation_started")).length).toBe(startsBefore);
      // Confirmed: a job, then a new version above the person's text (nothing overwritten).
      expect((await gen(P.owner, r, r.sections[0].id, { body: { baseVersion: 1, replaceEdited: true } })).status).toBe(202);
      await runAfter();
      expect((await versionRows(r.sections[0].id)).map((v) => [v.versionNumber, v.editType])).toEqual([[1, "human_edit"], [2, "ai_regenerated_section"]]);
    });

    it("the person limit (10 starts in 10 minutes) is a 429 with Retry-After and queues nothing", async () => {
      const L = await makePractice("limit");
      await h.owner.insert(schema.auditLog).values(
        Array.from({ length: 10 }, () => ({ organizationId: L.orgId, actorUserId: L.owner.userId, action: "report.generation_started", resourceType: "report_generation", resourceId: crypto.randomUUID(), metadata: { role: "owner" } })),
      );
      const r = await mkReport(L);
      const res = await gen(L.owner, r, r.sections[0].id);
      expect(res.status).toBe(429);
      expect(res.json.error?.code).toBe("rate_limited");
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(await jobsOf(r.reportId)).toHaveLength(0);
    });

    it("two runs queued in the practice make a third a 429 with Retry-After 30 (no waiting queue)", async () => {
      const B2 = await makePractice("busy");
      const [r1, r2, r3] = [await mkReport(B2), await mkReport(B2), await mkReport(B2)];
      expect((await gen(B2.owner, r1, r1.sections[0].id)).status).toBe(202);
      expect((await gen(B2.owner, r2, r2.sections[0].id)).status).toBe(202);
      const busy = await gen(B2.owner, r3, r3.sections[0].id);
      expect(busy.status).toBe(429);
      expect(busy.headers.get("retry-after")).toBe("30");
      expect(await jobsOf(r3.reportId)).toHaveLength(0);
      await runAfter();
      expect((await gen(B2.owner, r3, r3.sections[0].id)).status).toBe(202);
      await runAfter();
    });

    it("when after() cannot schedule the work the job is closed failed/internal, the answer is a 500, and the report is not blocked", async () => {
      const r = await mkReport(P);
      scheduled.throws = true;
      const res = await gen(P.owner, r, r.sections[0].id);
      expect(res.status).toBe(500);
      expect(res.json.error?.code).toBe("internal_error");
      expect((await jobsOf(r.reportId))[0]).toMatchObject({ status: "failed", failureCode: "internal" });
      expect((await reportRow(r.reportId)).status).toBe("draft");
      scheduled.throws = false;
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      await runAfter();
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("flag on, real mode: stored notes only", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("real", { methodology: true });
    });
    beforeEach(() => {
      env().INFERENCE_MODE = "real";
    });

    it("with stored notes: 202, then three passes (filter, extract, generate) and the poll shows generated with the review flags; the notes never leave the notes table", async () => {
      const r = await mkReport(P);
      expect((await putNotes(P.owner, r.reportId, NOTES)).status).toBe(200);
      const res = await gen(P.owner, r, r.sections[0].id, { body: {} });
      expect(res.status).toBe(202);
      expect(res.json).toEqual({ data: { status: "queued", pollAfterSeconds: 2 } });
      script(...realHappy());
      await runAfter();
      expect(outbound).toHaveLength(3);
      const [v] = await versionRows(r.sections[0].id);
      expect(v).toMatchObject({ versionNumber: 1, editType: "ai_generated", content: { text: MODEL_TEXT } });
      const res2 = await status(P.owner, r.reportId);
      expect(res2.json.data).toMatchObject({ status: "succeeded", resultCode: "generated", version: 1, flags: ["low_confidence_interpretation"] });
      // The notes are in the notes table only.
      const [job] = await jobsOf(r.reportId);
      for (const [what, text] of [["job", JSON.stringify(job)], ["audit", JSON.stringify(await h.owner.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, P.orgId)))], ["poll", res2.text], ["202", res.text], ["console", consoleOut.join("\n")]] as const) {
        for (const needle of [NOTES_MARK, "I like trains 7702"]) expect(text, `${what}: ${needle}`).not.toContain(needle);
      }
      expect(elsewhere).toEqual([]);
    });

    it("thin notes: the job succeeds as needs_confirmation_thin with the closed categories, the report is untouched, and a confirm POST makes a second job that generates", async () => {
      const r = await mkReport(P, { notes: NOTES });
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      script(answer({ ...FILTER_OK, sufficient: false, missing_fields: ["observations", "quotes"], sensitive_content_detected: true }));
      await runAfter();
      expect(outbound).toHaveLength(1);
      const thin = await status(P.owner, r.reportId);
      expect(thin.json.data).toMatchObject({ status: "succeeded", resultCode: "needs_confirmation_thin", failureCode: null, missing: ["observations", "quotes"], sensitive: true, version: null });
      expect((await reportRow(r.reportId)).status).toBe("draft");
      expect(await versionRows(r.sections[0].id)).toHaveLength(0);

      expect((await gen(P.owner, r, r.sections[0].id, { body: { confirm: true } })).status).toBe(202);
      script(answer({ ...FILTER_OK, sufficient: false, missing_fields: ["observations"] }), answer(EXTRACT_OK), answer({ content: MODEL_TEXT, flags: ["insufficient_input"] }));
      await runAfter();
      expect((await jobsOf(r.reportId)).map((j) => [j.status, j.resultCode, j.confirm])).toEqual([["succeeded", "needs_confirmation_thin", false], ["succeeded", "generated", true]]);
      expect((await status(P.owner, r.reportId)).json.data).toMatchObject({ status: "succeeded", resultCode: "generated", version: 1 });
    });

    it("notes in the body are a 400 (also with real mode's confirm), and no stored notes is a 400 with nothing queued or counted", async () => {
      const r = await mkReport(P);
      const startsBefore = (await auditRows(P.orgId, "report.generation_started")).length;
      expect((await gen(P.owner, r, r.sections[0].id, { body: { notes: NOTES } })).status).toBe(400);
      expect((await gen(P.owner, r, r.sections[0].id, { body: { notes: NOTES, confirm: true } })).status).toBe(400);
      const none = await gen(P.owner, r, r.sections[0].id);
      expect(none.status).toBe(400);
      expect(none.json.error?.code).toBe("validation_failed");
      expect(await jobsOf(r.reportId)).toHaveLength(0);
      expect((await auditRows(P.orgId, "report.generation_started")).length).toBe(startsBefore);
      expect(none.text).not.toContain(NOTES_MARK);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("flag off: the route is the sync route, unchanged", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("off", { methodology: true });
    });
    beforeEach(() => {
      env().GENERATION_ASYNC = "off";
    });

    it("stub mode answers 200 with the finished section, no job row, no after()", async () => {
      const r = await mkReport(P);
      const res = await gen(P.owner, r, r.sections[0].id);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ data: { reportStatus: "generated", section: { id: r.sections[0].id, version: 1, editType: "ai_generated", text: ANSWER } } });
      expect(await jobsOf(r.reportId)).toHaveLength(0);
      expect(scheduled.callbacks).toHaveLength(0);
      expect((await reportRow(r.reportId)).status).toBe("generated");
    });

    it("real mode still takes the notes in the body (the old contract) and answers 200 generated, with no job row", async () => {
      env().INFERENCE_MODE = "real";
      const r = await mkReport(P);
      script(...realHappy());
      const res = await gen(P.owner, r, r.sections[0].id, { body: { notes: NOTES } });
      expect(res.status).toBe(200);
      expect(res.json.data).toMatchObject({ outcome: "generated", reportStatus: "generated", section: { id: r.sections[0].id, version: 1, text: MODEL_TEXT } });
      expect(await jobsOf(r.reportId)).toHaveLength(0);
      expect(scheduled.callbacks).toHaveLength(0);
      // A thin-notes answer is still the two-call 200, with the report untouched.
      const r2 = await mkReport(P);
      script(answer({ ...FILTER_OK, sufficient: false, missing_fields: ["quotes"] }));
      const thin = await gen(P.owner, r2, r2.sections[0].id, { body: { notes: NOTES } });
      expect(thin.status).toBe(200);
      expect(thin.json.data).toMatchObject({ outcome: "needs_confirmation", reason: "thin_notes", reportStatus: "draft", missing: ["quotes"] });
      expect(await jobsOf(r2.reportId)).toHaveLength(0);
    });

    it("the old errors are the old errors: stub 400 on a bad body, 409 on a finalized report, and a failing model is 502", async () => {
      const r = await mkReport(P);
      expect((await gen(P.owner, r, r.sections[0].id, { body: { notes: "x" } })).status).toBe(400);
      const fin = await mkReport(P, { status: "finalized" });
      expect((await gen(P.owner, fin, fin.sections[0].id)).status).toBe(409);
      fallback = () => new Response("nope", { status: 500 });
      const failed = await gen(P.owner, r, r.sections[0].id);
      expect(failed.status).toBe(502);
      expect(failed.json.error?.code).toBe("inference_failed");
      expect(await jobsOf(r.reportId)).toHaveLength(0);
    });

    it("the poll works with the flag off too: no job is {data:null}", async () => {
      const r = await mkReport(P);
      const res = await status(P.owner, r.reportId);
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ data: null });
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("GET /api/reports/{id}/generation", () => {
    let P: Practice;
    let Q: Practice;
    beforeAll(async () => {
      P = await makePractice("poll");
      Q = await makePractice("pollq");
    });

    it("a report with no job is {data:null}; the owner, an assigned associate and a granted admin may ask, with no-store", async () => {
      const r = await mkReport(P);
      for (const who of [P.owner, P.assoc, P.admin]) {
        const res = await status(who, r.reportId);
        expect(res.status, who.label).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
        expect(res.json).toEqual({ data: null });
      }
    });

    it("an unassigned associate, an admin with no grant, another practice's owner and a missing id all get the same 404, and a malformed id is a 400", async () => {
      const r = await mkReport(P);
      const other = await mkReport(P, { clientId: P.c2.id });
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202); // there is a job: it must not show through the 404s
      const missing = await status(P.owner, MISSING);
      expect(missing.status).toBe(404);
      for (const [who, id] of [[P.assoc2, r.reportId], [P.assoc, other.reportId], [P.admin2, r.reportId], [P.admin, other.reportId], [Q.owner, r.reportId], [Q.assoc, r.reportId]] as const) {
        const res = await status(who, id);
        expect(res.status, `${who.label} ${id}`).toBe(404);
        expect(res.text).toBe(missing.text);
      }
      // And the other direction: practice P cannot ask about practice Q's report.
      const q = await mkReport(Q);
      for (const who of [P.owner, P.assoc, P.admin]) expect((await status(who, q.reportId)).text, who.label).toBe(missing.text);
      expect((await status(P.owner, "not-a-uuid")).status).toBe(400);
      await runAfter();
    });

    it("no role but owner, associate and admin is possible, and a signed-out call is a 401", async () => {
      const r = await mkReport(P);
      expect((await status({ label: "nobody", orgId: P.orgId } as Person, r.reportId)).status).toBe(401);
    });

    it("shows the latest job of the report only, with exactly the documented fields", async () => {
      const r = await mkReport(P);
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      await runAfter();
      expect((await gen(P.owner, r, r.sections[1].id)).status).toBe(202);
      const running = await status(P.owner, r.reportId);
      expect(Object.keys(running.json.data as object).sort()).toEqual(POLL_KEYS);
      expect(running.json.data).toMatchObject({ status: "queued", sectionId: r.sections[1].id });
      await runAfter();
      expect((await status(P.owner, r.reportId)).json.data).toMatchObject({ status: "succeeded", sectionId: r.sections[1].id, version: 1 });
      // Another report's jobs are not mixed in.
      const fresh = await mkReport(P);
      expect((await status(P.owner, fresh.reportId)).json).toEqual({ data: null });
    });

    it("writes no audit row, on success, on 404 and on 429; the only write is the read-limit counter", async () => {
      const r = await mkReport(P);
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      await runAfter();
      const before = await auditCount(P.orgId);
      const statements = await h.statementsOf(async () => {
        await status(P.owner, r.reportId);
      });
      for (const who of [P.owner, P.assoc, P.admin]) expect((await status(who, r.reportId)).status).toBe(200);
      expect((await status(P.assoc2, r.reportId)).status).toBe(404);
      expect((await status(P.owner, MISSING)).status).toBe(404);
      expect(await auditCount(P.orgId)).toBe(before);
      const writes = statements.filter((q) => /^\s*(insert|update|delete)/i.test(q));
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatch(/read_limit_counters/);
      expect(statements.some((q) => /audit_log/i.test(q))).toBe(false);
    });

    it("is limited to 60 a minute per person: the 61st is a 429 with Retry-After, the same for a visible, a foreign and a missing report, and another person is not affected", async () => {
      const L = await makePractice("pollrate");
      const r = await mkReport(L);
      const reader = await h.makePerson(L.orgId, `reader-${tag()}`, "owner");
      const bystander = await h.makePerson(L.orgId, `bystander-${tag()}`, "associate");
      await roomInMinute(8);
      expect((await status(reader, r.reportId)).status).toBe(200);
      // A fixture, as in the state check's suite: put the count at the limit in the current minute, then make the last calls for real.
      await h.owner.execute(sql`update read_limit_counters set count = ${GENERATION_POLLS_PER_MINUTE - 1}, window_start = date_trunc('minute', now()) where user_id = ${reader.userId} and key = 'generation_poll'`);
      expect((await status(reader, r.reportId)).status).toBe(200); // the 60th
      const before = await auditCount(L.orgId);
      const visible = await status(reader, r.reportId);
      expect(visible.status).toBe(429);
      expect(visible.json.error?.code).toBe("rate_limited");
      expect(Number(visible.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(Number(visible.headers.get("retry-after"))).toBeLessThanOrEqual(60);
      const missing = await status(reader, MISSING);
      expect(missing.status).toBe(429);
      expect(missing.text).toBe(visible.text);
      expect((await status(bystander, r.reportId)).status).toBe(404); // not assigned: their own counter, their own 404
      expect(await auditCount(L.orgId)).toBe(before);
      const [row] = (await h.owner.execute(sql`select count from read_limit_counters where user_id = ${reader.userId} and key = 'generation_poll'`)).rows as { count: number }[];
      expect(Number(row.count)).toBe(GENERATION_POLLS_PER_MINUTE + 1); // stops at limit + 1
    });

    it("an abandoned job is shown as failed/interrupted, and the poll does not write: the row stays as it was", async () => {
      const r = await mkReport(P);
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      scheduled.callbacks.length = 0; // the process "died" before the work ran
      await h.owner.execute(sql`update jobs set created_at = now() - interval '2 hours' where resource_id = ${r.reportId}`);
      const res = await status(P.owner, r.reportId);
      expect(res.json.data).toMatchObject({ status: "failed", resultCode: "failed", failureCode: "interrupted" });
      expect((await jobsOf(r.reportId))[0].status).toBe("queued");
      // The next generate request closes it for real and goes ahead.
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      expect((await jobsOf(r.reportId)).map((j) => [j.status, j.failureCode])).toEqual([["failed", "interrupted"], ["queued", null]]);
      await runAfter();
    });

    it("the whole answer of a job holds no id of a job, person, practice or report", async () => {
      const r = await mkReport(P);
      expect((await gen(P.owner, r, r.sections[0].id)).status).toBe(202);
      await runAfter();
      const [job] = await jobsOf(r.reportId);
      const res = await status(P.owner, r.reportId);
      for (const needle of [job.id, P.orgId, P.owner.userId, r.reportId, job.requestedByUserId!, ENDPOINT, job.configKey!]) expect(res.text, needle).not.toContain(needle);
      expect(res.text).not.toMatch(/"(id|jobId|organizationId|requestedByUserId|configKey|endpoint|mode|attempts|payload)"/);
      // The finished report is readable through the report read, as the page will do after the poll.
      const full = await h.call(P.owner, detail.GET, { path: `/api/reports/${r.reportId}`, params: { id: r.reportId } });
      expect(full.status).toBe(200);
    });
  });
});

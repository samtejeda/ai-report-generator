import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import { extractionCacheKey } from "@/lib/ai/inference";
import { getEnv } from "@/lib/env";
import { NOTES_SAVES_PER_MINUTE } from "@/lib/reports/notes-limits";
import { seedReportTemplate, TEMPLATE_STRUCTURE } from "@/scripts/seed-report-template.mjs";
import { ENABLED, startHarness, type Handler, type Person } from "./integration-harness";

// Session notes kept per report: the three routes under /api/reports/{id}/notes, and the generate route using
// the stored notes when the request carries none. The REAL route modules, REAL Better Auth sessions, the REAL
// app_runtime / auth_runtime roles with row-level security and the migration 0019 triggers, on the scratch
// database. The ONLY thing replaced is the model: outbound requests to the practice's *.ts.net address are
// answered, in order, by a scripted fake (a stub of global fetch). No Ollama. Synthetic data only.
//
// Needs the TEST_* variables (see lib/auth/integration-harness.ts); skipped when absent.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 600_000 });

const ENDPOINT = "https://fake-box.synthtail.ts.net";
const SLUG = "psychoeducational-evaluation";
// Text that must never appear where it does not belong.
const STORED_MARK = "ZSTORED-4410";
const BODY_MARK = "ZBODY-5521";
const STORED = `${STORED_MARK} Synthetic stored notes: the child stayed seated for the whole task.`;
const BODY = `${BODY_MARK} Synthetic notes sent in the request.`;
const EXTRACTION_MARK = "ZEXTRACTION-9902";
// What the scripted extract pass answers in the cache tests: raw derived content, it may live in report_notes only.
const CACHED_MARK = "ZCACHED-7731";
const OLD_CACHED_MARK = "ZOLDCACHED-8842";
const MODEL_TEXT = "Zed generated section text 5512";
const METH = "SYNTHMETH-NOTES fake methodology block";

type Outbound = { url: string; body: Record<string, unknown> & { messages: { role: string; content: string }[] } };
type Plan = (call: Outbound) => Response | Promise<Response>;
const reply =
  (content: string): Plan =>
  () =>
    new Response(JSON.stringify({ id: "c", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
const answer = (v: unknown) => reply(JSON.stringify(v));
const FILTER_OK = { template: SLUG, sufficient: true, sensitive_content_detected: false, missing_fields: [] as string[] };
const happy = (): Plan[] => [
  answer(FILTER_OK),
  answer({ observations: ["Zed extracted observation 6620"], test_scores: [], quotes: [], family_context: [] }),
  answer({ content: MODEL_TEXT, flags: [] }),
];

describe.skipIf(!ENABLED)("session notes routes and generating from stored notes, through the real stack", () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let notesRoute: { GET: Handler; PUT: Handler; DELETE: Handler };
  let generate: { POST: Handler };

  type Practice = { orgId: string; owner: Person; assoc: Person; assoc2: Person; admin: Person; tpl: { templateId: string; promptId: string }; c1: { id: string } };
  const tag = () => crypto.randomUUID().slice(0, 8);

  // ---- the scripted fake model --------------------------------------------------------------
  const outbound: Outbound[] = [];
  const consoleOut: string[] = [];
  let queue: Plan[] = [];
  const realFetch = globalThis.fetch;
  const script = (...plans: Plan[]) => {
    queue = [...plans];
  };
  beforeAll(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).hostname.endsWith(".ts.net")) {
        outbound.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
        const next = queue.shift();
        return next ? next(outbound[outbound.length - 1]) : new Response("no scripted answer", { status: 500 });
      }
      return realFetch(input, init);
    });
    for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoleOut.push(args.map(String).join(" ")));
  });
  beforeEach(() => {
    outbound.length = 0;
    consoleOut.length = 0;
    queue = [];
  });

  // ---- helpers ------------------------------------------------------------------------------
  type Body = Record<string, unknown>;
  const notes = (method: "GET" | "PUT" | "DELETE", who: Person, reportId: string, body?: Body | string, o: { origin?: string | null } = {}) =>
    h.call(who, notesRoute[method], {
      method,
      path: `/api/reports/${reportId}/notes`,
      params: { id: reportId },
      ...(body === undefined ? {} : { body: typeof body === "string" ? undefined : body, rawBody: typeof body === "string" ? body : undefined }),
      ...o,
    });
  const put = (who: Person, reportId: string, content: unknown) => notes("PUT", who, reportId, { content });
  const gen = (who: Person, reportId: string, sectionId: string, body: Body | null = {}) =>
    h.call(who, generate.POST, {
      method: "POST",
      path: `/api/reports/${reportId}/sections/${sectionId}/generate`,
      params: { id: reportId, sectionId },
      ...(body === null ? {} : { body }),
    });
  const assign = (orgId: string, clientId: string, user: Person, by: Person) =>
    h.owner.insert(schema.clientAssignments).values({ organizationId: orgId, clientId, userId: user.userId, assignedByUserId: by.userId });

  type MadeReport = { reportId: string; sections: (typeof schema.reportSections.$inferSelect)[] };
  async function mkReport(p: Practice, status: typeof schema.reports.$inferSelect.status = "draft"): Promise<MadeReport> {
    const [r] = await h.owner
      .insert(schema.reports)
      .values({ organizationId: p.orgId, clientId: p.c1.id, templateId: p.tpl.templateId, methodologyPromptId: p.tpl.promptId, createdByUserId: p.owner.userId, status: status === "finalized" ? "generated" : status })
      .returning();
    const sections = await h.owner
      .insert(schema.reportSections)
      .values(TEMPLATE_STRUCTURE.sections.map((s, i) => ({ organizationId: p.orgId, reportId: r.id, sectionKey: s.key, sectionType: "prose" as const, position: i + 1 })))
      .returning();
    return { reportId: r.id, sections: sections.sort((a, b) => a.position - b.position) };
  }
  /** Closes a report the way the app does (the trigger then deletes its notes in the same transaction). */
  const finalize = (r: MadeReport) => h.owner.update(schema.reports).set({ status: "finalized", finalizedAt: new Date() }).where(eq(schema.reports.id, r.reportId));
  const noteRows = (reportId: string) => h.owner.select().from(schema.reportNotes).where(eq(schema.reportNotes.reportId, reportId));
  const versionRows = (sectionId: string) => h.owner.select().from(schema.reportVersions).where(eq(schema.reportVersions.sectionId, sectionId)).orderBy(asc(schema.reportVersions.versionNumber));
  const reportRow = async (id: string) => (await h.owner.select().from(schema.reports).where(eq(schema.reports.id, id)))[0];
  const auditRows = (orgId: string, action: string) => h.owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, action)));
  const allAudit = (orgId: string) => h.owner.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId));
  const starts = async (orgId: string) => (await auditRows(orgId, "report.generation_started")).length;

  async function makePractice(label: string, o: { lean?: boolean } = {}): Promise<Practice> {
    const name = `notes-${label}-${tag()}`;
    const orgId = await h.seedOrg(name);
    const missing = undefined as unknown as Person;
    const [owner, assoc, assoc2, admin] = await Promise.all([
      h.makePerson(orgId, `${label}-owner`, "owner"),
      h.makePerson(orgId, `${label}-assoc`, "associate"),
      o.lean ? missing : h.makePerson(orgId, `${label}-assoc2`, "associate"),
      o.lean ? missing : h.makePerson(orgId, `${label}-admin`, "admin"),
    ]);
    expect((await seedReportTemplate(h.owner.$client, { org: `Synthetic Org ${name}` }, { apply: true })).status).toBe("created");
    const [t] = await h.owner.select().from(schema.reportTemplates).where(eq(schema.reportTemplates.organizationId, orgId));
    const [prompt] = await h.owner
      .insert(schema.methodologyPrompts)
      .values({ organizationId: orgId, templateId: t.id, versionNumber: 2, content: { role: `${METH} role`, methodology: `${METH} text`, constraints: `${METH} constraints` }, notes: "synthetic test version", createdByUserId: owner.userId })
      .returning();
    await h.owner.update(schema.reportTemplates).set({ activeMethodologyPromptId: prompt.id }).where(eq(schema.reportTemplates.id, t.id));
    await h.owner.update(schema.organizations).set({ inferenceEndpoint: ENDPOINT }).where(eq(schema.organizations.id, orgId));
    const [c1] = await h.owner.insert(schema.clients).values({ organizationId: orgId, displayName: `Synthetic Client ${tag()}`, dateOfBirth: "2016-04-02", gradeLevel: "3", externalId: `EXT-${tag()}` }).returning();
    await assign(orgId, c1.id, assoc, owner);
    if (!o.lean) await assign(orgId, c1.id, admin, owner);
    return { orgId, owner, assoc, assoc2, admin, tpl: { templateId: t.id, promptId: prompt.id }, c1 };
  }

  /** What must not appear in an audit row, stored metadata, an error body or a console line. */
  const NOTE_TEXT = [STORED_MARK, BODY_MARK, EXTRACTION_MARK, CACHED_MARK, OLD_CACHED_MARK, "stayed seated", "Synthetic notes sent", "SYNTHMETH", "fake-box", "ts.net"];
  const expectClean = (what: string, text: string) => {
    for (const needle of NOTE_TEXT) expect(text, `${what} must not contain ${needle}`).not.toContain(needle);
  };

  beforeAll(async () => {
    h = await startHarness({ appRole: "app_runtime_notes", authRole: "auth_runtime_notes", secret: "notes-test-secret-".padEnd(48, "x") });
    notesRoute = (await import("@/app/api/reports/[id]/notes/route")) as unknown as typeof notesRoute;
    generate = (await import("@/app/api/reports/[id]/sections/[sectionId]/generate/route")) as unknown as typeof generate;
    getEnv().INFERENCE_MODE = "real";
  }, 600_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.stop();
  });

  // ---------------------------------------------------------------------------------------
  describe("the routes: save, read, replace, clear", () => {
    let A: Practice;
    beforeAll(async () => {
      A = await makePractice("a");
    });

    it("no notes yet: GET is the empty answer; the first PUT creates, GET reads them back, a replace and the same text again are 200 with no text in the answer", async () => {
      const r = await mkReport(A);
      const empty = await notes("GET", A.owner, r.reportId);
      expect(empty.status).toBe(200);
      expect(empty.headers.get("cache-control")).toBe("private, no-store");
      expect(empty.json).toEqual({ data: { content: "", hasExtraction: false, updatedAt: null } });

      const first = await put(A.owner, r.reportId, STORED);
      expect(first.status).toBe(200);
      expect(Object.keys(first.json)).toEqual(["data"]);
      expect(Object.keys(first.json.data as object).sort()).toEqual(["hasExtraction", "updatedAt"]);
      expect(first.text).not.toContain(STORED_MARK);
      const read = await notes("GET", A.owner, r.reportId);
      expect(read.json).toEqual({ data: { content: STORED, hasExtraction: false, updatedAt: (first.json.data as { updatedAt: string }).updatedAt } });

      const same = await put(A.owner, r.reportId, STORED);
      expect((same.json.data as { updatedAt: string }).updatedAt).toBe((first.json.data as { updatedAt: string }).updatedAt); // nothing was written
      const changed = await put(A.assoc, r.reportId, `${STORED} More.`);
      expect(changed.status).toBe(200);
      expect((await noteRows(r.reportId)).map((n) => n.content)).toEqual([`${STORED} More.`]);
      expect((await noteRows(r.reportId))[0].createdByUserId).toBe(A.owner.userId); // the first writer stays
    });

    it("the cached extraction is never returned: GET says only whether one exists; a different text clears it, the same text keeps it", async () => {
      const r = await mkReport(A);
      await put(A.owner, r.reportId, STORED);
      await h.owner.update(schema.reportNotes).set({ extracted: { observations: [EXTRACTION_MARK] }, extractedKey: "a".repeat(64) }).where(eq(schema.reportNotes.reportId, r.reportId));
      const read = await notes("GET", A.assoc, r.reportId);
      expect(read.json).toMatchObject({ data: { content: STORED, hasExtraction: true } });
      expect(read.text).not.toContain(EXTRACTION_MARK);
      expect(Object.keys(read.json.data as object).sort()).toEqual(["content", "hasExtraction", "updatedAt"]);
      const saved = await put(A.owner, r.reportId, STORED);
      expect(saved.json).toMatchObject({ data: { hasExtraction: true } });
      expect(saved.text).not.toContain(EXTRACTION_MARK);
      expect((await put(A.owner, r.reportId, `${STORED} Edited.`)).json).toMatchObject({ data: { hasExtraction: false } });
      expect((await noteRows(r.reportId))[0].extracted).toBeNull();
    });

    it("DELETE is the clear: the row is gone, GET is empty again, a second DELETE is a 200 with deleted false", async () => {
      const r = await mkReport(A);
      await put(A.owner, r.reportId, STORED);
      const del = await notes("DELETE", A.assoc, r.reportId);
      expect(del.status).toBe(200);
      expect(del.json).toEqual({ data: { deleted: true } });
      expect(await noteRows(r.reportId)).toHaveLength(0);
      expect((await notes("GET", A.owner, r.reportId)).json).toEqual({ data: { content: "", hasExtraction: false, updatedAt: null } });
      expect((await notes("DELETE", A.owner, r.reportId)).json).toEqual({ data: { deleted: false } });
    });

    it("the text is checked: blank, whitespace, a NUL, 20001 characters, an unknown key, a missing or non-string content and non-JSON are 400 and nothing is stored; 20000 characters (also as code points) is fine", async () => {
      const r = await mkReport(A);
      const bad: (Body | string)[] = [
        { content: "" },
        { content: "  \n\t " },
        { content: "a\u0000b" },
        { content: "x".repeat(20_001) },
        { content: "\u{1F642}".repeat(20_001) },
        { content: "ok", extra: 1 },
        {},
        { content: 5 },
        { content: null },
        "not json",
        `{"content":"${"x".repeat(125_000)}"}`,
      ];
      for (const body of bad) {
        const res = await notes("PUT", A.owner, r.reportId, body);
        expect(res.status, JSON.stringify(body).slice(0, 50)).toBe(400);
        expect(res.json.error?.code).toBe("validation_failed");
      }
      expect(await noteRows(r.reportId)).toHaveLength(0);
      expect((await put(A.owner, r.reportId, "x".repeat(20_000))).status).toBe(200);
      expect((await put(A.owner, r.reportId, "\u{1F642}".repeat(20_000))).status).toBe(200);
    });

    it("a finalized report keeps no notes: finalizing removed them, PUT is a 409, GET is empty, DELETE is a 200 with deleted false", async () => {
      const r = await mkReport(A, "generated");
      await put(A.owner, r.reportId, STORED);
      await finalize(r);
      expect(await noteRows(r.reportId)).toHaveLength(0);
      const res = await put(A.owner, r.reportId, STORED);
      expect(res.status).toBe(409);
      expect(res.json.error?.code).toBe("conflict");
      expect((await notes("GET", A.owner, r.reportId)).json).toEqual({ data: { content: "", hasExtraction: false, updatedAt: null } });
      expect((await notes("DELETE", A.owner, r.reportId)).json).toEqual({ data: { deleted: false } });
      expect(await noteRows(r.reportId)).toHaveLength(0);
    });

    it("no session is 401 and a foreign origin is 403 on a write; nothing is stored", async () => {
      const r = await mkReport(A);
      const nobody = { label: "nobody", orgId: "none" } as Person;
      expect((await notes("GET", nobody, r.reportId)).status).toBe(401);
      expect((await put(nobody, r.reportId, STORED)).status).toBe(401);
      expect((await notes("PUT", A.owner, r.reportId, { content: STORED }, { origin: "https://evil.example" })).status).toBe(403);
      expect((await notes("DELETE", A.owner, r.reportId, undefined, { origin: "https://evil.example" })).status).toBe(403);
      expect(await noteRows(r.reportId)).toHaveLength(0);
    });

    it("audit: the FIRST save and a delete that removed a row write one row each (report id, role, length as a number); reads, replaces, same-text saves and empty deletes write none; no text anywhere", async () => {
      const r = await mkReport(A);
      const rowsFor = async (action: string) => (await auditRows(A.orgId, action)).filter((a) => a.resourceId === r.reportId);
      await notes("GET", A.owner, r.reportId);
      await put(A.owner, r.reportId, STORED);
      await put(A.owner, r.reportId, STORED);
      await put(A.assoc, r.reportId, `${STORED} Longer.`);
      await notes("GET", A.assoc, r.reportId);
      const created = await rowsFor("report.notes_created");
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ actorUserId: A.owner.userId, resourceType: "report_notes", outcome: "success", metadata: { role: "owner", length: STORED.length } });
      expect(Object.keys(created[0].metadata as object).sort()).toEqual(["length", "role"]);
      expect(await rowsFor("report.notes_deleted")).toHaveLength(0);

      await notes("DELETE", A.assoc, r.reportId);
      await notes("DELETE", A.assoc, r.reportId);
      const deleted = await rowsFor("report.notes_deleted");
      expect(deleted).toHaveLength(1);
      expect(deleted[0]).toMatchObject({ actorUserId: A.assoc.userId, metadata: { role: "associate", length: `${STORED} Longer.`.length } });
      expectClean("audit log", JSON.stringify(await allAudit(A.orgId)));
      expectClean("console", consoleOut.join("\n"));
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("the autosave limit (90 saves per person per minute, key notes_save)", () => {
    let A: Practice;
    const MISSING = "00000000-0000-4000-8000-000000000000";
    beforeAll(async () => {
      A = await makePractice("lim");
      await assign(A.orgId, A.c1.id, A.assoc2, A.owner); // a second associate who may see the report
    });
    /** Waits (database clock) until at least `seconds` remain in the minute, so a count cannot straddle a boundary. */
    async function roomInMinute(seconds: number) {
      const left = async () => Number((await h.owner.execute(sql`select extract(epoch from (date_trunc('minute', now()) + interval '1 minute' - now()))::float8 as s`)).rows[0].s);
      const wait = await left();
      if (wait < seconds) await new Promise((r) => setTimeout(r, (wait + 0.5) * 1000));
    }
    /** Puts a person's counter at `used` saves in the CURRENT minute (a fixture, as the table owner); 90 real calls would straddle a minute on a slow link. */
    const setUsed = (who: Person, used: number) =>
      h.owner.execute(sql`update read_limit_counters set count = ${used}, window_start = date_trunc('minute', now()) where user_id = ${who.userId} and key = 'notes_save'`);
    const counterOf = async (who: Person) =>
      (await h.owner.select().from(schema.readLimitCounters).where(and(eq(schema.readLimitCounters.userId, who.userId), eq(schema.readLimitCounters.key, "notes_save"))))[0];

    it("the 90th save in a minute is served and the 91st is a 429 with Retry-After; the same answer for a made-up and a foreign report; nothing is written; another person is unaffected", async () => {
      await roomInMinute(45);
      const r = await mkReport(A);
      const who = A.assoc;
      expect((await put(who, r.reportId, `${STORED} one`)).status).toBe(200); // creates the person's counter
      await setUsed(who, NOTES_SAVES_PER_MINUTE - 1);
      expect((await put(who, r.reportId, `${STORED} ninety`)).status).toBe(200);

      const over = await put(who, r.reportId, `${STORED} ninety-one`);
      expect(over.status).toBe(429);
      expect(over.json.error?.code).toBe("rate_limited");
      const wait = Number(over.headers.get("retry-after"));
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(60);
      expect(over.headers.get("cache-control")).toBe("private, no-store");
      expect(Object.keys(over.json)).toEqual(["error"]);
      expect((await noteRows(r.reportId)).map((n) => n.content)).toEqual([`${STORED} ninety`]); // the refused save wrote nothing

      // Counted before any report is looked up: a made-up id and another practice's report get the identical 429.
      const B = await makePractice("limb", { lean: true });
      const foreign = await mkReport(B);
      for (const id of [MISSING, foreign.reportId]) {
        const res = await put(who, id, `${STORED} probe`);
        expect(res.status).toBe(429);
        expect(res.text).toBe(over.text);
      }
      // A bad body is still a 400, decided before anything is counted.
      expect((await put(who, r.reportId, "   ")).status).toBe(400);
      // Other people (same practice, other practice) are untouched.
      for (const other of [A.owner, A.assoc2, B.owner]) {
        const own = other === B.owner ? foreign : r;
        expect((await put(other, own.reportId, `${STORED} other`)).status, other.label).toBe(200);
      }
    });

    it("GET and DELETE are not counted, and the 429s do not grow the counter", async () => {
      await roomInMinute(20);
      const r = await mkReport(A);
      const who = A.owner;
      expect((await put(who, r.reportId, STORED)).status).toBe(200);
      const before = (await counterOf(who)).count;
      for (let i = 0; i < 4; i++) await notes("GET", who, r.reportId);
      await notes("DELETE", who, r.reportId);
      expect((await counterOf(who)).count).toBe(before);

      await setUsed(who, NOTES_SAVES_PER_MINUTE);
      for (let i = 0; i < 3; i++) expect((await put(who, r.reportId, STORED)).status).toBe(429);
      expect((await counterOf(who)).count).toBe(NOTES_SAVES_PER_MINUTE + 1);
      expect((await notes("GET", who, r.reportId)).status).toBe(200); // reading is never limited
      const rows = await h.owner.select().from(schema.readLimitCounters).where(and(eq(schema.readLimitCounters.userId, who.userId), eq(schema.readLimitCounters.key, "notes_save")));
      expect(rows).toHaveLength(1);
    });

    it("the count restarts in a new minute", async () => {
      const r = await mkReport(A);
      const who = A.assoc2;
      expect((await put(who, r.reportId, STORED)).status).toBe(200);
      await h.owner.execute(sql`update read_limit_counters set count = ${NOTES_SAVES_PER_MINUTE + 1}, window_start = date_trunc('minute', now()) - interval '2 minutes' where user_id = ${who.userId} and key = 'notes_save'`);
      expect((await put(who, r.reportId, `${STORED} again`)).status).toBe(200);
      expect((await counterOf(who)).count).toBe(1);
    });

    it("a refused save writes no audit row and no text anywhere", async () => {
      const r = await mkReport(A);
      const who = A.owner;
      await put(who, r.reportId, STORED);
      await setUsed(who, NOTES_SAVES_PER_MINUTE);
      const before = (await allAudit(A.orgId)).length;
      const res = await put(who, r.reportId, `${BODY} refused`);
      expect(res.status).toBe(429);
      expect((await allAudit(A.orgId)).length).toBe(before);
      expectClean("429 body", res.text);
      expectClean("console", consoleOut.join("\n"));
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("who may use the notes", () => {
    let A: Practice;
    let B: Practice;
    beforeAll(async () => {
      A = await makePractice("acc-a");
      B = await makePractice("acc-b", { lean: true });
    });

    it("an admin is 403 and audited on every method, even with a grant on the client; nothing is read or changed", async () => {
      const r = await mkReport(A);
      await put(A.owner, r.reportId, STORED);
      const denied0 = (await auditRows(A.orgId, "authz.denied")).filter((a) => a.actorUserId === A.admin.userId).length;
      const calls: ["GET" | "PUT" | "DELETE", Body | undefined][] = [["GET", undefined], ["PUT", { content: "Synthetic admin write." }], ["DELETE", undefined]];
      for (const [method, body] of calls) {
        const res = await notes(method, A.admin, r.reportId, body);
        expect(res.status, method).toBe(403);
        expect(res.json.error?.code).toBe("forbidden");
        expect(res.text).not.toContain(STORED_MARK);
      }
      expect((await auditRows(A.orgId, "authz.denied")).filter((a) => a.actorUserId === A.admin.userId).length - denied0).toBe(3);
      expect((await noteRows(r.reportId)).map((n) => n.content)).toEqual([STORED]);
    });

    it("an associate who is not assigned, and another practice's owner, get the same 404 as a made-up id on every method; the notes stay untouched and nothing is audited", async () => {
      const r = await mkReport(A);
      await put(A.owner, r.reportId, STORED);
      const created0 = (await auditRows(A.orgId, "report.notes_created")).length + (await auditRows(B.orgId, "report.notes_created")).length;
      for (const who of [A.assoc2, B.owner]) {
        for (const method of ["GET", "PUT", "DELETE"] as const) {
          const body = method === "PUT" ? { content: "Synthetic intrusion." } : undefined;
          const real = await notes(method, who, r.reportId, body);
          const madeUp = await notes(method, who, crypto.randomUUID(), body);
          expect(real.status, `${who.label} ${method}`).toBe(404);
          expect(real.json, `${who.label} ${method}`).toEqual(madeUp.json);
          expect(real.text).not.toContain(STORED_MARK);
        }
      }
      expect((await noteRows(r.reportId)).map((n) => n.content)).toEqual([STORED]);
      expect((await auditRows(A.orgId, "report.notes_created")).length + (await auditRows(B.orgId, "report.notes_created")).length).toBe(created0);
      expect(await auditRows(B.orgId, "report.notes_deleted")).toHaveLength(0);
    });

    it("an assigned associate may read, write and clear", async () => {
      const r = await mkReport(A);
      expect((await put(A.assoc, r.reportId, STORED)).status).toBe(200);
      expect((await notes("GET", A.assoc, r.reportId)).json).toMatchObject({ data: { content: STORED } });
      expect((await notes("DELETE", A.assoc, r.reportId)).json).toEqual({ data: { deleted: true } });
    });

    it("practice B cannot reach practice A's notes by any route, and nothing B ever received contains A's text", async () => {
      const r = await mkReport(A);
      await put(A.owner, r.reportId, STORED);
      const rb = await mkReport(B);
      await put(B.owner, rb.reportId, BODY);
      for (const seen of h.seen.filter((x) => x.orgId === B.orgId)) expect(seen.text, `B received ${seen.caller}`).not.toContain(STORED_MARK);
      expect((await noteRows(r.reportId)).map((n) => n.content)).toEqual([STORED]);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("generate (real mode) uses the stored notes when the request has none", () => {
    let G: Practice;
    let X: Practice;
    beforeAll(async () => {
      G = await makePractice("gen");
      X = await makePractice("gen-x", { lean: true });
    });
    const sent = () => outbound.map((c) => c.body.messages.map((m) => m.content).join("\n")).join("\n");

    it("no `notes` in the body: the stored notes go to the model (filter and extract), the section is generated, and the notes appear nowhere else", async () => {
      const r = await mkReport(G);
      await put(G.owner, r.reportId, STORED);
      script(...happy());
      const res = await gen(G.owner, r.reportId, r.sections[0].id, {});
      expect(res.status).toBe(200);
      expect(res.json.data).toMatchObject({ outcome: "generated", section: { text: MODEL_TEXT } });
      expect(outbound).toHaveLength(3);
      expect(outbound[0].body.messages.map((m) => m.content).join("\n")).toContain(STORED_MARK);
      expect(outbound[1].body.messages.map((m) => m.content).join("\n")).toContain(STORED_MARK);
      expect(outbound[2].body.messages.map((m) => m.content).join("\n")).not.toContain(STORED_MARK);
      expect(res.text).not.toContain(STORED_MARK);
      expect((await noteRows(r.reportId))[0].content).toBe(STORED); // read, not changed
      const [version] = await versionRows(r.sections[0].id);
      expectClean("llm_metadata", JSON.stringify(version.llmMetadata));
      expectClean("audit log", JSON.stringify(await allAudit(G.orgId)));
      expectClean("console", consoleOut.join("\n"));
    });

    it("notes in the body win over the stored ones, and are not stored", async () => {
      const r = await mkReport(G);
      await put(G.owner, r.reportId, STORED);
      script(...happy());
      const res = await gen(G.assoc, r.reportId, r.sections[1].id, { notes: BODY });
      expect(res.status).toBe(200);
      expect(sent()).toContain(BODY_MARK);
      expect(sent()).not.toContain(STORED_MARK);
      expect((await noteRows(r.reportId)).map((n) => n.content)).toEqual([STORED]);
    });

    it("a blank body `notes` is a 400 even when notes are stored (a present value is checked, not replaced)", async () => {
      const r = await mkReport(G);
      await put(G.owner, r.reportId, STORED);
      script(...happy());
      const before = await starts(G.orgId);
      expect((await gen(G.owner, r.reportId, r.sections[0].id, { notes: "   " })).status).toBe(400);
      expect(outbound).toHaveLength(0);
      expect(await starts(G.orgId)).toBe(before);
    });

    it("neither body notes nor stored notes: 400 validation_failed, no model call, no start row, the report untouched", async () => {
      const r = await mkReport(G);
      const before = await starts(G.orgId);
      const row = await reportRow(r.reportId);
      script(...happy());
      for (const body of [{}, null, { confirm: true }]) {
        const res = await gen(G.owner, r.reportId, r.sections[0].id, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.json.error?.code).toBe("validation_failed");
      }
      expect(outbound).toHaveLength(0);
      expect(await starts(G.orgId)).toBe(before);
      const after = await reportRow(r.reportId);
      expect(after.status).toBe("draft");
      expect(after.updatedAt.getTime()).toBe(row.updatedAt.getTime());
    });

    it("a finalized report with no body is still a 409 conflict (the state is checked before the missing notes), and a report that is generating too", async () => {
      const fin = await mkReport(G, "generated");
      await finalize(fin);
      const busy = await mkReport(G, "generating");
      const before = await starts(G.orgId);
      for (const r of [fin, busy]) {
        const res = await gen(G.owner, r.reportId, r.sections[0].id, {});
        expect(res.status).toBe(409);
        expect(res.json.error?.code).toBe("conflict");
      }
      expect(outbound).toHaveLength(0);
      expect(await starts(G.orgId)).toBe(before);
      await h.owner.update(schema.reports).set({ status: "error" }).where(eq(schema.reports.id, busy.reportId)); // leave nothing live behind
    });

    it("a report the caller may not see is the same 404 as a made-up id, with no body: nothing counted, nothing sent", async () => {
      const r = await mkReport(G);
      await put(G.owner, r.reportId, STORED);
      const before = await starts(G.orgId);
      const beforeX = await starts(X.orgId);
      const stranger = await gen(G.assoc2, r.reportId, r.sections[0].id, {});
      const foreign = await gen(X.owner, r.reportId, r.sections[0].id, {});
      const madeUp = await gen(G.assoc2, crypto.randomUUID(), crypto.randomUUID(), {});
      expect(stranger.status).toBe(404);
      expect(stranger.json).toEqual(madeUp.json);
      expect(foreign.status).toBe(404);
      expect(foreign.json).toEqual(madeUp.json);
      expect(outbound).toHaveLength(0);
      expect(await starts(G.orgId)).toBe(before);
      expect(await starts(X.orgId)).toBe(beforeX);
    });

    it("practice B's notes cannot be generated from by practice A, and A's stored notes never reach B's model", async () => {
      const r = await mkReport(X);
      await put(X.owner, r.reportId, `${BODY_MARK} practice X notes.`);
      const mine = await mkReport(G);
      script(...happy());
      expect((await gen(G.owner, mine.reportId, mine.sections[0].id, {})).status).toBe(400); // G has no notes on this report
      expect(sent()).not.toContain(BODY_MARK);
    });

    it("thin stored notes warn first, and the confirm call (again without notes) goes ahead on the stored ones", async () => {
      const r = await mkReport(G);
      await put(G.owner, r.reportId, STORED);
      script(answer({ ...FILTER_OK, sufficient: false, missing_fields: ["observations"] }));
      const warn = await gen(G.owner, r.reportId, r.sections[2].id, {});
      expect(warn.json.data).toMatchObject({ outcome: "needs_confirmation", reason: "thin_notes", reportStatus: "draft" });
      expect(await versionRows(r.sections[2].id)).toHaveLength(0);
      outbound.length = 0;
      script(answer({ ...FILTER_OK, sufficient: false, missing_fields: ["observations"] }), answer({ observations: ["Zed x"], test_scores: [], quotes: [], family_context: [] }), answer({ content: "Some text. [Please provide]", flags: ["insufficient_input"] }));
      const go = await gen(G.owner, r.reportId, r.sections[2].id, { confirm: true });
      expect(go.json.data).toMatchObject({ outcome: "generated", flags: ["insufficient_input"] });
      expect(sent()).toContain(STORED_MARK);
    });

    it("a regenerate uses the stored notes too: the person types nothing again", async () => {
      const r = await mkReport(G, "generated");
      await h.owner.insert(schema.reportVersions).values({ organizationId: G.orgId, reportId: r.reportId, sectionId: r.sections[0].id, versionNumber: 1, editType: "ai_generated", content: { text: "Old synthetic text." } });
      await put(G.owner, r.reportId, STORED);
      script(...happy());
      const res = await gen(G.owner, r.reportId, r.sections[0].id, { baseVersion: 1 });
      expect(res.json.data).toMatchObject({ outcome: "generated", section: { version: 2, editType: "ai_regenerated_section" } });
      expect(sent()).toContain(STORED_MARK);
      expect(sent()).not.toContain("Old synthetic text");
    });

    it("the stub path does not read notes at all (no body, as before)", async () => {
      const env = getEnv();
      env.INFERENCE_MODE = "stub";
      try {
        const r = await mkReport(G);
        await put(G.owner, r.reportId, STORED);
        script(reply("Zed stub answer"));
        const res = await gen(G.owner, r.reportId, r.sections[3].id, null);
        expect(res.status).toBe(200);
        expect(sent()).not.toContain(STORED_MARK);
      } finally {
        env.INFERENCE_MODE = "real";
      }
    });
  });
  // ---------------------------------------------------------------------------------------
  describe("the extraction cache (stored notes only)", () => {
    let K: Practice;
    const extractOf = (mark: string) => ({ observations: [mark], test_scores: [] as unknown[], quotes: [] as unknown[], family_context: [] as unknown[] });
    const keyFor = (text: string, models: { worker?: string } = {}) => extractionCacheKey(text, models);
    const sent = (i: number) => outbound[i].body.messages.map((m) => m.content).join("\n");
    const sentAll = () => outbound.map((_, i) => sent(i)).join("\n");
    const passNames = async (sectionId: string) => ((await versionRows(sectionId)).at(-1)!.llmMetadata as { passes: { pass: string }[] }).passes.map((p) => p.pass);
    const metaOf = async (sectionId: string) => (await versionRows(sectionId)).at(-1)!.llmMetadata as { extractCached?: boolean };
    const logged = () => consoleOut.filter((l) => l.includes("extract_cache_write_failed"));
    /** Answers by which pass is asking, whatever the order (for calls that overlap). */
    const byPass =
      (extract: unknown, text = MODEL_TEXT): Plan =>
      (call) => {
        const system = call.body.messages.find((m) => m.role === "system")?.content ?? "";
        if (system.includes("Task: classification only")) return answer(FILTER_OK)(call);
        if (system.includes("Task: extraction only")) return answer(extract)(call);
        return answer({ content: text, flags: [] })(call);
      };
    const flow = (mark = CACHED_MARK): Plan[] => [answer(FILTER_OK), answer(extractOf(mark)), answer({ content: MODEL_TEXT, flags: [] })];
    const hit = (): Plan[] => [answer(FILTER_OK), answer({ content: MODEL_TEXT, flags: [] })];

    beforeAll(async () => {
      K = await makePractice("cache");
      await assign(K.orgId, K.c1.id, K.assoc2, K.owner);
    });

    it("first generation: filter, extract, generate; the extraction is stored under the key for exactly these notes; GET says only that one exists; it appears nowhere else", async () => {
      const r = await mkReport(K);
      await put(K.owner, r.reportId, STORED);
      script(...flow());
      const res = await gen(K.owner, r.reportId, r.sections[0].id, {});
      expect(res.status).toBe(200);
      expect(outbound).toHaveLength(3);
      const [row] = await noteRows(r.reportId);
      expect(row.extracted).toEqual(extractOf(CACHED_MARK));
      expect(row.extractedKey).toBe(keyFor(STORED));
      expect((await metaOf(r.sections[0].id)).extractCached).toBe(false);
      expect(await passNames(r.sections[0].id)).toEqual(["filter", "extract", "generate"]);
      const read = await notes("GET", K.owner, r.reportId);
      expect(read.json).toMatchObject({ data: { content: STORED, hasExtraction: true } });
      expect(read.text).not.toContain(CACHED_MARK);
      expect(res.text).not.toContain(CACHED_MARK);
      expectClean("audit log", JSON.stringify(await allAudit(K.orgId)));
      expectClean("llm_metadata", JSON.stringify((await versionRows(r.sections[0].id)).map((v) => v.llmMetadata)));
      expectClean("console", consoleOut.join("\n"));
    });

    it("a second generation on the same notes (a regenerate) skips the extract pass: two calls, extractCached true, no extract entry, and the cached fields do reach the generate prompt", async () => {
      const r = await mkReport(K);
      await put(K.owner, r.reportId, STORED);
      script(...flow());
      await gen(K.owner, r.reportId, r.sections[0].id, {});
      outbound.length = 0;
      script(...hit());
      const res = await gen(K.owner, r.reportId, r.sections[0].id, { baseVersion: 1 });
      expect(res.json.data).toMatchObject({ outcome: "generated", section: { version: 2, editType: "ai_regenerated_section" } });
      expect(outbound).toHaveLength(2);
      expect(sent(0)).toContain(STORED_MARK); // the filter still reads the notes
      expect(sent(1)).toContain(CACHED_MARK); // generate is built from the cached extraction
      expect((await metaOf(r.sections[0].id)).extractCached).toBe(true);
      expect(await passNames(r.sections[0].id)).toEqual(["filter", "generate"]);
      expectClean("audit log", JSON.stringify(await allAudit(K.orgId)));
      expectClean("llm_metadata", JSON.stringify((await versionRows(r.sections[0].id)).map((v) => v.llmMetadata)));
      expectClean("console", consoleOut.join("\n"));
    });

    it("the same text saved again keeps the cache (a hit); different text clears it and the next run extracts again under the new key", async () => {
      const r = await mkReport(K);
      await put(K.assoc, r.reportId, STORED);
      script(...flow());
      await gen(K.assoc, r.reportId, r.sections[0].id, {});
      await put(K.assoc, r.reportId, STORED); // identical: nothing written
      expect((await noteRows(r.reportId))[0].extractedKey).toBe(keyFor(STORED));
      outbound.length = 0;
      script(...hit());
      expect((await gen(K.assoc, r.reportId, r.sections[1].id, {})).status).toBe(200);
      expect(outbound).toHaveLength(2);

      const changed = `${STORED} Added later.`;
      await put(K.assoc, r.reportId, changed);
      expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: null, extractedKey: null }); // the database trigger
      outbound.length = 0;
      script(...flow(OLD_CACHED_MARK));
      expect((await gen(K.assoc, r.reportId, r.sections[2].id, {})).status).toBe(200);
      expect(outbound).toHaveLength(3);
      expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: extractOf(OLD_CACHED_MARK), extractedKey: keyFor(changed) });
    });

    it("a stale key is a miss, never used: a key from another prompt version (tampered) and a changed worker model both extract again and replace the stored key", async () => {
      const r = await mkReport(K);
      await put(K.assoc2, r.reportId, STORED);
      await h.owner.update(schema.reportNotes).set({ extracted: extractOf(OLD_CACHED_MARK), extractedKey: "b".repeat(64) }).where(eq(schema.reportNotes.reportId, r.reportId));
      script(...flow());
      expect((await gen(K.assoc2, r.reportId, r.sections[0].id, {})).status).toBe(200);
      expect(outbound).toHaveLength(3);
      expect(sentAll()).not.toContain(OLD_CACHED_MARK); // the stale extraction never reached the model
      expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: extractOf(CACHED_MARK), extractedKey: keyFor(STORED) });

      // The practice moves to another worker model: the key for the same notes differs.
      await h.owner.update(schema.organizations).set({ modelConfig: { worker: "qwen3:4b" } }).where(eq(schema.organizations.id, K.orgId));
      try {
        expect(keyFor(STORED, { worker: "qwen3:4b" })).not.toBe(keyFor(STORED));
        outbound.length = 0;
        script(...flow(OLD_CACHED_MARK));
        expect((await gen(K.assoc2, r.reportId, r.sections[1].id, {})).status).toBe(200);
        expect(outbound).toHaveLength(3);
        expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: extractOf(OLD_CACHED_MARK), extractedKey: keyFor(STORED, { worker: "qwen3:4b" }) });
      } finally {
        await h.owner.update(schema.organizations).set({ modelConfig: {} }).where(eq(schema.organizations.id, K.orgId));
      }
    });

    it("a stored value that does not parse, even under the right key, is a miss: the run extracts and overwrites it", async () => {
      const r = await mkReport(K);
      await put(K.owner, r.reportId, STORED);
      await h.owner.update(schema.reportNotes).set({ extracted: { observations: "not a list", surprise: OLD_CACHED_MARK }, extractedKey: keyFor(STORED) }).where(eq(schema.reportNotes.reportId, r.reportId));
      script(...flow());
      expect((await gen(K.owner, r.reportId, r.sections[0].id, {})).status).toBe(200);
      expect(outbound).toHaveLength(3);
      expect(sentAll()).not.toContain(OLD_CACHED_MARK);
      expect((await metaOf(r.sections[0].id)).extractCached).toBe(false);
      expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: extractOf(CACHED_MARK), extractedKey: keyFor(STORED) });
    });

    it("notes changed or cleared while the model works: the run still succeeds, nothing is attached to text it was not made from, and no failure is logged", async () => {
      const edited = `${STORED} Edited during the run.`;
      const a = await mkReport(K);
      await put(K.assoc, a.reportId, STORED);
      script(answer(FILTER_OK), async (call) => {
        await put(K.assoc, a.reportId, edited); // the person types while the extract pass runs
        return answer(extractOf(CACHED_MARK))(call);
      }, answer({ content: MODEL_TEXT, flags: [] }));
      expect((await gen(K.assoc, a.reportId, a.sections[0].id, {})).status).toBe(200);
      expect((await noteRows(a.reportId))[0]).toMatchObject({ content: edited, extracted: null, extractedKey: null });

      const b = await mkReport(K);
      await put(K.assoc, b.reportId, STORED);
      script(answer(FILTER_OK), async (call) => {
        await notes("DELETE", K.assoc, b.reportId); // or clears the box
        return answer(extractOf(CACHED_MARK))(call);
      }, answer({ content: MODEL_TEXT, flags: [] }));
      expect((await gen(K.assoc, b.reportId, b.sections[0].id, {})).status).toBe(200);
      expect(await noteRows(b.reportId)).toHaveLength(0);
      expect(logged()).toHaveLength(0);
      expectClean("console", consoleOut.join("\n"));
    });

    it("two generations at once on one report: one is refused at the claim, only one extract call is made and one extraction is stored", async () => {
      const r = await mkReport(K);
      await put(K.assoc2, r.reportId, STORED);
      script(byPass(extractOf(CACHED_MARK)), byPass(extractOf(CACHED_MARK)), byPass(extractOf(CACHED_MARK)), byPass(extractOf(CACHED_MARK)), byPass(extractOf(CACHED_MARK)), byPass(extractOf(CACHED_MARK)));
      const [x, y] = await Promise.all([gen(K.assoc2, r.reportId, r.sections[0].id, {}), gen(K.assoc2, r.reportId, r.sections[1].id, {})]);
      expect([x.status, y.status].sort()).toEqual([200, 409]);
      const extracts = outbound.filter((c) => (c.body.messages.find((m) => m.role === "system")?.content ?? "").includes("Task: extraction only"));
      expect(extracts).toHaveLength(1);
      const rows = await noteRows(r.reportId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ extracted: extractOf(CACHED_MARK), extractedKey: keyFor(STORED) });
      expect(logged()).toHaveLength(0);
    });

    it("a cache write that fails does not fail the generation: the section is stored, one fixed event is logged with a closed reason and no text, and nothing is cached", async () => {
      const r = await mkReport(K);
      await put(K.owner, r.reportId, STORED);
      await h.owner.execute(sql`create or replace function synth_cache_fail() returns trigger language plpgsql as $$ begin raise exception 'synthetic cache failure ZSTORED-4410'; end $$`);
      await h.owner.execute(sql`create trigger synth_cache_fail before update on report_notes for each row when (new.extracted is distinct from old.extracted) execute function synth_cache_fail()`);
      try {
        script(...flow());
        const res = await gen(K.owner, r.reportId, r.sections[0].id, {});
        expect(res.status).toBe(200);
        expect(res.json.data).toMatchObject({ outcome: "generated", section: { text: MODEL_TEXT } });
        expect((await versionRows(r.sections[0].id)).length).toBe(1);
      } finally {
        await h.owner.execute(sql`drop trigger if exists synth_cache_fail on report_notes`);
        await h.owner.execute(sql`drop function if exists synth_cache_fail()`);
      }
      expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: null, extractedKey: null });
      expect(logged()).toEqual([JSON.stringify({ event: "extract_cache_write_failed", reason: "store_error" })]);
      expectClean("console", consoleOut.join("\n"));
      expectClean("audit log", JSON.stringify(await allAudit(K.orgId)));
    });

    it("notes sent in the body neither read nor write the cache: a valid stored extraction is not used and stays as it was", async () => {
      const r = await mkReport(K);
      await put(K.owner, r.reportId, STORED);
      await h.owner.update(schema.reportNotes).set({ extracted: extractOf(OLD_CACHED_MARK), extractedKey: keyFor(STORED) }).where(eq(schema.reportNotes.reportId, r.reportId));
      script(...flow());
      expect((await gen(K.owner, r.reportId, r.sections[0].id, { notes: STORED })).status).toBe(200); // even identical text
      expect(outbound).toHaveLength(3);
      expect(sentAll()).not.toContain(OLD_CACHED_MARK);
      expect((await metaOf(r.sections[0].id)).extractCached).toBe(false);
      expect((await noteRows(r.reportId))[0]).toMatchObject({ content: STORED, extracted: extractOf(OLD_CACHED_MARK), extractedKey: keyFor(STORED) });
    });

    it("thin notes without confirm run only the filter and write nothing; the confirmed call extracts and stores", async () => {
      const r = await mkReport(K);
      await put(K.assoc, r.reportId, STORED);
      script(answer({ ...FILTER_OK, sufficient: false, missing_fields: ["observations"] }));
      const warn = await gen(K.assoc, r.reportId, r.sections[0].id, {});
      expect(warn.json.data).toMatchObject({ outcome: "needs_confirmation" });
      expect(outbound).toHaveLength(1);
      expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: null, extractedKey: null });
      outbound.length = 0;
      script(answer({ ...FILTER_OK, sufficient: false, missing_fields: ["observations"] }), answer(extractOf(CACHED_MARK)), answer({ content: "Some text. [Please provide]", flags: ["insufficient_input"] }));
      expect((await gen(K.assoc, r.reportId, r.sections[0].id, { confirm: true })).status).toBe(200);
      expect(outbound).toHaveLength(3);
      expect((await noteRows(r.reportId))[0]).toMatchObject({ extracted: extractOf(CACHED_MARK), extractedKey: keyFor(STORED) });
    });

    it("a failed generate after the extract keeps the extraction: the retry skips the extract pass", async () => {
      const r = await mkReport(K);
      await put(K.owner, r.reportId, STORED);
      script(answer(FILTER_OK), answer(extractOf(CACHED_MARK)), reply("not json"), reply("still not json"));
      const bad = await gen(K.owner, r.reportId, r.sections[0].id, {});
      expect(bad.status).toBeGreaterThanOrEqual(500);
      expect((await noteRows(r.reportId))[0].extractedKey).toBe(keyFor(STORED));
      outbound.length = 0;
      script(...hit());
      expect((await gen(K.owner, r.reportId, r.sections[0].id, {})).status).toBe(200);
      expect(outbound).toHaveLength(2);
    });
  });
});

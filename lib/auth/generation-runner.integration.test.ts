import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import * as schema from "@/lib/db/schema";
import type { SessionContext } from "@/lib/auth/session";
import { seedReportTemplate, TEMPLATE_STRUCTURE } from "@/scripts/seed-report-template.mjs";
import { ENABLED, startHarness } from "./integration-harness";

// The async runner (docs/ASYNC-GENERATION.md, slice 4) against the real database: the REAL data layer
// (enqueue, claim, finish, fail), the REAL app_runtime role with row-level security, the migration 0013/0017/0021
// triggers and grants, on the scratch database. The runner is called DIRECTLY (no request, no route). The ONLY
// thing replaced is the model: requests to the practice's *.ts.net address are answered, in order, by a scripted
// fake of global fetch that also records what was sent. No Ollama, no network. Synthetic data only; every
// "methodology" row below is clearly fake text made up for the test.
//
// Needs the TEST_* variables (see lib/auth/integration-harness.ts); skipped when absent.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 600_000 });

const ENDPOINT = "https://fake-box.synthtail.ts.net";
const OTHER_ENDPOINT = "https://other-box.synthtail.ts.net";
const SLUG = "psychoeducational-evaluation";
// Text that must never appear where it does not belong: the notes, the model's words, the methodology, the address.
const NOTES_MARK = "ZNOTE-8842";
const NOTES = `${NOTES_MARK} Synthetic notes: the child stayed seated for the whole task and said "I like blocks 4821".`;
const MODEL_TEXT = "Zed generated section text 7731";
const METH_TWO = "SYNTHMETH-TWO fake methodology block, pinned by the reports";
const OLD_AI = "Zed earlier model text 1001";
const OLD_HUMAN = "Zed person-written text 1002";
const SECRETS = [NOTES_MARK, "I like blocks 4821", MODEL_TEXT, "Zed extracted observation", METH_TWO, "SYNTHMETH", "fake-box", "other-box", "synthtail", "ts.net", OLD_AI, OLD_HUMAN];

type Outbound = { url: string; body: { model: string; messages: { role: string; content: string }[] }; model: string };
type Plan = (call: Outbound) => Response | Promise<Response>;

function completion(content: string, usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }) {
  return { id: "chatcmpl-1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage };
}
const reply =
  (content: string): Plan =>
  () =>
    new Response(JSON.stringify(completion(content)), { status: 200, headers: { "content-type": "application/json" } });
const answer = (value: unknown) => reply(JSON.stringify(value));
const FILTER_OK = { template: SLUG, sufficient: true, sensitive_content_detected: false, missing_fields: [] as string[] };
const EXTRACT_OK = { observations: ["Zed extracted observation 6620"], test_scores: [], quotes: [], family_context: [] };
const filterPlan = (o: Partial<typeof FILTER_OK> = {}) => answer({ ...FILTER_OK, ...o });
const generatePlan = (content = MODEL_TEXT, flags: string[] = []) => answer({ content, flags });
const happy = (): Plan[] => [filterPlan(), answer(EXTRACT_OK), generatePlan()];
const THIN = { sufficient: false, missing_fields: ["observations", "quotes"], sensitive_content_detected: true };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!ENABLED)("async generation runner (runGenerationJob) against the real database", () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  let runner: typeof import("@/lib/reports/generation-runner");
  let jobsData: typeof import("@/lib/db/generation-jobs");

  type Who = { userId: string; orgId: string; role: "owner" | "associate" };
  type Practice = { orgId: string; owner: Who; assoc: Who; tpl: { templateId: string; pinnedPromptId: string }; c1: { id: string } };

  const tag = () => crypto.randomUUID().slice(0, 8);

  // ---- the scripted fake model --------------------------------------------------------------
  const outbound: Outbound[] = [];
  const elsewhere: string[] = [];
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
        const body = JSON.parse(String(init?.body ?? "{}")) as Outbound["body"];
        const call: Outbound = { url, body, model: String(body.model) };
        outbound.push(call);
        const next = queue.shift();
        if (!next) return new Response("no scripted answer", { status: 500 });
        return next(call);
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
  });
  beforeAll(async () => {
    h = await startHarness({ appRole: "app_runtime_runner", authRole: "auth_runtime_runner", secret: "runner-test-secret-".padEnd(48, "x") });
    // After the harness has pointed the app's configuration at the scratch database.
    runner = await import("@/lib/reports/generation-runner");
    jobsData = await import("@/lib/db/generation-jobs");
  }, 600_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.stop();
  });

  // ---- helpers ------------------------------------------------------------------------------
  const session = (w: Who): SessionContext => ({ userId: w.userId, organizationId: w.orgId, role: w.role, signedInAt: new Date() });

  async function makePractice(label: string): Promise<Practice> {
    const name = `runner-${label}-${tag()}`;
    const orgId = await h.seedOrg(name);
    const owner = await h.seedUser(orgId, `${label}-owner`, "owner");
    const assoc = await h.seedUser(orgId, `${label}-assoc`, "associate");
    expect((await seedReportTemplate(h.owner.$client, { org: `Synthetic Org ${name}` }, { apply: true })).status).toBe("created");
    const [t] = await h.owner.select().from(schema.reportTemplates).where(eq(schema.reportTemplates.organizationId, orgId));
    const [pinned] = await h.owner
      .insert(schema.methodologyPrompts)
      .values({
        organizationId: orgId,
        templateId: t.id,
        versionNumber: 2,
        content: { role: `${METH_TWO} role text`, methodology: `${METH_TWO} methodology text`, constraints: `${METH_TWO} constraints text` },
        notes: "synthetic test version",
        createdByUserId: owner.userId,
      })
      .returning();
    await h.owner.update(schema.reportTemplates).set({ activeMethodologyPromptId: pinned.id }).where(eq(schema.reportTemplates.id, t.id));
    await h.owner.update(schema.organizations).set({ inferenceEndpoint: ENDPOINT }).where(eq(schema.organizations.id, orgId));
    const [c1] = await h.owner
      .insert(schema.clients)
      .values({ organizationId: orgId, displayName: `Synthetic Client ${tag()}`, dateOfBirth: "2016-04-02", gradeLevel: "3", externalId: `EXT-${tag()}` })
      .returning();
    await h.owner.insert(schema.clientAssignments).values({ organizationId: orgId, clientId: c1.id, userId: assoc.userId, assignedByUserId: owner.userId });
    return {
      orgId,
      owner: { userId: owner.userId, orgId, role: "owner" },
      assoc: { userId: assoc.userId, orgId, role: "associate" },
      tpl: { templateId: t.id, pinnedPromptId: pinned.id },
      c1,
    };
  }

  async function mkReport(p: Practice, o: { status?: typeof schema.reports.$inferSelect.status; notes?: string | null } = {}) {
    const status = o.status ?? "draft";
    const [r] = await h.owner
      .insert(schema.reports)
      .values({
        organizationId: p.orgId,
        clientId: p.c1.id,
        templateId: p.tpl.templateId,
        methodologyPromptId: p.tpl.pinnedPromptId,
        createdByUserId: p.owner.userId,
        status,
        finalizedAt: status === "finalized" ? new Date() : null,
      })
      .returning();
    const sections = await h.owner
      .insert(schema.reportSections)
      .values(TEMPLATE_STRUCTURE.sections.map((s, i) => ({ organizationId: p.orgId, reportId: r.id, sectionKey: s.key, sectionType: "prose" as const, position: i + 1 })))
      .returning();
    if (o.notes !== null) {
      await h.owner.insert(schema.reportNotes).values({ organizationId: p.orgId, reportId: r.id, content: o.notes ?? NOTES, createdByUserId: p.owner.userId });
    }
    return { reportId: r.id, sections: sections.sort((a, b) => a.position - b.position) };
  }
  type Rep = Awaited<ReturnType<typeof mkReport>>;

  const seedVersion = async (p: Practice, r: Rep, i: number, n: number, editType: "ai_generated" | "human_edit", text: string) =>
    (
      await h.owner
        .insert(schema.reportVersions)
        .values({ organizationId: p.orgId, reportId: r.reportId, sectionId: r.sections[i].id, versionNumber: n, editType, content: { text }, createdByUserId: editType === "human_edit" ? p.owner.userId : null })
        .returning()
    )[0];

  type EnqueueOptions = { baseVersion?: number; replaceEdited?: boolean; confirm?: boolean; mode?: "stub" | "real"; as?: Who };
  async function enqueue(p: Practice, r: Rep, i: number, o: EnqueueOptions = {}): Promise<string> {
    const res = await jobsData.enqueueGeneration(session(o.as ?? p.owner), {
      reportId: r.reportId,
      sectionId: r.sections[i].id,
      baseVersion: o.baseVersion ?? 0,
      replaceEdited: o.replaceEdited ?? false,
      confirm: o.confirm ?? false,
      mode: o.mode ?? "real",
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    return (res as { jobId: string }).jobId;
  }

  const jobRow = async (id: string) => (await h.owner.select().from(schema.jobs).where(eq(schema.jobs.id, id)))[0];
  const versionRows = (sectionId: string) => h.owner.select().from(schema.reportVersions).where(eq(schema.reportVersions.sectionId, sectionId)).orderBy(asc(schema.reportVersions.versionNumber));
  const reportRow = async (id: string) => (await h.owner.select().from(schema.reports).where(eq(schema.reports.id, id)))[0];
  const auditFor = async (orgId: string, action: string, reportId: string) =>
    (await h.owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, orgId), eq(schema.auditLog.action, action)))).filter((a) => a.resourceId === reportId);
  const allAudit = (orgId: string) => h.owner.select().from(schema.auditLog).where(eq(schema.auditLog.organizationId, orgId));
  const notesRow = async (reportId: string) => (await h.owner.select().from(schema.reportNotes).where(eq(schema.reportNotes.reportId, reportId)))[0];
  const texts = (rows: { content: unknown }[]) => rows.map((v) => (v.content as { text: string }).text);

  /** What must not appear in a job row, an audit row, stored metadata or a console line. */
  const expectClean = (what: string, text: string) => {
    for (const needle of SECRETS) expect(text, `${what} must not contain ${needle}`).not.toContain(needle);
  };
  /** The runner's closing rules, after any run: not left generating, nothing leaked, one endpoint only. */
  async function expectTidy(p: Practice, reportId: string, jobId: string) {
    expect((await reportRow(reportId)).status).not.toBe("generating");
    const job = await jobRow(jobId);
    expect(job.lastError).toBeNull();
    expect(job.payload).toEqual({});
    expect(["succeeded", "failed"]).toContain(job.status);
    expectClean("job row", JSON.stringify(job));
    expectClean("audit log", JSON.stringify(await allAudit(p.orgId)));
    expectClean("console", consoleOut.join("\n"));
    expect(elsewhere).toEqual([]);
  }

  // ---------------------------------------------------------------------------------------
  describe("real mode, sufficient notes", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("ok");
    });

    it("enqueue, then run: succeeded/generated, one ai_generated version with the closed real metadata, audit rows carry the job id, and a second run reuses the extraction", async () => {
      const r = await mkReport(P);
      const s = r.sections[0];
      const jobId = await enqueue(P, r, 0);
      script(...happy());
      const outcome = await runner.runGenerationJob(jobId, P.orgId);
      expect(outcome).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });

      const [v] = await versionRows(s.id);
      expect(v).toMatchObject({ versionNumber: 1, editType: "ai_generated", content: { text: MODEL_TEXT }, createdByUserId: null, reportId: r.reportId, organizationId: P.orgId });
      expect(v.llmMetadata).toMatchObject({ mode: "real", methodologyPromptId: P.tpl.pinnedPromptId, extractCached: false, costUsd: 0, flags: [] });
      expect((await reportRow(r.reportId)).status).toBe("generated");

      const job = await jobRow(jobId);
      expect(job).toMatchObject({ status: "succeeded", resultCode: "generated", resultVersionId: v.id, failureCode: null, attempts: 1, sectionId: s.id, resourceId: r.reportId });
      expect(job.heartbeatAt).not.toBeNull();

      // Three calls, to the practice's own address only; the notes reach filter and extract, the pinned methodology reaches generate.
      expect(outbound.map((c) => c.url)).toEqual(Array(3).fill(`${ENDPOINT}/v1/chat/completions`));
      const text = (c: Outbound) => c.body.messages.map((m) => m.content).join("\n");
      expect(text(outbound[0])).toContain(NOTES_MARK);
      expect(text(outbound[1])).toContain(NOTES_MARK);
      expect(text(outbound[2])).not.toContain(NOTES_MARK);
      expect(text(outbound[2])).toContain("SYNTHMETH-TWO");

      // Audit: the started row (written at enqueue) has no job id; the generated row is the requester's, with the job id and no request id.
      const [started] = await auditFor(P.orgId, "report.generation_started", r.reportId);
      expect(started.metadata).toEqual({ role: "owner", mode: "real", from_status: "draft" });
      const [done] = await h.owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, P.orgId), eq(schema.auditLog.action, "report.generated"), eq(schema.auditLog.resourceId, v.id)));
      expect(done).toMatchObject({ actorUserId: P.owner.userId, requestId: null, resourceType: "report_version", outcome: "success", metadata: { role: "owner", mode: "real", model: "qwen3:8b", job_id: jobId, from_status: "draft" } });
      expect(await auditFor(P.orgId, "report.generation_started", r.reportId)).toHaveLength(1); // the runner does not write it again
      expect(await auditFor(P.orgId, "report.generation_failed", r.reportId)).toHaveLength(0);
      expect(await auditFor(P.orgId, "report.generation_warned", r.reportId)).toHaveLength(0);
      await expectTidy(P, r.reportId, jobId);

      // The extraction was stored with the notes; a regenerate job on the same notes skips the extract pass (cache hit).
      const stored = await notesRow(r.reportId);
      expect(stored.extracted).not.toBeNull();
      expect(stored.extractedKey).toMatch(/^[0-9a-f]{64}$/);
      outbound.length = 0;
      const second = await enqueue(P, r, 0, { baseVersion: 1 });
      script(filterPlan(), generatePlan("Zed second text 7732"));
      expect(await runner.runGenerationJob(second, P.orgId)).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });
      expect(outbound).toHaveLength(2);
      const rows = await versionRows(s.id);
      expect(rows.map((x) => [x.versionNumber, x.editType])).toEqual([
        [1, "ai_generated"],
        [2, "ai_regenerated_section"],
      ]);
      expect(rows[1].llmMetadata).toMatchObject({ mode: "real", extractCached: true });
      expect((rows[1].llmMetadata as { passes: { pass: string }[] }).passes.map((x) => x.pass)).toEqual(["filter", "generate"]);
      const regenerated = await h.owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, P.orgId), eq(schema.auditLog.action, "report.regenerated"), eq(schema.auditLog.resourceId, rows[1].id)));
      expect(regenerated).toHaveLength(1);
      expect(regenerated[0]).toMatchObject({ actorUserId: P.owner.userId, requestId: null, metadata: { job_id: second, from_status: "generated" } });
      await expectTidy(P, r.reportId, second);
    });

    it("an associate's job is run as that associate (the audit actor and role), and the job cannot be run twice", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 1, { as: P.assoc });
      script(...happy());
      // Two runners race for one job: exactly one runs, the other finds it taken.
      const [a, b] = await Promise.all([runner.runGenerationJob(jobId, P.orgId), runner.runGenerationJob(jobId, P.orgId)]);
      const ran = [a, b].filter((x) => x.ran);
      const refused = [a, b].filter((x) => !x.ran);
      expect(ran).toEqual([{ ran: true, status: "succeeded", resultCode: "generated" }]);
      expect(refused).toEqual([{ ran: false, reason: "not_queued" }]);
      expect(outbound).toHaveLength(3);
      expect(await versionRows(r.sections[1].id)).toHaveLength(1);
      const [v] = await versionRows(r.sections[1].id);
      const [done] = await h.owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, P.orgId), eq(schema.auditLog.action, "report.generated"), eq(schema.auditLog.resourceId, v.id)));
      expect(done).toMatchObject({ actorUserId: P.assoc.userId, metadata: { role: "associate", job_id: jobId } });
      // Run again after it finished: not queued, nothing happens.
      outbound.length = 0;
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: false, reason: "not_queued" });
      expect(outbound).toHaveLength(0);
      await expectTidy(P, r.reportId, jobId);
    });

    it("refreshes the lease clock while a slow call runs", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 2);
      const slowFilter: Plan = async () => {
        await sleep(900);
        return filterPlan()({} as Outbound);
      };
      script(slowFilter, answer(EXTRACT_OK), generatePlan());
      expect(await runner.runGenerationJob(jobId, P.orgId, { heartbeatIntervalMs: 100 })).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });
      const job = await jobRow(jobId);
      expect(job.heartbeatAt!.getTime() - job.lockedAt!.getTime()).toBeGreaterThan(300);
      await expectTidy(P, r.reportId, jobId);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("thin notes: a warning is a successful job, a confirmation is a new job", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("thin");
    });

    it("needs_confirmation_thin with closed missing and sensitive; the report is untouched; then a confirm job generates", async () => {
      const r = await mkReport(P);
      const s = r.sections[0];
      const before = await reportRow(r.reportId);
      const jobId = await enqueue(P, r, 0);
      script(filterPlan(THIN));
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "succeeded", resultCode: "needs_confirmation_thin" });
      expect(outbound).toHaveLength(1); // the filter only
      const job = await jobRow(jobId);
      expect(job).toMatchObject({ status: "succeeded", resultCode: "needs_confirmation_thin", missing: ["observations", "quotes"], sensitive: true, resultVersionId: null, failureCode: null });
      const after = await reportRow(r.reportId);
      expect(after.status).toBe("draft");
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      expect(await versionRows(s.id)).toHaveLength(0);
      const [warned] = await auditFor(P.orgId, "report.generation_warned", r.reportId);
      expect(warned).toMatchObject({ actorUserId: P.owner.userId, requestId: null, outcome: "success", metadata: { role: "owner", mode: "real", model: "qwen3:1.7b", missing: "observations,quotes", flags: "sensitive_content_detected", job_id: jobId } });
      expect(await auditFor(P.orgId, "report.generation_failed", r.reportId)).toHaveLength(0);
      await expectTidy(P, r.reportId, jobId);

      // The confirmation is a new job with confirm: true.
      outbound.length = 0;
      const confirmJob = await enqueue(P, r, 0, { confirm: true });
      const written = "Zed partial text [Please provide] the rest";
      script(filterPlan(THIN), answer(EXTRACT_OK), generatePlan(written));
      expect(await runner.runGenerationJob(confirmJob, P.orgId)).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });
      expect(outbound).toHaveLength(3);
      const [v] = await versionRows(s.id);
      expect(v).toMatchObject({ editType: "ai_generated", content: { text: written } });
      expect(v.llmMetadata).toMatchObject({ mode: "real", flags: ["insufficient_input", "sensitive_content_detected"] });
      expect(await jobRow(confirmJob)).toMatchObject({ status: "succeeded", resultCode: "generated", resultVersionId: v.id, flags: ["insufficient_input", "sensitive_content_detected"] });
      expect((await reportRow(r.reportId)).status).toBe("generated");
      await expectTidy(P, r.reportId, confirmJob);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("regenerate", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("regen");
    });

    it("a new version above the model's own text; the old one is never overwritten", async () => {
      const r = await mkReport(P, { status: "generated" });
      await seedVersion(P, r, 0, 1, "ai_generated", OLD_AI);
      const jobId = await enqueue(P, r, 0, { baseVersion: 1 });
      script(...happy());
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });
      const rows = await versionRows(r.sections[0].id);
      expect(texts(rows)).toEqual([OLD_AI, MODEL_TEXT]);
      expect(rows[1]).toMatchObject({ versionNumber: 2, editType: "ai_regenerated_section" });
      // The model never saw the old text.
      for (const c of outbound) expect(c.body.messages.map((m) => m.content).join("\n")).not.toContain(OLD_AI);
      expect((await reportRow(r.reportId)).status).toBe("generated");
      await expectTidy(P, r.reportId, jobId);
    });

    it("a person's own edit is replaced only when the job says replaceEdited (without it the enqueue itself refuses, no job)", async () => {
      const r = await mkReport(P, { status: "generated" });
      await seedVersion(P, r, 0, 1, "human_edit", OLD_HUMAN);
      const refused = await jobsData.enqueueGeneration(session(P.owner), { reportId: r.reportId, sectionId: r.sections[0].id, baseVersion: 1, replaceEdited: false, confirm: false, mode: "real" });
      expect(refused).toEqual({ ok: false, reason: "edited_text" });
      const jobId = await enqueue(P, r, 0, { baseVersion: 1, replaceEdited: true });
      script(...happy());
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });
      expect(texts(await versionRows(r.sections[0].id))).toEqual([OLD_HUMAN, MODEL_TEXT]);
      await expectTidy(P, r.reportId, jobId);
    });

    it("stale baseVersion at run time: failed/stale, no model call, nothing overwritten, the report is as it was", async () => {
      const r = await mkReport(P, { status: "generated" });
      await seedVersion(P, r, 0, 1, "ai_generated", OLD_AI);
      const jobId = await enqueue(P, r, 0, { baseVersion: 1 });
      await seedVersion(P, r, 0, 2, "human_edit", OLD_HUMAN); // the person saved while the job waited
      script(...happy());
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: "stale" });
      expect(outbound).toHaveLength(0);
      expect(texts(await versionRows(r.sections[0].id))).toEqual([OLD_AI, OLD_HUMAN]);
      expect((await reportRow(r.reportId)).status).toBe("generated");
      expect(await jobRow(jobId)).toMatchObject({ status: "failed", resultCode: "failed", failureCode: "stale" });
      const [failed] = await auditFor(P.orgId, "report.generation_failed", r.reportId);
      expect(failed).toMatchObject({ outcome: "failure", actorUserId: P.owner.userId, metadata: { reason: "stale", role: "owner", mode: "real", job_id: jobId } });
      await expectTidy(P, r.reportId, jobId);
    });

    it("the section moves on WHILE the filter runs: the claim refuses, failed/stale, no extract or generate call, text intact", async () => {
      const r = await mkReport(P, { status: "generated" });
      await seedVersion(P, r, 0, 1, "ai_generated", OLD_AI);
      const jobId = await enqueue(P, r, 0, { baseVersion: 1 });
      const filterThenSave: Plan = async () => {
        await seedVersion(P, r, 0, 2, "human_edit", OLD_HUMAN);
        return filterPlan()({} as Outbound);
      };
      script(filterThenSave, answer(EXTRACT_OK), generatePlan());
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: "stale" });
      expect(outbound).toHaveLength(1);
      expect(texts(await versionRows(r.sections[0].id))).toEqual([OLD_AI, OLD_HUMAN]);
      const row = await reportRow(r.reportId);
      expect(row.status).toBe("generated");
      expect(row.statusBeforeGeneration).toBeNull();
      expect(await auditFor(P.orgId, "report.generation_failed", r.reportId)).toHaveLength(1);
      await expectTidy(P, r.reportId, jobId);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("failures end the job with a closed code and the report back where it was", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("fail");
    });

    it("model unreachable on a GENERATED report: failed/unreachable, the report stays generated, text intact, never retried elsewhere", async () => {
      const r = await mkReport(P, { status: "generated" });
      await seedVersion(P, r, 0, 1, "ai_generated", OLD_AI);
      const jobId = await enqueue(P, r, 0, { baseVersion: 1 });
      script(filterPlan(), () => Promise.reject(new TypeError("fetch failed")));
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: "unreachable" });
      expect(outbound).toHaveLength(2); // filter, then the failing extract: one endpoint, no fallback
      expect((await reportRow(r.reportId)).status).toBe("generated");
      expect(texts(await versionRows(r.sections[0].id))).toEqual([OLD_AI]);
      expect(await jobRow(jobId)).toMatchObject({ status: "failed", failureCode: "unreachable", resultVersionId: null });
      const [failed] = await auditFor(P.orgId, "report.generation_failed", r.reportId);
      expect(failed).toMatchObject({ outcome: "failure", metadata: { reason: "unreachable", mode: "real", from_status: "generated", job_id: jobId } });
      await expectTidy(P, r.reportId, jobId);
    });

    it("model times out and answers 500: timeout and bad_response, with no detail in the job or the log", async () => {
      for (const [failing, code] of [
        [() => Promise.reject(new DOMException("The operation timed out", "TimeoutError")), "timeout"],
        [() => new Response("internal secret detail Zed-secret-2", { status: 500 }), "bad_response"],
      ] as [Plan, string][]) {
        const r = await mkReport(P);
        const jobId = await enqueue(P, r, 0);
        outbound.length = 0;
        script(filterPlan(), failing);
        expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: code });
        expect((await reportRow(r.reportId)).status, code).toBe("error"); // started from draft
        expect(JSON.stringify(await jobRow(jobId))).not.toContain("Zed-secret-2");
        expect(consoleOut.join("\n")).not.toContain("Zed-secret-2");
        await expectTidy(P, r.reportId, jobId);
      }
    });

    it("invalid model output after the claim: failed/invalid_output; a generated report goes back to generated, a draft to error", async () => {
      const g = await mkReport(P, { status: "generated" });
      await seedVersion(P, g, 0, 1, "ai_generated", OLD_AI);
      const gJob = await enqueue(P, g, 0, { baseVersion: 1 });
      script(filterPlan(), answer(EXTRACT_OK), reply("bad"), reply("bad"));
      expect(await runner.runGenerationJob(gJob, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: "invalid_output" });
      const gRow = await reportRow(g.reportId);
      expect(gRow.status).toBe("generated");
      expect(gRow.statusBeforeGeneration).toBeNull();
      expect(texts(await versionRows(g.sections[0].id))).toEqual([OLD_AI]);
      await expectTidy(P, g.reportId, gJob);

      const d = await mkReport(P);
      const dJob = await enqueue(P, d, 0);
      outbound.length = 0;
      script(filterPlan(), answer(EXTRACT_OK), reply("bad"), reply("bad"));
      expect(await runner.runGenerationJob(dJob, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: "invalid_output" });
      expect((await reportRow(d.reportId)).status).toBe("error");
      await expectTidy(P, d.reportId, dJob);
    });

    it("invalid output BEFORE the claim (the filter answers badly twice): failed/invalid_output, the report is exactly as it was", async () => {
      const r = await mkReport(P, { status: "generated" });
      await seedVersion(P, r, 0, 1, "ai_generated", OLD_AI);
      const before = await reportRow(r.reportId);
      const jobId = await enqueue(P, r, 0, { baseVersion: 1 });
      script(reply("nope"), reply("still nope"));
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: "invalid_output" });
      const after = await reportRow(r.reportId);
      expect(after.status).toBe("generated");
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      expect(await auditFor(P.orgId, "report.generation_failed", r.reportId)).toHaveLength(1);
      await expectTidy(P, r.reportId, jobId);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("fails closed before any model call", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("closed");
    });

    async function expectClosed(jobId: string, r: Rep, code: string) {
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: code });
      expect(outbound).toHaveLength(0); // no model call, to any address
      expect(await jobRow(jobId)).toMatchObject({ status: "failed", resultCode: "failed", failureCode: code });
      const failed = await auditFor(P.orgId, "report.generation_failed", r.reportId);
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ outcome: "failure", actorUserId: expect.any(String), requestId: null, metadata: { reason: code, job_id: jobId } });
      await expectTidy(P, r.reportId, jobId);
    }

    it("config_changed: the endpoint was changed after the request", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 0);
      await h.owner.update(schema.organizations).set({ inferenceEndpoint: OTHER_ENDPOINT }).where(eq(schema.organizations.id, P.orgId));
      try {
        script(...happy());
        await expectClosed(jobId, r, "config_changed");
        expect(elsewhere).toEqual([]);
      } finally {
        await h.owner.update(schema.organizations).set({ inferenceEndpoint: ENDPOINT }).where(eq(schema.organizations.id, P.orgId));
      }
      expect((await reportRow(r.reportId)).status).toBe("draft");
    });

    it("config_changed: the model_config was changed after the request", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 0);
      await h.owner.update(schema.organizations).set({ modelConfig: { worker: "custom-worker:8b" } }).where(eq(schema.organizations.id, P.orgId));
      try {
        script(...happy());
        await expectClosed(jobId, r, "config_changed");
      } finally {
        await h.owner.update(schema.organizations).set({ modelConfig: {} }).where(eq(schema.organizations.id, P.orgId));
      }
    });

    it("access_ended: the person was deactivated after the request", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 0, { as: P.assoc });
      await h.owner.update(schema.users).set({ deletedAt: new Date() }).where(eq(schema.users.id, P.assoc.userId));
      try {
        script(...happy());
        await expectClosed(jobId, r, "access_ended");
      } finally {
        await h.owner.update(schema.users).set({ deletedAt: null }).where(eq(schema.users.id, P.assoc.userId));
      }
      expect((await reportRow(r.reportId)).status).toBe("draft");
    });

    it("access_ended: the person's role can no longer write a report (an admin never generates)", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 0, { as: P.assoc });
      await h.owner.update(schema.users).set({ role: "admin" }).where(eq(schema.users.id, P.assoc.userId));
      try {
        script(...happy());
        await expectClosed(jobId, r, "access_ended");
      } finally {
        await h.owner.update(schema.users).set({ role: "associate" }).where(eq(schema.users.id, P.assoc.userId));
      }
    });

    it("access_ended: the associate lost the client's grant after the request", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 0, { as: P.assoc });
      await h.owner.update(schema.clientAssignments).set({ deletedAt: new Date() }).where(eq(schema.clientAssignments.userId, P.assoc.userId));
      try {
        script(...happy());
        await expectClosed(jobId, r, "access_ended");
      } finally {
        await h.owner.update(schema.clientAssignments).set({ deletedAt: null }).where(eq(schema.clientAssignments.userId, P.assoc.userId));
      }
    });

    it("access_ended: the report was finalized after the request", async () => {
      const r = await mkReport(P, { status: "generated" });
      const jobId = await enqueue(P, r, 0);
      await h.owner.update(schema.reports).set({ status: "finalized", finalizedAt: new Date() }).where(eq(schema.reports.id, r.reportId));
      script(...happy());
      await expectClosed(jobId, r, "access_ended");
      expect((await reportRow(r.reportId)).status).toBe("finalized");
      expect(await versionRows(r.sections[0].id)).toHaveLength(0);
    });

    it("access_ended: the report was soft-deleted after the request", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 0);
      await h.owner.update(schema.reports).set({ deletedAt: new Date() }).where(eq(schema.reports.id, r.reportId));
      script(...happy());
      await expectClosed(jobId, r, "access_ended");
    });

    it("stale: the notes were deleted after the request", async () => {
      const r = await mkReport(P);
      const jobId = await enqueue(P, r, 0);
      await h.owner.delete(schema.reportNotes).where(eq(schema.reportNotes.reportId, r.reportId));
      script(...happy());
      await expectClosed(jobId, r, "stale");
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("stub mode goes through the same job", () => {
    let P: Practice;
    beforeAll(async () => {
      P = await makePractice("stub");
    });

    it("a stub job: one fixed prompt, ai_generated version 1 with the stub metadata, audit rows with the job id; no notes needed", async () => {
      const r = await mkReport(P, { notes: null });
      const jobId = await enqueue(P, r, 0, { mode: "stub" });
      script(reply("ready"));
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });
      expect(outbound).toHaveLength(1);
      expect(outbound[0].url).toBe(`${ENDPOINT}/v1/chat/completions`);
      const [v] = await versionRows(r.sections[0].id);
      expect(v).toMatchObject({ versionNumber: 1, editType: "ai_generated", content: { text: "ready" } });
      expect(v.llmMetadata).toMatchObject({ mode: "stub", costUsd: 0 });
      expect(await jobRow(jobId)).toMatchObject({ status: "succeeded", resultCode: "generated", resultVersionId: v.id, mode: "stub" });
      const [done] = await h.owner.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, P.orgId), eq(schema.auditLog.action, "report.generated"), eq(schema.auditLog.resourceId, v.id)));
      expect(done).toMatchObject({ actorUserId: P.owner.userId, requestId: null, metadata: { mode: "stub", job_id: jobId, from_status: "draft" } });
      expect((await reportRow(r.reportId)).status).toBe("generated");
      await expectTidy(P, r.reportId, jobId);
    });

    it("a failing stub job: failed/unreachable and the report goes to error, with the failure row carrying the job id", async () => {
      const r = await mkReport(P, { notes: null });
      const jobId = await enqueue(P, r, 0, { mode: "stub" });
      script(() => Promise.reject(new TypeError("fetch failed")));
      expect(await runner.runGenerationJob(jobId, P.orgId)).toEqual({ ran: true, status: "failed", failureCode: "unreachable" });
      expect((await reportRow(r.reportId)).status).toBe("error");
      const [failed] = await auditFor(P.orgId, "report.generation_failed", r.reportId);
      expect(failed).toMatchObject({ metadata: { reason: "unreachable", mode: "stub", job_id: jobId } });
      await expectTidy(P, r.reportId, jobId);
    });
  });

  // ---------------------------------------------------------------------------------------
  describe("one practice cannot run or read another's job", () => {
    it("a job id from another practice is not found for this practice's runner, and stays queued for its own", async () => {
      const A = await makePractice("tenant-a");
      const B = await makePractice("tenant-b");
      const r = await mkReport(A);
      const jobId = await enqueue(A, r, 0);
      script(...happy());

      expect(await runner.runGenerationJob(jobId, B.orgId)).toEqual({ ran: false, reason: "not_found" });
      expect(outbound).toHaveLength(0);
      expect(await jobRow(jobId)).toMatchObject({ status: "queued", attempts: 0, organizationId: A.orgId });
      // The data layer's own reads agree: B's context finds nothing of A's job.
      const direct = await jobsData.claimJob({ organizationId: B.orgId }, jobId);
      expect(direct).toEqual({ ok: false, reason: "not_found" });

      expect(await runner.runGenerationJob(jobId, A.orgId)).toEqual({ ran: true, status: "succeeded", resultCode: "generated" });
      // Nothing was written for B: only the rows its own seeding made.
      expect((await allAudit(B.orgId)).map((a) => a.action).sort()).toEqual(["methodology_prompt.created", "template.created"]);
    });

    it("unknown or malformed ids never throw and never touch a model", async () => {
      const A = await makePractice("ids");
      expect(await runner.runGenerationJob(crypto.randomUUID(), A.orgId)).toEqual({ ran: false, reason: "not_found" });
      expect(await runner.runGenerationJob("not-a-uuid", A.orgId)).toEqual({ ran: false, reason: "not_found" });
      expect(await runner.runGenerationJob(crypto.randomUUID(), "x'; drop table jobs;--")).toEqual({ ran: false, reason: "not_found" });
      expect(outbound).toHaveLength(0);
    });
  });
});

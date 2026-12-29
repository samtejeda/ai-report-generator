import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, getTableName, sql } from "drizzle-orm";
import { Pool } from "@neondatabase/serverless";
import { drizzle, type NeonDatabase } from "drizzle-orm/neon-serverless";
import * as schema from "./schema";
import { loadActivePrompt, loadPromptById } from "@/lib/ai/prompt-loader";
import { TENANT_TABLES, tenantDb } from "./tenant";

// Integration tests against a scratch Neon branch (D7: the `test` branch of the dev
// project). They need TEST_* variables from .env.test.local (gitignored) and are skipped
// when absent, so CI and fresh clones are unaffected. They NEVER fall back to
// DATABASE_URL. Synthetic data only. Rows in audit_log / methodology_prompts cannot be
// deleted by design, so each run uses fresh random organizations; reset the test branch
// from dev when it gets heavy.
try {
  process.loadEnvFile(".env.test.local");
} catch {}

// These tests talk to Neon over the internet and every tenantDb call is a transaction, so
// the 5 s default makes them flaky on a slow connection. This file only; unit tests keep 5 s.
vi.setConfig({ testTimeout: 30_000 });

const OWNER_URL = process.env.TEST_DATABASE_URL;
const APP_PASSWORD = process.env.TEST_APP_ROLE_PASSWORD;
const ENABLED = Boolean(OWNER_URL && APP_PASSWORD && /^[a-f0-9]{32,}$/.test(APP_PASSWORD));
const APP_ROLE = "app_runtime_test";

// Postgres SQLSTATE codes
const INSUFFICIENT_PRIVILEGE = "42501";
const RESTRICT_VIOLATION = "23001";
const FK_VIOLATION = "23503";
const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const NO_DATA_FOUND = "P0002";
const FEATURE_NOT_SUPPORTED = "0A000";

function pgCode(e: unknown): string | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur && typeof cur === "object"; i++) {
    const rec = cur as { code?: unknown; cause?: unknown };
    if (typeof rec.code === "string" && /^[0-9A-Z]{5}$/.test(rec.code)) return rec.code;
    cur = rec.cause;
  }
  return undefined;
}

async function expectPgError(p: PromiseLike<unknown>, code: string) {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err, "expected the statement to fail").toBeDefined();
  expect(pgCode(err), String((err as Error)?.message)).toBe(code);
}

function vec(hot: number): number[] {
  return Array.from({ length: 768 }, (_, i) => (i === hot ? 1 : 0));
}

type AppDb = NeonDatabase<typeof schema>;

// Every table the registry says is tenant data, plus organizations (its id is the tenant).
const TENANT_TABLE_NAMES = [...TENANT_TABLES.map((t) => getTableName(t)), "organizations"];
const INVALID_TEXT_REPRESENTATION = "22P02";

describe.skipIf(!ENABLED)("database integration (Neon test branch)", () => {
  let ownerPool: Pool;
  let appPool: Pool;
  let appConnectionString = "";
  let owner: NeonDatabase<typeof schema>; // table owner: fixtures + trigger checks
  let app: NeonDatabase<typeof schema>; // app_runtime member: what production uses

  // Raw SQL as the app role, inside a transaction bound to one tenant exactly as tenantDb
  // does it. Used where a test needs to send statements tenantDb deliberately cannot.
  const asOrg = <R>(orgId: string, fn: (tx: AppDb) => Promise<R>): Promise<R> =>
    app.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.organization_id', ${orgId}, true)`);
      return fn(tx as unknown as AppDb);
    });

  type Fx = {
    orgId: string;
    userId: string;
    templateId: string;
    template2Id: string;
    promptId: string;
    prompt2Id: string;
    clientId: string;
    client2Id: string;
    reportId: string;
    sectionId: string;
    versionId: string;
  };

  async function seedClientSubtree(orgId: string, userId: string, templateId: string, promptId: string, label: string) {
    // One transaction for the whole subtree: each tenantDb call on its own is a transaction
    // with a tenant-binding round trip, which makes large fixtures slow.
    return tenantDb({ organizationId: orgId }, owner).transaction(async (t) => {
      const [client] = await t.insert(schema.clients, { displayName: `Synthetic ${label}` });
      const [report] = await t.insert(schema.reports, {
        clientId: client.id,
        templateId,
        methodologyPromptId: promptId,
        createdByUserId: userId,
      });
      const [section] = await t.insert(schema.reportSections, {
        reportId: report.id,
        sectionKey: "summary",
        sectionType: "prose",
        position: 1,
      });
      await t.insert(schema.reportVersions, [
        { reportId: report.id, sectionId: section.id, versionNumber: 1, editType: "ai_generated", content: { text: "synthetic" } },
        { reportId: report.id, sectionId: section.id, versionNumber: 2, editType: "human_edit", content: { text: "synthetic edit" }, createdByUserId: userId },
      ]);
      await t.insert(schema.reportNotes, { reportId: report.id, content: "synthetic session notes", createdByUserId: userId });
      await t.insert(schema.clientHistory, { clientId: client.id, entryType: "note", occurredOn: "2026-01-01", summary: "synthetic", createdByUserId: userId });
      await t.insert(schema.clientAssignments, { clientId: client.id, userId, assignedByUserId: userId });
      const [doc] = await t.insert(schema.ragDocuments, { clientId: client.id, sourceType: "client_note", title: "synthetic note" });
      const [chunk] = await t.insert(schema.ragChunks, { documentId: doc.id, chunkIndex: 0, content: "synthetic chunk" });
      await t.insert(schema.ragEmbeddings, { chunkId: chunk.id, model: "test-model", embedding: vec(1) });
      await t.insert(schema.jobs, { type: "synthetic", resourceType: "report", resourceId: report.id });
      await t.insert(schema.auditLog, { action: "client.read", resourceType: "client", resourceId: client.id });
      return { clientId: client.id, reportId: report.id, sectionId: section.id, docId: doc.id, chunkId: chunk.id };
    });
  }

  async function seedOrg(label: string): Promise<Fx> {
    const [org] = await owner.insert(schema.organizations).values({ name: `Synthetic Org ${label}` }).returning();
    const t = tenantDb({ organizationId: org.id }, owner);
    const [user] = await t.insert(schema.users, { email: `${label.toLowerCase()}-${org.id}@example.test`, displayName: `Synthetic User ${label}`, role: "owner" });
    const [tpl] = await t.insert(schema.reportTemplates, { slug: "psychoed", name: "Synthetic template", structure: { sections: [] } });
    const [tpl2] = await t.insert(schema.reportTemplates, { slug: "other", name: "Synthetic template 2", structure: { sections: [] } });
    const [p1] = await t.insert(schema.methodologyPrompts, { templateId: tpl.id, versionNumber: 1, content: { note: "synthetic placeholder" }, notes: "synthetic v1", createdByUserId: user.id });
    const [p2] = await t.insert(schema.methodologyPrompts, { templateId: tpl2.id, versionNumber: 1, content: { note: "synthetic placeholder" }, notes: "synthetic other", createdByUserId: user.id });
    await t.update(schema.reportTemplates, tpl.id, { activeMethodologyPromptId: p1.id });
    const sub = await seedClientSubtree(org.id, user.id, tpl.id, p1.id, `${label}-1`);
    const [client2] = await t.insert(schema.clients, { displayName: `Synthetic ${label}-2` });
    await t.insert(schema.readLimitCounters, { userId: user.id, key: "report_state", windowStart: new Date(), count: 1 });
    // A pending invitation (a made-up hash: 64 hex characters from two random UUIDs).
    await t.insert(schema.invitations, {
      email: `invitee-${org.id}@example.test`,
      tokenHash: (crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "").slice(0, 64),
      invitedBy: user.id,
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    });
    const [version] = await owner.select().from(schema.reportVersions).where(eq(schema.reportVersions.reportId, sub.reportId)).limit(1);
    return {
      orgId: org.id, userId: user.id, templateId: tpl.id, template2Id: tpl2.id, promptId: p1.id, prompt2Id: p2.id,
      clientId: sub.clientId, client2Id: client2.id, reportId: sub.reportId, sectionId: sub.sectionId, versionId: version.id,
    };
  }

  let A: Fx;
  let B: Fx;
  let tA: ReturnType<typeof tenantDb>;
  let tB: ReturnType<typeof tenantDb>;

  beforeAll(async () => {
    ownerPool = new Pool({ connectionString: OWNER_URL });
    owner = drizzle(ownerPool, { schema });

    // Login role = member of app_runtime, created with SQL (not the Neon console), so it
    // inherits only the migration's grants. Password comes from the gitignored env file.
    const exists = await owner.execute(sql`select 1 from pg_roles where rolname = ${APP_ROLE}`);
    const stmt = exists.rows.length ? "ALTER ROLE" : "CREATE ROLE";
    const tail = exists.rows.length ? "" : " IN ROLE app_runtime";
    await owner.execute(sql.raw(`${stmt} ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}'${tail}`));

    const appUrl = new URL(OWNER_URL!);
    appUrl.username = APP_ROLE;
    appUrl.password = APP_PASSWORD!;
    appConnectionString = appUrl.toString();
    appPool = new Pool({ connectionString: appConnectionString });
    app = drizzle(appPool, { schema });

    A = await seedOrg("A");
    B = await seedOrg("B");
    tA = tenantDb({ organizationId: A.orgId }, app);
    tB = tenantDb({ organizationId: B.orgId }, app);
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await ownerPool?.end();
  });

  describe("role lockdown", () => {
    it("the login role is a plain app_runtime member: not superuser, no bypass, no broad data roles", async () => {
      const r = await app.execute(sql`
        select r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
               pg_has_role(current_user, 'app_runtime', 'member') as is_app_runtime,
               pg_has_role(current_user, 'neon_superuser', 'member') as is_neon_superuser,
               pg_has_role(current_user, 'pg_write_all_data', 'member') as can_write_all,
               pg_has_role(current_user, 'pg_read_all_data', 'member') as can_read_all
        from pg_roles r where r.rolname = current_user`);
      expect(r.rows[0]).toMatchObject({
        rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false,
        is_app_runtime: true, is_neon_superuser: false, can_write_all: false, can_read_all: false,
      });
    });

    it("cannot create organizations, delete clinical rows, or truncate", async () => {
      await expectPgError(app.execute(sql`insert into organizations (name) values ('x')`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(app.execute(sql`delete from clients where id = ${A.clientId}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(app.execute(sql`delete from reports where id = ${A.reportId}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(app.execute(sql`truncate clients cascade`), INSUFFICIENT_PRIVILEGE);
    });
  });

  describe("cross-tenant isolation (audit 04 item 1)", () => {
    it("org A cannot read org B rows, by list or by id", async () => {
      const mine = await tA.find(schema.clients, { limit: 50 });
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((c) => c.organizationId === A.orgId)).toBe(true);
      expect(await tA.get(schema.clients, B.clientId)).toBeUndefined();
      expect(await tA.get(schema.reports, B.reportId)).toBeUndefined();
      expect(await tA.get(schema.methodologyPrompts, B.promptId)).toBeUndefined();
      expect(await tA.find(schema.auditLog, { limit: 50 })).toSatisfy((rows: { organizationId: string }[]) =>
        rows.every((r) => r.organizationId === A.orgId),
      );
    });

    it("org A cannot update or soft-delete org B rows (0 rows, B unchanged)", async () => {
      expect(await tA.update(schema.clients, B.clientId, { displayName: "HIJACKED" })).toHaveLength(0);
      expect(await tA.softDelete(schema.clients, B.clientId)).toHaveLength(0);
      const [row] = await owner.select().from(schema.clients).where(eq(schema.clients.id, B.clientId));
      expect(row.displayName).not.toBe("HIJACKED");
      expect(row.deletedAt).toBeNull();
    });

    it("org A cannot write a row that points at org B's parent (composite FK)", async () => {
      await expectPgError(
        tA.insert(schema.reports, { clientId: B.clientId, templateId: A.templateId, methodologyPromptId: A.promptId, createdByUserId: A.userId }),
        FK_VIOLATION,
      );
      await expectPgError(
        tA.insert(schema.reportVersions, { reportId: A.reportId, sectionId: B.sectionId, versionNumber: 99, editType: "ai_generated", content: {} }),
        FK_VIOLATION,
      );
      await expectPgError(
        tA.insert(schema.reports, { clientId: A.clientId, templateId: B.templateId, methodologyPromptId: B.promptId, createdByUserId: A.userId }),
        FK_VIOLATION,
      );
    });

    it("organization_id cannot be changed on an existing row, even with raw SQL", async () => {
      await expectPgError(
        asOrg(A.orgId, (tx) => tx.execute(sql`update clients set organization_id = ${B.orgId} where id = ${A.clientId}`)),
        RESTRICT_VIOLATION,
      );
      await expectPgError(owner.execute(sql`update clients set organization_id = ${B.orgId} where id = ${A.clientId}`), RESTRICT_VIOLATION);
    });
  });

  describe("row-level security (audit 04 item 1; migration 0004)", () => {
    const rowCount = async (table: string, where = "") =>
      Number((await owner.execute(sql.raw(`select count(*)::int as n from "${table}" ${where}`))).rows[0].n);

    it("the database and the registry agree: every table with organization_id has RLS on and a policy for app_runtime", async () => {
      const r = await owner.execute(sql`
        select c.relname::text as name, c.relrowsecurity as rls,
               exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and 'app_runtime' = any (p.roles)) as has_policy
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
          and (c.relname = 'organizations'
               or exists (select 1 from information_schema.columns col
                          where col.table_schema = 'public' and col.table_name = c.relname and col.column_name = 'organization_id'))`);
      const rows = r.rows as { name: string; rls: boolean; has_policy: boolean }[];
      expect(rows.map((x) => x.name).sort()).toEqual([...TENANT_TABLE_NAMES].sort());
      for (const row of rows) {
        expect(row.rls, `${row.name}: RLS enabled`).toBe(true);
        expect(row.has_policy, `${row.name}: policy for app_runtime`).toBe(true);
      }
    });

    it.each(TENANT_TABLE_NAMES)("%s: raw SQL with no filter shows A only A's rows, B only B's, and no tenant nothing", async (name) => {
      const count = (where = "") => sql.raw(`select count(*)::int as n from "${name}" ${where}`);
      const asA = (where?: string) => asOrg(A.orgId, (tx) => tx.execute(count(where))).then((r) => Number(r.rows[0].n));
      const asB = (where?: string) => asOrg(B.orgId, (tx) => tx.execute(count(where))).then((r) => Number(r.rows[0].n));
      const other = (id: string) => (name === "organizations" ? `where id <> '${id}'` : `where organization_id <> '${id}'`);

      expect(await asA(), `${name}: A sees its own rows`).toBeGreaterThan(0);
      expect(await asA(other(A.orgId)), `${name}: A sees none of B's`).toBe(0);
      expect(await asB(), `${name}: B sees its own rows`).toBeGreaterThan(0);
      expect(await asB(other(B.orgId)), `${name}: B sees none of A's`).toBe(0);
      // No tenant bound: fails closed even though the role has SELECT.
      expect(Number((await app.execute(count())).rows[0].n), `${name}: nothing without a tenant`).toBe(0);
    });

    it.each(TENANT_TABLE_NAMES)("%s: org A cannot update or delete org B's rows, even with raw SQL", async (name) => {
      const priv = await owner.execute(
        sql`select has_table_privilege(${APP_ROLE}, ${name}, 'UPDATE') as u, has_table_privilege(${APP_ROLE}, ${name}, 'DELETE') as d`,
      );
      const { u, d } = priv.rows[0] as { u: boolean; d: boolean };
      const key = name === "organizations" ? "id" : "organization_id";
      const before = await rowCount(name, `where ${key} = '${B.orgId}'`);
      expect(before, `${name}: org B has fixture rows`).toBeGreaterThan(0);

      if (u) {
        const r = await asOrg(A.orgId, (tx) => tx.execute(sql.raw(`update "${name}" set ${key} = ${key} where ${key} = '${B.orgId}'`)));
        expect(r.rowCount, `${name}: update touched B rows`).toBe(0);
      }
      if (d) {
        const r = await asOrg(A.orgId, (tx) => tx.execute(sql.raw(`delete from "${name}" where ${key} = '${B.orgId}'`)));
        expect(r.rowCount, `${name}: delete touched B rows`).toBe(0);
      }
      expect(await rowCount(name, `where ${key} = '${B.orgId}'`), `${name}: B's rows unchanged`).toBe(before);
    });

    it("org A cannot insert rows for org B, even with raw SQL; the same statement for A works", async () => {
      await expectPgError(
        asOrg(A.orgId, (tx) => tx.execute(sql`insert into clients (organization_id, display_name) values (${B.orgId}, 'cross-tenant')`)),
        INSUFFICIENT_PRIVILEGE,
      );
      await expectPgError(
        asOrg(A.orgId, (tx) => tx.execute(sql`insert into audit_log (organization_id, action, resource_type) values (${B.orgId}, 'forged', 'client')`)),
        INSUFFICIENT_PRIVILEGE,
      );
      const ok = await asOrg(A.orgId, (tx) => tx.execute(sql`insert into clients (organization_id, display_name) values (${A.orgId}, 'own tenant control') returning id`));
      expect(ok.rows).toHaveLength(1);
    });

    it("organizations: a tenant sees only its own row and cannot rename another", async () => {
      const seen = await asOrg(A.orgId, (tx) => tx.execute(sql`select id from organizations`));
      expect(seen.rows.map((r) => r.id)).toEqual([A.orgId]);
      const r = await asOrg(A.orgId, (tx) => tx.execute(sql`update organizations set name = 'HIJACKED' where id = ${B.orgId}`));
      expect(r.rowCount).toBe(0);
      expect((await tB.organization())?.name).not.toBe("HIJACKED");
      expect((await tA.organization())?.id).toBe(A.orgId);
    });

    it("a setting that is not a UUID makes the query error instead of matching anything", async () => {
      await expectPgError(asOrg("not-a-uuid", (tx) => tx.execute(sql`select count(*) from clients`)), INVALID_TEXT_REPRESENTATION);
    });

    it("a pooled connection reused by the next request carries no tenant (commit and rollback)", async () => {
      const solo = new Pool({ connectionString: appConnectionString, max: 1 }); // forces the same connection
      try {
        const db = drizzle(solo, { schema });
        const bound = await db.transaction(async (tx) => {
          await tx.execute(sql`select set_config('app.organization_id', ${A.orgId}, true)`);
          return Number((await tx.execute(sql`select count(*)::int as n from clients`)).rows[0].n);
        });
        expect(bound).toBeGreaterThan(0);
        expect(Number((await db.execute(sql`select count(*)::int as n from clients`)).rows[0].n)).toBe(0);

        await expectPgError(
          db.transaction(async (tx) => {
            await tx.execute(sql`select set_config('app.organization_id', ${A.orgId}, true)`);
            await tx.execute(sql`select 1/0`);
          }),
          "22012",
        );
        expect(Number((await db.execute(sql`select count(*)::int as n from clients`)).rows[0].n)).toBe(0);
        const leftover = await db.execute(sql`select current_setting('app.organization_id', true) as v`);
        expect([null, ""]).toContain(leftover.rows[0].v);
      } finally {
        await solo.end();
      }
    });

    it("concurrent requests for different tenants never see each other's rows", async () => {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) => {
          const orgId = i % 2 ? A.orgId : B.orgId;
          return (i % 2 ? tA : tB).find(schema.clients, { limit: 50 }).then((rows) => ({ orgId, rows }));
        }),
      );
      for (const { orgId, rows } of results) {
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((c) => c.organizationId === orgId)).toBe(true);
      }
    });

    it("purge_client refuses an organization other than the session tenant (it bypasses RLS, so it checks itself)", async () => {
      await expectPgError(
        asOrg(A.orgId, (tx) => tx.execute(sql`select purge_client(${B.orgId}::uuid, ${B.clientId}::uuid)`)),
        INSUFFICIENT_PRIVILEGE,
      );
      await expectPgError(app.execute(sql`select purge_client(${B.orgId}::uuid, ${B.clientId}::uuid)`), INSUFFICIENT_PRIVILEGE);
      expect(await rowCount("clients", `where id = '${B.clientId}'`)).toBe(1);
    });
  });

  describe("immutability and append-only (audit 05 item 7, audit 04 item 9)", () => {
    it("report_versions: UPDATE and DELETE fail for the app (privileges) and for the owner (triggers)", async () => {
      await expectPgError(app.execute(sql`update report_versions set content = '{}'::jsonb where id = ${A.versionId}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(app.execute(sql`delete from report_versions where id = ${A.versionId}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(owner.execute(sql`update report_versions set content = '{}'::jsonb where id = ${A.versionId}`), RESTRICT_VIOLATION);
      await expectPgError(owner.execute(sql`delete from report_versions where id = ${A.versionId}`), RESTRICT_VIOLATION);
      await expectPgError(owner.execute(sql`truncate report_versions`), RESTRICT_VIOLATION);
    });

    it("methodology_prompts: UPDATE, DELETE, TRUNCATE all fail", async () => {
      await expectPgError(app.execute(sql`update methodology_prompts set notes = 'x' where id = ${A.promptId}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(owner.execute(sql`update methodology_prompts set notes = 'x' where id = ${A.promptId}`), RESTRICT_VIOLATION);
      await expectPgError(app.execute(sql`delete from methodology_prompts where id = ${A.promptId}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(owner.execute(sql`delete from methodology_prompts where id = ${A.promptId}`), RESTRICT_VIOLATION);
      // Postgres itself refuses a plain TRUNCATE of a table that FKs reference...
      await expectPgError(owner.execute(sql`truncate methodology_prompts`), FEATURE_NOT_SUPPORTED);
      // ...and CASCADE reaches report_versions, whose truncate trigger aborts the whole statement.
      await expectPgError(owner.execute(sql`truncate methodology_prompts cascade`), RESTRICT_VIOLATION);
      await expectPgError(owner.execute(sql`truncate clients cascade`), RESTRICT_VIOLATION);
    });

    it("audit_log: the app can append and read, but never update, delete, or truncate", async () => {
      const [row] = await tA.insert(schema.auditLog, { action: "client.read", resourceType: "client", resourceId: A.clientId, metadata: { via: "integration-test" } });
      expect(row.organizationId).toBe(A.orgId);
      await expectPgError(app.execute(sql`update audit_log set action = 'x' where id = ${row.id}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(app.execute(sql`delete from audit_log where id = ${row.id}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(owner.execute(sql`update audit_log set action = 'x' where id = ${row.id}`), RESTRICT_VIOLATION);
      await expectPgError(owner.execute(sql`delete from audit_log where id = ${row.id}`), RESTRICT_VIOLATION);
      await expectPgError(owner.execute(sql`truncate audit_log`), RESTRICT_VIOLATION);
    });

    it("the app can insert report versions, and a duplicate version number is rejected", async () => {
      const [v3] = await tA.insert(schema.reportVersions, { reportId: A.reportId, sectionId: A.sectionId, versionNumber: 3, editType: "ai_regenerated_section", content: { text: "synthetic v3" } });
      expect(v3.versionNumber).toBe(3);
      await expectPgError(
        tA.insert(schema.reportVersions, { reportId: A.reportId, sectionId: A.sectionId, versionNumber: 3, editType: "ai_generated", content: {} }),
        UNIQUE_VIOLATION,
      );
    });

    it("a FK cascade cannot bypass the trigger: deleting a client with versions outside purge fails", async () => {
      await expectPgError(owner.execute(sql`delete from clients where id = ${A.clientId}`), RESTRICT_VIOLATION);
      expect(await tA.get(schema.clients, A.clientId)).toBeDefined();
    });

    it("manually setting the purge flag does not let the app delete versions", async () => {
      await expectPgError(
        app.transaction(async (tx) => {
          await tx.execute(sql`select set_config('app.purge', 'on', true)`);
          await tx.execute(sql`delete from report_versions where id = ${A.versionId}`);
        }),
        INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  describe("unique constraints and checks (audit 05 item 3)", () => {
    it("a second prompt with the same version number for a template is rejected", async () => {
      await expectPgError(
        tA.insert(schema.methodologyPrompts, { templateId: A.templateId, versionNumber: 1, content: {}, notes: "dup", createdByUserId: A.userId }),
        UNIQUE_VIOLATION,
      );
    });

    it("exactly one active prompt per template: a pointer that can only name this template's own prompt", async () => {
      // Pointing at another template's prompt is rejected by the composite FK.
      await expectPgError(tA.update(schema.reportTemplates, A.templateId, { activeMethodologyPromptId: A.prompt2Id }), FK_VIOLATION);
      // Pointing at another org's prompt is rejected too.
      await expectPgError(tA.update(schema.reportTemplates, A.templateId, { activeMethodologyPromptId: B.promptId }), FK_VIOLATION);
      // Activating a new version is moving the pointer; the prompt rows are untouched.
      const [p2] = await tA.insert(schema.methodologyPrompts, { templateId: A.templateId, versionNumber: 2, content: { note: "synthetic placeholder" }, notes: "synthetic v2", createdByUserId: A.userId });
      const [tpl] = await tA.update(schema.reportTemplates, A.templateId, { activeMethodologyPromptId: p2.id });
      expect(tpl.activeMethodologyPromptId).toBe(p2.id);
      const [old] = await owner.select().from(schema.methodologyPrompts).where(eq(schema.methodologyPrompts.id, A.promptId));
      expect(old.notes).toBe("synthetic v1");
    });

    it("a report can only use a prompt that belongs to its template", async () => {
      await expectPgError(
        tA.insert(schema.reports, { clientId: A.clientId, templateId: A.templateId, methodologyPromptId: A.prompt2Id, createdByUserId: A.userId }),
        FK_VIOLATION,
      );
    });

    it("duplicate active template slug and external id are rejected; soft-deleted ones are not", async () => {
      await expectPgError(tA.insert(schema.reportTemplates, { slug: "psychoed", name: "dup", structure: {} }), UNIQUE_VIOLATION);
      await tA.insert(schema.clients, { displayName: "ext-1", externalId: "EXT-1" });
      await expectPgError(tA.insert(schema.clients, { displayName: "ext-1 dup", externalId: "EXT-1" }), UNIQUE_VIOLATION);
      // Same external id in another tenant is fine.
      await tB.insert(schema.clients, { displayName: "ext-1 in B", externalId: "EXT-1" });
    });

    it("check constraints: human edits need an author; finalized needs finalized_at", async () => {
      await expectPgError(
        tA.insert(schema.reportVersions, { reportId: A.reportId, sectionId: A.sectionId, versionNumber: 50, editType: "human_edit", content: {} }),
        CHECK_VIOLATION,
      );
      // 0013: the transition trigger (draft -> finalized) fires before the CHECK constraint can.
      await expectPgError(tA.update(schema.reports, A.reportId, { status: "finalized" }), RESTRICT_VIOLATION);
      await expectPgError(tA.update(schema.reports, A.reportId, { finalizedAt: new Date() }), CHECK_VIOLATION);
      await expectPgError(
        tA.insert(schema.ragDocuments, { sourceType: "client_note", title: "orphaned client content" }),
        CHECK_VIOLATION,
      );
    });
  });

  describe("triggers and vectors", () => {
    it("updated_at moves on update", async () => {
      const [before] = await tA.insert(schema.clients, { displayName: "tick" });
      await new Promise((r) => setTimeout(r, 25));
      const [after] = await tA.update(schema.clients, before.id, { gradeLevel: "3" });
      expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
      expect(after.createdAt.getTime()).toBe(before.createdAt.getTime());
    });

    it("pgvector: similarity search is tenant-filtered and the HNSW cosine index exists", async () => {
      const idx = await owner.execute(sql`select indexdef from pg_indexes where indexname = 'rag_embeddings_embedding_hnsw_idx'`);
      expect(String(idx.rows[0]?.indexdef)).toMatch(/hnsw.*vector_cosine_ops/);
      // Org B holds an identical vector for its own chunk; a search scoped to A must only see A's.
      const q = `[${vec(1).join(",")}]`;
      const hitsA = await asOrg(A.orgId, (tx) =>
        tx.execute(sql`select organization_id from rag_embeddings where organization_id = ${A.orgId} order by embedding <=> ${q}::vector limit 5`),
      );
      expect(hitsA.rows.length).toBeGreaterThan(0);
      expect(hitsA.rows.every((r) => r.organization_id === A.orgId)).toBe(true);
    });
  });

  describe("client assignments (feat/auth-authz; migration 0009)", () => {
    it("the app can assign and end an assignment, but never delete one or re-point it", async () => {
      const [row] = await tA.insert(schema.clientAssignments, { clientId: A.client2Id, userId: A.userId, assignedByUserId: A.userId });
      expect(row.organizationId).toBe(A.orgId);
      await expectPgError(app.execute(sql`delete from client_assignments where id = ${row.id}`), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update client_assignments set client_id = ${A.clientId} where id = ${row.id}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update client_assignments set user_id = ${A.userId} where id = ${row.id}`)), INSUFFICIENT_PRIVILEGE);
      const ended = await tA.softDelete(schema.clientAssignments, row.id);
      expect(ended).toHaveLength(1);
      expect(ended[0].deletedAt).not.toBeNull();
    });

    it("one active assignment per client and user; an ended one can be granted again", async () => {
      const [first] = await tA.insert(schema.clientAssignments, { clientId: A.client2Id, userId: A.userId, assignedByUserId: A.userId });
      await expectPgError(tA.insert(schema.clientAssignments, { clientId: A.client2Id, userId: A.userId, assignedByUserId: A.userId }), UNIQUE_VIOLATION);
      await tA.softDelete(schema.clientAssignments, first.id);
      const [again] = await tA.insert(schema.clientAssignments, { clientId: A.client2Id, userId: A.userId, assignedByUserId: A.userId });
      expect(again.id).not.toBe(first.id);
      await tA.softDelete(schema.clientAssignments, again.id);
    });

    it("an assignment cannot cross organizations (composite FKs), and org B cannot see or end org A's", async () => {
      await expectPgError(tA.insert(schema.clientAssignments, { clientId: B.clientId, userId: A.userId, assignedByUserId: A.userId }), FK_VIOLATION);
      await expectPgError(tA.insert(schema.clientAssignments, { clientId: A.client2Id, userId: B.userId, assignedByUserId: A.userId }), FK_VIOLATION);
      await expectPgError(tA.insert(schema.clientAssignments, { clientId: A.client2Id, userId: A.userId, assignedByUserId: B.userId }), FK_VIOLATION);
      const mine = await tA.find(schema.clientAssignments, { limit: 50 });
      expect(mine.length).toBeGreaterThan(0);
      const theirs = await tB.find(schema.clientAssignments, { limit: 50 });
      expect(theirs.every((r) => r.organizationId === B.orgId)).toBe(true);
      expect(await tB.softDelete(schema.clientAssignments, mine[0].id)).toHaveLength(0);
    });
  });

  describe("hard deletion (purge_client)", () => {
    it("removes the client and every derived row, leaves other clients, other tenants, and the audit trail", async () => {
      const own = tenantDb({ organizationId: A.orgId }, owner);
      const victim = await seedClientSubtree(A.orgId, A.userId, A.templateId, A.promptId, "purge-victim");
      // Another client's history entry links to the victim's report: purge must not be blocked by it.
      await own.insert(schema.clientHistory, { clientId: A.client2Id, entryType: "note", occurredOn: "2026-02-02", reportId: victim.reportId, createdByUserId: A.userId });

      const count = async (table: string, where: string, id: string) =>
        Number((await owner.execute(sql.raw(`select count(*)::int as n from ${table} where ${where} = '${id}'`))).rows[0].n);

      const result = await tA.purgeClient(victim.clientId);
      expect(result).toEqual({
        clients: 1, client_history: 1, reports: 1, report_sections: 1, report_versions: 2,
        rag_documents: 1, rag_chunks: 1, rag_embeddings: 1, jobs: 1,
      });

      expect(await count("clients", "id", victim.clientId)).toBe(0);
      expect(await count("reports", "client_id", victim.clientId)).toBe(0);
      expect(await count("report_sections", "report_id", victim.reportId)).toBe(0);
      expect(await count("report_versions", "report_id", victim.reportId)).toBe(0);
      expect(await count("client_history", "client_id", victim.clientId)).toBe(0);
      expect(await count("client_assignments", "client_id", victim.clientId)).toBe(0);
      expect(await count("rag_documents", "client_id", victim.clientId)).toBe(0);
      expect(await count("rag_chunks", "document_id", victim.docId)).toBe(0);
      expect(await count("rag_embeddings", "chunk_id", victim.chunkId)).toBe(0);
      expect(await count("jobs", "resource_id", victim.reportId)).toBe(0);

      // Untouched: the same org's other client, org B's data, and the audit trail.
      expect(await count("clients", "id", A.clientId)).toBe(1);
      expect(await count("report_versions", "report_id", A.reportId)).toBeGreaterThan(0);
      expect(await count("clients", "id", B.clientId)).toBe(1);
      expect(await count("audit_log", "resource_id", victim.clientId)).toBe(1);
      // The cross-client link was cleared rather than blocking the purge.
      const linked = await owner.execute(sql`select report_id from client_history where client_id = ${A.client2Id} and summary is null and occurred_on = '2026-02-02'`);
      expect(linked.rows[0].report_id).toBeNull();
    });

    it("org B cannot purge org A's client", async () => {
      await expectPgError(tB.purgeClient(A.client2Id), NO_DATA_FOUND);
      expect(await tA.get(schema.clients, A.client2Id)).toBeDefined();
    });

    it("purging an unknown client fails cleanly and non-UUID input never reaches SQL", async () => {
      await expectPgError(tA.purgeClient("00000000-0000-4000-8000-000000000000"), NO_DATA_FOUND);
      await expect(tA.purgeClient("1; drop table clients")).rejects.toThrow(/UUID/);
    });
  });
  describe("inference endpoint allow-list (audit 04 item 8; migration 0010)", () => {
    const GOOD = "https://studio-mac.tail1234.ts.net/v1";

    it("the app role cannot write inference_endpoint or model_config, even on its own organization", async () => {
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update organizations set inference_endpoint = ${GOOD} where id = ${A.orgId}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update organizations set model_config = '{"worker":"x"}'::jsonb where id = ${A.orgId}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update organizations set baa_signed_at = now() where id = ${A.orgId}`)), INSUFFICIENT_PRIVILEGE);
      expect((await tA.organization())?.inferenceEndpoint).toBeNull();
    });

    it("the ordinary fields (name, type, state) are still writable through updateOrganization", async () => {
      const [updated] = await tA.updateOrganization({ name: "Synthetic Org A" });
      expect(updated.name).toBe("Synthetic Org A");
    });

    it("the database refuses a value outside the allow-list even from the table owner", async () => {
      for (const bad of ["http://localhost:11434/v1", "https://169.254.169.254", "https://evil.example/.ts.net", "https://a.b.ts.net.evil.example", "http://a.b.ts.net", "https://A.b.ts.net", "https://xn--a.b.ts.net", "https://a.b.ts.net:11434"]) {
        await expectPgError(owner.execute(sql`update organizations set inference_endpoint = ${bad} where id = ${A.orgId}`), CHECK_VIOLATION);
      }
      await expectPgError(owner.execute(sql`update organizations set inference_endpoint = ${"https://" + "a".repeat(250) + ".b.ts.net"} where id = ${A.orgId}`), CHECK_VIOLATION);
      expect((await tA.organization())?.inferenceEndpoint).toBeNull();
    });

    it("setInferenceEndpoint sets and clears the endpoint for this organization only", async () => {
      await tA.setInferenceEndpoint(GOOD);
      expect((await tA.organization())?.inferenceEndpoint).toBe(GOOD);
      expect((await tB.organization())?.inferenceEndpoint).toBeNull();
      await tA.setInferenceEndpoint(null);
      expect((await tA.organization())?.inferenceEndpoint).toBeNull();
    });

    it("a refused value changes nothing, whether the helper or the database says no", async () => {
      await tA.setInferenceEndpoint(GOOD);
      await expect(tA.setInferenceEndpoint("http://localhost:11434/v1")).rejects.toThrow(/inference endpoint refused/);
      // Straight to the function, skipping the helper: the CHECK constraint is the backstop.
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`select set_inference_endpoint(${A.orgId}::uuid, 'http://169.254.169.254')`)), CHECK_VIOLATION);
      expect((await tA.organization())?.inferenceEndpoint).toBe(GOOD);
      await tA.setInferenceEndpoint(null);
    });

    it("the function refuses another organization, and refuses to run with no tenant bound", async () => {
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`select set_inference_endpoint(${B.orgId}::uuid, ${GOOD})`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(app.execute(sql`select set_inference_endpoint(${A.orgId}::uuid, ${GOOD})`), INSUFFICIENT_PRIVILEGE);
      expect((await tB.organization())?.inferenceEndpoint).toBeNull();
      expect((await tA.organization())?.inferenceEndpoint).toBeNull();
    });

    it("only app_runtime may execute the function (not PUBLIC, not the auth role)", async () => {
      const r = await owner.execute(sql`
        select has_function_privilege('app_runtime', 'set_inference_endpoint(uuid,text)', 'EXECUTE') as app,
               has_function_privilege('auth_runtime', 'set_inference_endpoint(uuid,text)', 'EXECUTE') as auth,
               exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where p.proname = 'set_inference_endpoint' and a.grantee = 0) as public_can
      `);
      expect(r.rows[0]).toEqual({ app: true, auth: false, public_can: false });
    });
  });
  describe("a practice keeps an owner (migration 0011)", () => {
    // A fresh practice per test so the counts are exact.
    async function practice(label: string, owners: number) {
      const [org] = await owner.insert(schema.organizations).values({ name: `Synthetic Org ${label}` }).returning();
      const t = tenantDb({ organizationId: org.id }, owner);
      const made: string[] = [];
      for (let i = 0; i < owners; i++) {
        const [u] = await t.insert(schema.users, { email: `${label}-${i}-${org.id}@example.test`, displayName: `Synthetic ${label} ${i}`, role: "owner" });
        made.push(u.id);
      }
      return { orgId: org.id, owners: made };
    }
    const activeOwners = async (orgId: string) =>
      (await owner.execute(sql`select id from users where organization_id = ${orgId} and role = 'owner' and deleted_at is null`)).rows.length;

    it("the only owner cannot be demoted or deactivated, by anyone, in any role", async () => {
      const p = await practice("keep1", 1);
      await expectPgError(owner.execute(sql`update users set role = 'admin' where id = ${p.owners[0]}`), RESTRICT_VIOLATION);
      await expectPgError(owner.execute(sql`update users set deleted_at = now() where id = ${p.owners[0]}`), RESTRICT_VIOLATION);
      // As the application role, through tenantDb, the same.
      const tp = tenantDb({ organizationId: p.orgId }, app);
      await expectPgError(tp.update(schema.users, p.owners[0], { role: "associate" }), RESTRICT_VIOLATION);
      await expectPgError(tp.update(schema.users, p.owners[0], { deletedAt: new Date() }), RESTRICT_VIOLATION);
      expect(await activeOwners(p.orgId)).toBe(1);
    });

    it("with a second owner one can step down, and then the remaining one is protected", async () => {
      const p = await practice("keep2", 2);
      await owner.execute(sql`update users set role = 'admin' where id = ${p.owners[0]}`);
      expect(await activeOwners(p.orgId)).toBe(1);
      await expectPgError(owner.execute(sql`update users set deleted_at = now() where id = ${p.owners[1]}`), RESTRICT_VIOLATION);
      // Promoting someone else first makes it possible again.
      await owner.execute(sql`update users set role = 'owner' where id = ${p.owners[0]}`);
      await owner.execute(sql`update users set deleted_at = now() where id = ${p.owners[1]}`);
      expect(await activeOwners(p.orgId)).toBe(1);
    });

    it("a deactivated owner does not count, and changing other people or other columns is never blocked", async () => {
      const p = await practice("keep3", 2);
      const t = tenantDb({ organizationId: p.orgId }, owner);
      const [assoc] = await t.insert(schema.users, { email: `keep3-assoc-${p.orgId}@example.test`, displayName: "Synthetic assoc", role: "associate" });
      await owner.execute(sql`update users set deleted_at = now() where id = ${p.owners[1]}`);
      await expectPgError(owner.execute(sql`update users set role = 'admin' where id = ${p.owners[0]}`), RESTRICT_VIOLATION);
      await owner.execute(sql`update users set role = 'admin', display_name = 'Synthetic renamed' where id = ${assoc.id}`);
      await owner.execute(sql`update users set display_name = 'Synthetic owner renamed' where id = ${p.owners[0]}`);
      // A deactivated owner can be restored and changed freely: it does not count as an owner.
      await owner.execute(sql`update users set deleted_at = null where id = ${p.owners[1]}`);
      expect(await activeOwners(p.orgId)).toBe(2);
    });

    it("another practice's owners do not count", async () => {
      const a = await practice("keep4a", 1);
      await practice("keep4b", 3);
      await expectPgError(owner.execute(sql`update users set role = 'admin' where id = ${a.owners[0]}`), RESTRICT_VIOLATION);
    });

    it("two owners demoting each other at the same moment: the second is refused (advisory lock)", async () => {
      const p = await practice("keep5", 2);
      const [a, b] = p.owners;
      const c1 = await ownerPool.connect();
      const c2 = await ownerPool.connect();
      try {
        await c1.query("begin");
        await c1.query("update users set role = 'associate' where id = $1", [b]);
        // c1 holds the practice's owner lock until it commits, so c2 has to wait for it.
        const second = c2.query("update users set role = 'associate' where id = $1", [a]).then(
          () => "succeeded" as const,
          (e: unknown) => pgCode(e) ?? "failed",
        );
        await new Promise((r) => setTimeout(r, 1500));
        await c1.query("commit");
        expect(await second).toBe(RESTRICT_VIOLATION);
      } finally {
        await c1.query("rollback").catch(() => {});
        c1.release();
        c2.release();
      }
      expect(await activeOwners(p.orgId)).toBe(1);
    });
  });
  describe("report integrity (feat/report-shell; migration 0013, one step added by 0017)", () => {
    // A fresh report (and one section) for each test, created as the table owner so any starting
    // status can be set directly; the triggers under test fire on UPDATE and on version INSERT.
    async function freshReport(status: "draft" | "generating" | "generated" | "error" | "finalized" = "draft") {
      const [client] = await owner.insert(schema.clients).values({ organizationId: A.orgId, displayName: "Synthetic integrity" }).returning();
      const [report] = await owner
        .insert(schema.reports)
        .values({
          organizationId: A.orgId, clientId: client.id, templateId: A.templateId, methodologyPromptId: A.promptId, createdByUserId: A.userId,
          status, finalizedAt: status === "finalized" ? new Date() : null,
        })
        .returning();
      const [section] = await owner
        .insert(schema.reportSections)
        .values({ organizationId: A.orgId, reportId: report.id, sectionKey: "summary", sectionType: "prose", position: 1 })
        .returning();
      return { reportId: report.id, sectionId: section.id, clientId: client.id };
    }
    const setStatus = (id: string, status: string, finalized = false) =>
      asOrg(A.orgId, (tx) => tx.execute(finalized ? sql`update reports set status = ${status}, finalized_at = now() where id = ${id}` : sql`update reports set status = ${status} where id = ${id}`));

    it("status moves only along the allowed transitions (as the app role)", async () => {
      const r = await freshReport("draft");
      await expectPgError(setStatus(r.reportId, "finalized", true), RESTRICT_VIOLATION); // never straight from draft
      await expectPgError(setStatus(r.reportId, "generated"), RESTRICT_VIOLATION);
      await expectPgError(setStatus(r.reportId, "error"), RESTRICT_VIOLATION);
      await setStatus(r.reportId, "generating");
      await setStatus(r.reportId, "error");
      await expectPgError(setStatus(r.reportId, "finalized", true), RESTRICT_VIOLATION); // not from error
      await setStatus(r.reportId, "generating");
      await expectPgError(setStatus(r.reportId, "draft"), RESTRICT_VIOLATION);
      await setStatus(r.reportId, "generated");
      await expectPgError(setStatus(r.reportId, "draft"), RESTRICT_VIOLATION);
      await setStatus(r.reportId, "generating"); // regenerate (migration 0017); 0013 refused this
      await setStatus(r.reportId, "generated");
      await setStatus(r.reportId, "finalized", true);
      for (const back of ["draft", "generating", "generated", "error"]) await expectPgError(setStatus(r.reportId, back), RESTRICT_VIOLATION);
    });

    it("a finalized report's closing time never moves, even with the status unchanged", async () => {
      const r = await freshReport("finalized");
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update reports set finalized_at = now() + interval '1 day' where id = ${r.reportId}`)), RESTRICT_VIOLATION);
      await asOrg(A.orgId, (tx) => tx.execute(sql`update reports set status = 'finalized' where id = ${r.reportId}`)); // a no-op write is harmless
    });

    it("the table owner is held to the same transitions (the trigger is not a grant)", async () => {
      const r = await freshReport("finalized");
      await expectPgError(owner.execute(sql`update reports set status = 'generated', finalized_at = null where id = ${r.reportId}`), RESTRICT_VIOLATION);
    });

    it("a finalized report accepts no new version, from the app or from the owner; a generated one does", async () => {
      const done = await freshReport("finalized");
      await expectPgError(
        tA.insert(schema.reportVersions, { reportId: done.reportId, sectionId: done.sectionId, versionNumber: 1, editType: "human_edit", content: { text: "late" }, createdByUserId: A.userId }),
        RESTRICT_VIOLATION,
      );
      await expectPgError(
        owner.insert(schema.reportVersions).values({ organizationId: A.orgId, reportId: done.reportId, sectionId: done.sectionId, versionNumber: 1, editType: "ai_generated", content: {} }),
        RESTRICT_VIOLATION,
      );
      const open = await freshReport("generated");
      const [v] = await tA.insert(schema.reportVersions, { reportId: open.reportId, sectionId: open.sectionId, versionNumber: 1, editType: "human_edit", content: { text: "ok" }, createdByUserId: A.userId });
      expect(v.versionNumber).toBe(1);
    });

    it("the app role can no longer re-point a report or rename a section, but can still move status and soft-delete", async () => {
      const r = await freshReport("draft");
      for (const stmt of [
        sql`update reports set client_id = ${A.client2Id} where id = ${r.reportId}`,
        sql`update reports set template_id = ${A.template2Id} where id = ${r.reportId}`,
        sql`update reports set methodology_prompt_id = ${A.prompt2Id} where id = ${r.reportId}`,
        sql`update reports set created_by_user_id = ${A.userId} where id = ${r.reportId}`,
        sql`update reports set created_at = now() where id = ${r.reportId}`,
        sql`update report_sections set section_key = 'renamed' where id = ${r.sectionId}`,
        sql`update report_sections set position = 9 where id = ${r.sectionId}`,
        sql`update report_sections set section_type = 'structured' where id = ${r.sectionId}`,
      ]) await expectPgError(asOrg(A.orgId, (tx) => tx.execute(stmt)), INSUFFICIENT_PRIVILEGE);
      await asOrg(A.orgId, (tx) => tx.execute(sql`update report_sections set updated_at = now() where id = ${r.sectionId}`));
      await asOrg(A.orgId, (tx) => tx.execute(sql`update reports set deleted_at = now() where id = ${r.reportId}`));
      const row = (await owner.select().from(schema.reports).where(eq(schema.reports.id, r.reportId)))[0];
      expect(row.deletedAt).not.toBeNull();
    });

    it("an edit and a finalize at the same moment take turns: finalize waits for the edit, and a finalize that wins refuses the edit", async () => {
      const r = await freshReport("generated");
      const c1 = await appPool.connect();
      const c2 = await appPool.connect();
      const bind = async (c: typeof c1) => {
        await c.query("begin");
        await c.query("select set_config('app.organization_id', $1, true)", [A.orgId]);
      };
      try {
        // 1. An edit is in flight (its insert holds a share lock on the report row).
        await bind(c1);
        await c1.query("insert into report_versions (organization_id, report_id, section_id, version_number, edit_type, content, created_by_user_id) values ($1,$2,$3,1,'human_edit','{\"text\":\"x\"}',$4)", [A.orgId, r.reportId, r.sectionId, A.userId]);
        await bind(c2);
        await c2.query("set local lock_timeout = '700ms'");
        let outcome = "succeeded";
        try {
          await c2.query("update reports set status = 'finalized', finalized_at = now() where id = $1", [r.reportId]);
        } catch (e) {
          outcome = pgCode(e) ?? "failed";
        }
        expect(outcome).toBe("55P03"); // lock_not_available: the finalize had to wait for the edit
        await c2.query("rollback");
        await c1.query("commit");

        // 2. Finalize first: a later edit is refused.
        await bind(c2);
        await c2.query("update reports set status = 'finalized', finalized_at = now() where id = $1", [r.reportId]);
        await c2.query("commit");
        await bind(c1);
        let late = "succeeded";
        try {
          await c1.query("insert into report_versions (organization_id, report_id, section_id, version_number, edit_type, content, created_by_user_id) values ($1,$2,$3,2,'human_edit','{\"text\":\"y\"}',$4)", [A.orgId, r.reportId, r.sectionId, A.userId]);
        } catch (e) {
          late = pgCode(e) ?? "failed";
        }
        expect(late).toBe(RESTRICT_VIOLATION);
      } finally {
        await c1.query("rollback").catch(() => {});
        await c2.query("rollback").catch(() => {});
        c1.release();
        c2.release();
      }
    });
  });

  describe("generated reports may generate again (feat/status-regenerate; migration 0017)", () => {
    async function freshReport(status: "draft" | "generating" | "generated" | "error" | "finalized") {
      const [client] = await owner.insert(schema.clients).values({ organizationId: A.orgId, displayName: "Synthetic regenerate" }).returning();
      const [report] = await owner
        .insert(schema.reports)
        .values({
          organizationId: A.orgId, clientId: client.id, templateId: A.templateId, methodologyPromptId: A.promptId, createdByUserId: A.userId,
          status, finalizedAt: status === "finalized" ? new Date() : null,
        })
        .returning();
      return report.id;
    }
    const setStatus = (id: string, status: string, finalized = false) =>
      asOrg(A.orgId, (tx) => tx.execute(finalized ? sql`update reports set status = ${status}, finalized_at = now() where id = ${id}` : sql`update reports set status = ${status} where id = ${id}`));
    const row = async (id: string) => (await owner.select().from(schema.reports).where(eq(schema.reports.id, id)))[0];

    it("generated -> generating is allowed for the app role, and the report can then finish or fail", async () => {
      const id = await freshReport("generated");
      await setStatus(id, "generating");
      expect((await row(id)).status).toBe("generating");
      await setStatus(id, "generated"); // a failed regenerate goes back to generated: this step already exists
      expect((await row(id)).status).toBe("generated");
      await setStatus(id, "generating");
      await setStatus(id, "error");
      expect((await row(id)).status).toBe("error");
    });

    it("the rest of the table is as before: draft cannot jump to generated or finalized, generating -> generated and -> error still work", async () => {
      const id = await freshReport("draft");
      await expectPgError(setStatus(id, "generated"), RESTRICT_VIOLATION);
      await expectPgError(setStatus(id, "finalized", true), RESTRICT_VIOLATION);
      await setStatus(id, "generating");
      await setStatus(id, "generated");
      await setStatus(id, "generating");
      await setStatus(id, "error");
      await setStatus(id, "generating");
      await setStatus(id, "generated");
      await expectPgError(setStatus(id, "error"), RESTRICT_VIOLATION); // generated -> error was never allowed
      await expectPgError(setStatus(id, "draft"), RESTRICT_VIOLATION);
    });

    it("a finalized report never changes status again: not to generating, and not to anything else, from the app or the owner", async () => {
      const id = await freshReport("finalized");
      for (const to of ["draft", "generating", "generated", "error"]) {
        await expectPgError(setStatus(id, to), RESTRICT_VIOLATION);
        await expectPgError(owner.execute(sql`update reports set status = ${to}, finalized_at = null where id = ${id}`), RESTRICT_VIOLATION);
      }
      const after = await row(id);
      expect(after.status).toBe("finalized");
      expect(after.statusBeforeGeneration).toBeNull();
    });

    it("status_before_generation is set by the trigger when a report enters generating and cleared when it leaves, and the app cannot write it", async () => {
      for (const from of ["draft", "error", "generated"] as const) {
        const id = await freshReport(from);
        expect((await row(id)).statusBeforeGeneration).toBeNull();
        await setStatus(id, "generating");
        expect((await row(id)).statusBeforeGeneration).toBe(from);
        await setStatus(id, "generated");
        expect((await row(id)).statusBeforeGeneration).toBeNull();
      }
      const id = await freshReport("generated");
      await setStatus(id, "generating");
      await setStatus(id, "error");
      expect((await row(id)).statusBeforeGeneration).toBeNull();
      await setStatus(id, "generating");
      expect((await row(id)).statusBeforeGeneration).toBe("error");
      // Not writable by the app role, and not forgeable by anyone: the trigger overrides a supplied value.
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update reports set status_before_generation = 'draft' where id = ${id}`)), INSUFFICIENT_PRIVILEGE);
      const g = await freshReport("generated");
      await owner.execute(sql`update reports set status = 'generating', status_before_generation = 'draft' where id = ${g}`);
      expect((await row(g)).statusBeforeGeneration).toBe("generated");
    });

    it("the column holds only a starting status, and only while the report is generating (table check)", async () => {
      const g = await freshReport("generating");
      await expectPgError(owner.execute(sql`update reports set status_before_generation = 'finalized' where id = ${g}`), CHECK_VIOLATION);
      await expectPgError(owner.execute(sql`update reports set status_before_generation = 'generating' where id = ${g}`), CHECK_VIOLATION);
      const d = await freshReport("draft");
      await expectPgError(owner.execute(sql`update reports set status_before_generation = 'draft' where id = ${d}`), CHECK_VIOLATION);
    });

    it("another practice cannot move this practice's report, including generated -> generating (RLS)", async () => {
      const id = await freshReport("generated");
      await asOrg(B.orgId, (tx) => tx.execute(sql`update reports set status = 'generating' where id = ${id}`)); // matches no row under B's policy
      const after = await row(id);
      expect(after.status).toBe("generated");
      expect(after.statusBeforeGeneration).toBeNull();
    });

    it("a regenerate claim and a finalize at the same moment take turns: the one that commits second is refused", async () => {
      const id = await freshReport("generated");
      const c1 = await appPool.connect();
      const c2 = await appPool.connect();
      const bind = async (c: typeof c1) => {
        await c.query("begin");
        await c.query("select set_config('app.organization_id', $1, true)", [A.orgId]);
      };
      try {
        await bind(c1);
        await c1.query("update reports set status = 'finalized', finalized_at = now() where id = $1", [id]);
        await bind(c2);
        const second = c2.query("update reports set status = 'generating' where id = $1", [id]).then(
          () => "succeeded" as const,
          (e: unknown) => pgCode(e) ?? "failed",
        );
        await new Promise((r) => setTimeout(r, 1000));
        await c1.query("commit");
        expect(await second).toBe(RESTRICT_VIOLATION);
      } finally {
        await c1.query("rollback").catch(() => {});
        await c2.query("rollback").catch(() => {});
        c1.release();
        c2.release();
      }
      expect((await row(id)).status).toBe("finalized");
    });
  });

  describe("session notes kept per report (feat/report-notes; migration 0019)", () => {
    // Synthetic text only. A marker string so a leak into another table could be found.
    async function freshReport(status: "draft" | "generated" | "finalized" = "draft") {
      const [client] = await owner.insert(schema.clients).values({ organizationId: A.orgId, displayName: "Synthetic notes" }).returning();
      const [report] = await owner
        .insert(schema.reports)
        .values({
          organizationId: A.orgId, clientId: client.id, templateId: A.templateId, methodologyPromptId: A.promptId, createdByUserId: A.userId,
          status, finalizedAt: status === "finalized" ? new Date() : null,
        })
        .returning();
      return { reportId: report.id, clientId: client.id };
    }
    const KEY = "a".repeat(64);
    const OTHER_KEY = "b".repeat(64);
    const addNotes = async (reportId: string, content = "Synthetic session notes.", orgId = A.orgId, userId = A.userId) =>
      (await owner.insert(schema.reportNotes).values({ organizationId: orgId, reportId, content, createdByUserId: userId }).returning())[0];
    const notesRows = (reportId: string) => owner.select().from(schema.reportNotes).where(eq(schema.reportNotes.reportId, reportId));
    const asApp = (stmt: ReturnType<typeof sql>) => asOrg(A.orgId, (tx) => tx.execute(stmt));

    it("is a tenant table: RLS on, the app role may read, insert, delete and update only the text, extraction, key and updated_at, and nothing else", async () => {
      const r = await freshReport();
      const n = await addNotes(r.reportId);
      for (const stmt of [
        sql`update report_notes set report_id = ${(await freshReport()).reportId} where id = ${n.id}`,
        sql`update report_notes set created_by_user_id = ${A.userId} where id = ${n.id}`,
        sql`update report_notes set created_at = now() where id = ${n.id}`,
        sql`update report_notes set organization_id = ${B.orgId} where id = ${n.id}`,
        sql`truncate report_notes`,
      ]) await expectPgError(asApp(stmt), INSUFFICIENT_PRIVILEGE);
      await asApp(sql`update report_notes set content = 'Synthetic changed.' where id = ${n.id}`);
      await asApp(sql`delete from report_notes where id = ${n.id}`);
      expect(await notesRows(r.reportId)).toHaveLength(0);
      expect((await owner.execute(sql`select relrowsecurity from pg_class where relname = 'report_notes'`)).rows[0]).toEqual({ relrowsecurity: true });
    });

    it("practice B cannot read, change or delete practice A's notes, nor attach notes to A's report", async () => {
      const r = await freshReport();
      const n = await addNotes(r.reportId, "Synthetic A notes.");
      const seen = await asOrg(B.orgId, (tx) => tx.execute(sql`select id from report_notes`));
      expect(seen.rows.map((x) => (x as { id: string }).id)).not.toContain(n.id);
      await asOrg(B.orgId, (tx) => tx.execute(sql`update report_notes set content = 'Synthetic hijack.' where id = ${n.id}`));
      await asOrg(B.orgId, (tx) => tx.execute(sql`delete from report_notes where id = ${n.id}`));
      expect((await notesRows(r.reportId))[0].content).toBe("Synthetic A notes.");
      // B's own organization id with A's report id: the composite foreign key refuses it. A's id under B's session: RLS refuses it.
      await expectPgError(asOrg(B.orgId, (tx) => tx.execute(sql`insert into report_notes (organization_id, report_id, content, created_by_user_id) values (${B.orgId}, ${r.reportId}, 'x', ${B.userId})`)), FK_VIOLATION);
      await expectPgError(asOrg(B.orgId, (tx) => tx.execute(sql`insert into report_notes (organization_id, report_id, content, created_by_user_id) values (${A.orgId}, ${r.reportId}, 'x', ${A.userId})`)), INSUFFICIENT_PRIVILEGE);
      expect(await notesRows(r.reportId)).toHaveLength(1);
    });

    it("one row per report; the text is capped at 20000 characters; the extraction needs its key, a 64-hex key and a bounded JSON object", async () => {
      const r = await freshReport();
      await addNotes(r.reportId, "x".repeat(20000));
      await expectPgError(addNotes(r.reportId, "y"), UNIQUE_VIOLATION);
      const r2 = await freshReport();
      await expectPgError(addNotes(r2.reportId, "x".repeat(20001)), CHECK_VIOLATION);
      await expectPgError(asApp(sql`update report_notes set content = ${"x".repeat(20001)} where report_id = ${r.reportId}`), CHECK_VIOLATION);
      const n = await addNotes(r2.reportId, "Synthetic.");
      await expectPgError(owner.execute(sql`update report_notes set extracted = '{"a":1}'::jsonb where id = ${n.id}`), CHECK_VIOLATION); // no key
      await expectPgError(owner.execute(sql`update report_notes set extracted_key = ${KEY} where id = ${n.id}`), CHECK_VIOLATION); // no extraction
      await expectPgError(owner.execute(sql`update report_notes set extracted = '{"a":1}'::jsonb, extracted_key = 'ABC' where id = ${n.id}`), CHECK_VIOLATION);
      await expectPgError(owner.execute(sql`update report_notes set extracted = '[1]'::jsonb, extracted_key = ${KEY} where id = ${n.id}`), CHECK_VIOLATION);
      await expectPgError(owner.execute(sql`update report_notes set extracted = jsonb_build_object('a', repeat('x', 100001)), extracted_key = ${KEY} where id = ${n.id}`), CHECK_VIOLATION);
      await asApp(sql`update report_notes set extracted = '{"a":1}'::jsonb, extracted_key = ${KEY} where id = ${n.id}`);
    });

    it("changing the text clears the extraction and its key; the same text, or an extraction-only update, keeps them; one statement that changes both stores neither", async () => {
      const r = await freshReport();
      const n = await addNotes(r.reportId, "Synthetic first.");
      await asApp(sql`update report_notes set extracted = '{"a":1}'::jsonb, extracted_key = ${KEY} where id = ${n.id}`);
      await asApp(sql`update report_notes set content = 'Synthetic first.' where id = ${n.id}`); // same text
      let row = (await notesRows(r.reportId))[0];
      expect(row.extractedKey).toBe(KEY);
      await asApp(sql`update report_notes set extracted = '{"a":2}'::jsonb, extracted_key = ${OTHER_KEY} where id = ${n.id}`);
      row = (await notesRows(r.reportId))[0];
      expect(row.extractedKey).toBe(OTHER_KEY);
      await asApp(sql`update report_notes set content = 'Synthetic second.' where id = ${n.id}`);
      row = (await notesRows(r.reportId))[0];
      expect([row.extracted, row.extractedKey]).toEqual([null, null]);
      await asApp(sql`update report_notes set content = 'Synthetic third.', extracted = '{"a":3}'::jsonb, extracted_key = ${KEY} where id = ${n.id}`);
      row = (await notesRows(r.reportId))[0];
      expect([row.content, row.extracted, row.extractedKey]).toEqual(["Synthetic third.", null, null]);
      expect(row.updatedAt.getTime()).toBeGreaterThan(n.updatedAt.getTime());
    });

    it("finalizing a report deletes its notes in the same transaction, and a finalized report accepts none (app and owner)", async () => {
      const r = await freshReport("generated");
      await addNotes(r.reportId);
      const inside = await asOrg(A.orgId, async (tx) => {
        await tx.execute(sql`update reports set status = 'finalized', finalized_at = now() where id = ${r.reportId}`);
        return (await tx.execute(sql`select count(*)::int as n from report_notes where report_id = ${r.reportId}`)).rows[0] as { n: number };
      });
      expect(inside.n).toBe(0);
      expect(await notesRows(r.reportId)).toHaveLength(0);
      await expectPgError(addNotes(r.reportId), RESTRICT_VIOLATION);
      await expectPgError(asApp(sql`insert into report_notes (organization_id, report_id, content, created_by_user_id) values (${A.orgId}, ${r.reportId}, 'x', ${A.userId})`), RESTRICT_VIOLATION);
    });

    it("a note save and a finalize at the same moment take turns: the finalize waits for the save, then deletes what it wrote", async () => {
      const r = await freshReport("generated");
      const c1 = await appPool.connect();
      const c2 = await appPool.connect();
      const bind = async (c: typeof c1) => {
        await c.query("begin");
        await c.query("select set_config('app.organization_id', $1, true)", [A.orgId]);
      };
      try {
        await bind(c1);
        await c1.query("insert into report_notes (organization_id, report_id, content, created_by_user_id) values ($1,$2,'Synthetic racing.',$3)", [A.orgId, r.reportId, A.userId]);
        await bind(c2);
        await c2.query("set local lock_timeout = '700ms'");
        let outcome = "succeeded";
        try {
          await c2.query("update reports set status = 'finalized', finalized_at = now() where id = $1", [r.reportId]);
        } catch (e) {
          outcome = pgCode(e) ?? "failed";
        }
        expect(outcome).toBe("55P03"); // the finalize had to wait for the save
        await c2.query("rollback");
        await c1.query("commit");
        await bind(c2);
        await c2.query("update reports set status = 'finalized', finalized_at = now() where id = $1", [r.reportId]);
        await c2.query("commit");
      } finally {
        await c1.query("rollback").catch(() => {});
        await c2.query("rollback").catch(() => {});
        c1.release();
        c2.release();
      }
      expect(await notesRows(r.reportId)).toHaveLength(0);
    });

    it("soft-deleting a report deletes its notes and a deleted report accepts none; a soft-deleted client keeps its reports' notes until the purge", async () => {
      const r = await freshReport();
      await addNotes(r.reportId);
      await asApp(sql`update reports set deleted_at = now() where id = ${r.reportId}`);
      expect(await notesRows(r.reportId)).toHaveLength(0);
      await expectPgError(addNotes(r.reportId), RESTRICT_VIOLATION);

      const kept = await freshReport();
      await addNotes(kept.reportId);
      await asApp(sql`update clients set deleted_at = now() where id = ${kept.clientId}`);
      expect(await notesRows(kept.reportId)).toHaveLength(1);
    });

    it("purge_client() removes the notes (through the report's cascade) and leaves its return value as it was", async () => {
      const r = await freshReport();
      await addNotes(r.reportId, "Synthetic purge me.");
      const other = await freshReport();
      await addNotes(other.reportId, "Synthetic keep me.");
      const result = await tA.purgeClient(r.clientId);
      expect(result.reports).toBe(1);
      expect(Object.keys(result)).not.toContain("report_notes");
      expect(await notesRows(r.reportId)).toHaveLength(0);
      expect(await notesRows(other.reportId)).toHaveLength(1);
    });
  });

  describe("per-person read counter (feat/report-state-check; migration 0014)", () => {
    const LIMIT = 3;
    const inTx = <R>(orgId: string, fn: (t: Parameters<Parameters<ReturnType<typeof tenantDb>["transaction"]>[0]>[0]) => Promise<R>) =>
      tenantDb({ organizationId: orgId }, app).transaction(fn);
    const hit = (orgId: string, userId: string, limit = LIMIT) => inTx(orgId, (t) => t.countRead(userId, "report_state", limit));
    async function person(orgId: string, label: string): Promise<string> {
      const [u] = await owner.insert(schema.users).values({ organizationId: orgId, email: `counter-${label}-${crypto.randomUUID()}@example.test`, displayName: `Synthetic ${label}`, role: "associate" }).returning();
      return u.id;
    }

    /** Waits (by the database clock) until at least `seconds` remain in the current minute, so a count cannot straddle a boundary. */
    async function roomInMinute(seconds: number) {
      const left = async () => Number((await owner.execute(sql`select extract(epoch from (date_trunc('minute', now()) + interval '1 minute' - now()))::float8 as s`)).rows[0].s);
      const wait = await left();
      if (wait < seconds) await new Promise((r) => setTimeout(r, (wait + 0.5) * 1000));
    }

    it("counts up inside a minute, stops growing at limit + 1, and says how long is left", async () => {
      await roomInMinute(15);
      const u = await person(A.orgId, "ladder");
      const seen: number[] = [];
      let left = 0;
      for (let i = 0; i < 6; i++) {
        const r = await hit(A.orgId, u);
        seen.push(r.count);
        left = r.secondsLeft;
      }
      expect(seen).toEqual([1, 2, 3, 4, 4, 4]);
      expect(left).toBeGreaterThanOrEqual(1);
      expect(left).toBeLessThanOrEqual(60);
      const rows = await owner.select().from(schema.readLimitCounters).where(eq(schema.readLimitCounters.userId, u));
      expect(rows).toHaveLength(1); // one row per person and key, however many calls
    });

    it("a new minute starts again at one", async () => {
      const u = await person(A.orgId, "rollover");
      await hit(A.orgId, u);
      await hit(A.orgId, u);
      await owner.execute(sql`update read_limit_counters set window_start = window_start - interval '2 minutes' where user_id = ${u}`);
      expect((await hit(A.orgId, u)).count).toBe(1);
    });

    it("another person's count, and the same count in another practice, are separate", async () => {
      await roomInMinute(15);
      const a1 = await person(A.orgId, "sep-1");
      const a2 = await person(A.orgId, "sep-2");
      await hit(A.orgId, a1);
      await hit(A.orgId, a1);
      expect((await hit(A.orgId, a1)).count).toBe(3);
      expect((await hit(A.orgId, a2)).count).toBe(1);
      // B's fixture user already has a row (count 1 at seed); A's person has none in B, and B cannot count A's person at all.
      await expectPgError(hit(B.orgId, a1), FK_VIOLATION);
    });

    it("parallel calls by one person are counted exactly (each sees a different number)", async () => {
      await roomInMinute(15);
      const u = await person(A.orgId, "parallel");
      const results = await Promise.all(Array.from({ length: 12 }, () => hit(A.orgId, u, 1000)));
      expect(results.map((r) => r.count).sort((x, y) => x - y)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    });

    it("refuses a standalone call, a bad user id, a key off the list and a silly limit", async () => {
      const u = await person(A.orgId, "refusals");
      await expect(tenantDb({ organizationId: A.orgId }, app).countRead(u, "report_state", LIMIT)).rejects.toThrow(/needs a transaction/);
      await expect(inTx(A.orgId, (t) => t.countRead("nope", "report_state", LIMIT))).rejects.toThrow(/UUID/);
      await expect(inTx(A.orgId, (t) => t.countRead(u, "other" as never, LIMIT))).rejects.toThrow(/unknown read limit key/);
      for (const bad of [0, -1, 1.5, 1_000_000]) await expect(inTx(A.orgId, (t) => t.countRead(u, "report_state", bad))).rejects.toThrow(/limit must be/);
    });

    it("the app role cannot delete rows, re-point them, or invent a key; the table refuses a bad key and a negative count", async () => {
      const u = await person(A.orgId, "privileges");
      await hit(A.orgId, u);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`delete from read_limit_counters where user_id = ${u}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update read_limit_counters set user_id = ${A.userId} where user_id = ${u}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update read_limit_counters set key = 'report_state' where user_id = ${u}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(owner.execute(sql`update read_limit_counters set count = -1 where user_id = ${u}`), CHECK_VIOLATION);
      await expectPgError(owner.execute(sql`insert into read_limit_counters (organization_id, user_id, key, window_start) values (${A.orgId}, ${u}, 'something_else', now())`), CHECK_VIOLATION);
    });

    it("accepts the key notes_save (migration 0020) and still refuses a key off the list, counting each key on its own", async () => {
      await roomInMinute(15);
      const u = await person(A.orgId, "notes-save");
      // Through the app path, with the app role's grants and row security.
      expect((await inTx(A.orgId, (t) => t.countRead(u, "notes_save", 90))).count).toBe(1);
      expect((await inTx(A.orgId, (t) => t.countRead(u, "notes_save", 90))).count).toBe(2);
      // The same person's report_state count is separate (one row per person and key).
      expect((await hit(A.orgId, u)).count).toBe(1);
      const rows = await owner.select().from(schema.readLimitCounters).where(eq(schema.readLimitCounters.userId, u));
      expect(rows.map((r) => r.key).sort()).toEqual(["notes_save", "report_state"]);
      // The database itself (owner credential, no application code in the way): the new key is accepted, a near miss is not.
      const v = await person(A.orgId, "notes-save-raw");
      await owner.execute(sql`insert into read_limit_counters (organization_id, user_id, key, window_start) values (${A.orgId}, ${v}, 'notes_save', now())`);
      await expectPgError(owner.execute(sql`insert into read_limit_counters (organization_id, user_id, key, window_start) values (${A.orgId}, ${v}, 'notes_save ', now())`), CHECK_VIOLATION);
      await expectPgError(owner.execute(sql`insert into read_limit_counters (organization_id, user_id, key, window_start) values (${A.orgId}, ${v}, 'NOTES_SAVE', now())`), CHECK_VIOLATION);
      await expectPgError(owner.execute(sql`insert into read_limit_counters (organization_id, user_id, key, window_start) values (${A.orgId}, ${v}, 'something_else', now())`), CHECK_VIOLATION);
    });
  });

  describe("invitations (migration 0015)", () => {
    const hash = () => (crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "").slice(0, 64);
    const fresh = async (orgId: string, userId: string, email: string) => {
      const [row] = await tenantDb({ organizationId: orgId }, owner).insert(schema.invitations, { email, tokenHash: hash(), invitedBy: userId, expiresAt: new Date(Date.now() + 86_400_000) });
      return row;
    };
    const mail = (label: string) => `${label}-${crypto.randomUUID()}@example.test`;

    it("the database accepts the associate role only, a lowercase address and a 64-character hex hash", async () => {
      const base = { organizationId: A.orgId, invitedBy: A.userId, expiresAt: new Date(Date.now() + 86_400_000) };
      for (const role of ["admin", "owner", "nobody"]) {
        await expectPgError(owner.execute(sql`insert into invitations (organization_id, email, role, token_hash, invited_by, expires_at) values (${base.organizationId}, ${mail("role")}, ${role}, ${hash()}, ${base.invitedBy}, now() + interval '1 day')`), CHECK_VIOLATION);
      }
      await expectPgError(owner.execute(sql`insert into invitations (organization_id, email, token_hash, invited_by, expires_at) values (${A.orgId}, 'Upper@Example.test', ${hash()}, ${A.userId}, now() + interval '1 day')`), CHECK_VIOLATION);
      await expectPgError(owner.execute(sql`insert into invitations (organization_id, email, token_hash, invited_by, expires_at) values (${A.orgId}, ${mail("hash")}, 'not-a-hash', ${A.userId}, now() + interval '1 day')`), CHECK_VIOLATION);
    });

    it("the inviter must belong to the same practice (composite foreign key)", async () => {
      await expectPgError(
        asOrg(A.orgId, (tx) => tx.execute(sql`insert into invitations (organization_id, email, token_hash, invited_by, expires_at) values (${A.orgId}, ${mail("fk")}, ${hash()}, ${B.userId}, now() + interval '1 day')`)),
        FK_VIOLATION,
      );
    });

    it("one pending invitation per address per practice; another practice may invite the same address; a closed one frees it", async () => {
      const email = mail("pending");
      const first = await fresh(A.orgId, A.userId, email);
      await expectPgError(fresh(A.orgId, A.userId, email), UNIQUE_VIOLATION);
      await fresh(B.orgId, B.userId, email);
      await tenantDb({ organizationId: A.orgId }, app).update(schema.invitations, first.id, { revokedAt: new Date() });
      await fresh(A.orgId, A.userId, email);
    });

    it("the app role cannot delete, cannot mark one accepted, and cannot re-point or re-open one", async () => {
      const row = await fresh(A.orgId, A.userId, mail("privileges"));
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`delete from invitations where id = ${row.id}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update invitations set accepted_at = now() where id = ${row.id}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update invitations set email = ${mail("moved")} where id = ${row.id}`)), INSUFFICIENT_PRIVILEGE);
      await expectPgError(asOrg(A.orgId, (tx) => tx.execute(sql`update invitations set role = 'associate' where id = ${row.id}`)), INSUFFICIENT_PRIVILEGE);
      // What it may do: send a new link and revoke.
      const rotated = await tenantDb({ organizationId: A.orgId }, app).update(schema.invitations, row.id, { tokenHash: hash(), expiresAt: new Date(Date.now() + 2 * 86_400_000) });
      expect(rotated).toHaveLength(1);
    });

    it("an accepted or revoked invitation is final for every role, the owner credential included", async () => {
      const revoked = await fresh(A.orgId, A.userId, mail("revoked"));
      await tenantDb({ organizationId: A.orgId }, app).update(schema.invitations, revoked.id, { revokedAt: new Date() });
      await expectPgError(tenantDb({ organizationId: A.orgId }, app).update(schema.invitations, revoked.id, { tokenHash: hash() }), "55000");
      await expectPgError(owner.execute(sql`update invitations set revoked_at = null where id = ${revoked.id}`), "55000");
      const accepted = await fresh(A.orgId, A.userId, mail("accepted"));
      await owner.execute(sql`update invitations set accepted_at = now() where id = ${accepted.id}`);
      await expectPgError(owner.execute(sql`update invitations set accepted_at = null, expires_at = now() + interval '9 days' where id = ${accepted.id}`), "55000");
    });
  });

  describe("async generation jobs (migration 0021; docs/ASYNC-GENERATION.md, slice 2)", () => {
    // Nothing in the app writes these rows yet (slice 3 does); these tests prove the database enforces the
    // rules before any code depends on them. Rows are inserted as app_runtime (what production uses) unless a
    // test needs the table owner to prove a trigger fires for every role.
    const CONFIG_KEY = "a".repeat(64);
    type JobInsert = Omit<typeof schema.jobs.$inferInsert, "organizationId">;

    async function target(fx: Fx) {
      return tenantDb({ organizationId: fx.orgId }, owner).transaction(async (t) => {
        const [report] = await t.insert(schema.reports, { clientId: fx.clientId, templateId: fx.templateId, methodologyPromptId: fx.promptId, createdByUserId: fx.userId });
        const [section] = await t.insert(schema.reportSections, { reportId: report.id, sectionKey: "summary", sectionType: "prose", position: 1 });
        return { reportId: report.id, sectionId: section.id };
      });
    }
    const genJob = (fx: Fx, tg: { reportId: string; sectionId: string }, over: Partial<JobInsert> = {}): JobInsert => ({
      type: "generate_section", resourceType: "report", resourceId: tg.reportId, sectionId: tg.sectionId,
      baseVersion: 0, replaceEdited: false, confirm: false, requestedByUserId: fx.userId, mode: "stub", configKey: CONFIG_KEY, ...over,
    });
    const insertAsApp = async (fx: Fx, row: JobInsert) => (await tenantDb({ organizationId: fx.orgId }, app).insert(schema.jobs, row))[0];
    const asApp = (fx: Fx, stmt: ReturnType<typeof sql>) => asOrg(fx.orgId, (tx) => tx.execute(stmt));
    const start = (fx: Fx, id: string) => asApp(fx, sql`update jobs set status = 'running', locked_at = now(), heartbeat_at = now() where id = ${id}`);
    const finish = (fx: Fx, id: string, versionId = crypto.randomUUID()) =>
      asApp(fx, sql`update jobs set status = 'succeeded', result_code = 'generated', result_version_id = ${versionId} where id = ${id}`);
    const stateOf = async (id: string) => (await owner.execute(sql`select status, result_code, attempts, section_id from jobs where id = ${id}`)).rows[0] as { status: string; result_code: string | null; attempts: number; section_id: string };

    it("the new columns are on the database the suite runs against, and the jobs table keeps row-level security", async () => {
      const cols = await owner.execute(sql`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'jobs'`);
      const names = (cols.rows as { column_name: string }[]).map((r) => r.column_name);
      for (const c of ["section_id", "base_version", "replace_edited", "confirm", "requested_by_user_id", "mode", "config_key", "heartbeat_at", "result_code", "failure_code", "result_version_id", "missing", "sensitive", "flags"]) {
        expect(names, c).toContain(c);
      }
      const rls = await owner.execute(sql`select relrowsecurity from pg_class where relname = 'jobs' and relnamespace = 'public'::regnamespace`);
      expect(rls.rows[0].relrowsecurity).toBe(true);
    });

    describe("cross-tenant isolation", () => {
      it("org B cannot read, update or delete org A's job, and cannot enqueue against org A's report", async () => {
        const tg = await target(A);
        const job = await insertAsApp(A, genJob(A, tg));
        expect(await tB.get(schema.jobs, job.id)).toBeUndefined();
        expect(await tB.find(schema.jobs, { where: eq(schema.jobs.resourceId, tg.reportId), limit: 10 })).toHaveLength(0);
        expect(await tA.get(schema.jobs, job.id)).toBeDefined();

        // A raw, unfiltered update or delete as B finds no row (and delete has no privilege at all).
        const upd = await asApp(B, sql`update jobs set status = 'running', heartbeat_at = now() where id = ${job.id}`);
        expect(upd.rowCount).toBe(0);
        expect((await stateOf(job.id)).status).toBe("queued");
        await expectPgError(asApp(B, sql`delete from jobs where id = ${job.id}`), INSUFFICIENT_PRIVILEGE);

        // Enqueue as B with A's ids: B's own tenant cannot see A's report or section.
        await expectPgError(tB.insert(schema.jobs, genJob(B, tg)), FK_VIOLATION);
        // The same insert naming A's organization from B's session: the insert trigger refuses it first (B cannot
        // see A's section); a row with no such trigger (a generic job) shows row-level security refusing it.
        await expectPgError(
          asApp(B, sql`insert into jobs (organization_id, type, resource_type, resource_id, section_id, base_version, replace_edited, confirm, requested_by_user_id, mode, config_key)
                       values (${A.orgId}, 'generate_section', 'report', ${tg.reportId}, ${tg.sectionId}, 0, false, false, ${A.userId}, 'stub', ${CONFIG_KEY})`),
          FK_VIOLATION,
        );
        await expectPgError(asApp(B, sql`insert into jobs (organization_id, type) values (${A.orgId}, 'synthetic')`), INSUFFICIENT_PRIVILEGE);
        // B's own report with A's person as the requester: the composite FK keeps people inside the practice.
        const own = await target(B);
        await expectPgError(tB.insert(schema.jobs, genJob(B, own, { requestedByUserId: A.userId })), FK_VIOLATION);
        expect((await stateOf(job.id)).status).toBe("queued");
      });

      it("a job cannot name a section that belongs to another report of the same practice", async () => {
        const one = await target(A);
        const two = await target(A);
        await expectPgError(tA.insert(schema.jobs, genJob(A, { reportId: one.reportId, sectionId: two.sectionId })), FK_VIOLATION);
      });
    });

    describe("one active job per report (partial unique index)", () => {
      it("refuses a second queued or running job for the same report, and allows a new one once the first is finished", async () => {
        const tg = await target(A);
        const first = await insertAsApp(A, genJob(A, tg));
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg)), UNIQUE_VIOLATION);
        await start(A, first.id);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { confirm: true })), UNIQUE_VIOLATION);
        await finish(A, first.id);
        const second = await insertAsApp(A, genJob(A, tg, { confirm: true }));
        expect(second.status).toBe("queued");
        // A failed job frees the report as well (a queued job whose runner never started can be closed directly).
        await asApp(A, sql`update jobs set status = 'failed', result_code = 'failed', failure_code = 'interrupted' where id = ${second.id}`);
        const third = await insertAsApp(A, genJob(A, tg));
        expect(third.id).not.toBe(second.id);
      });

      it("does not couple different reports, or other job types", async () => {
        const one = await target(A);
        const two = await target(A);
        await insertAsApp(A, genJob(A, one));
        await insertAsApp(A, genJob(A, two));
        // Generic jobs are outside the index: two on the same resource are fine.
        await tA.insert(schema.jobs, { type: "synthetic", resourceType: "report", resourceId: one.reportId });
        await tA.insert(schema.jobs, { type: "synthetic", resourceType: "report", resourceId: one.reportId });
      });
    });

    describe("status transitions (trigger, for every role)", () => {
      it("allows queued -> running -> succeeded and queued -> failed, and refuses every other move", async () => {
        const tg = await target(A);
        const job = await insertAsApp(A, genJob(A, tg));
        // queued -> succeeded skips running; queued -> queued with a result is also not a move.
        await expectPgError(asApp(A, sql`update jobs set status = 'succeeded', result_code = 'needs_confirmation_thin' where id = ${job.id}`), RESTRICT_VIOLATION);
        await start(A, job.id);
        await expectPgError(asApp(A, sql`update jobs set status = 'queued', heartbeat_at = null where id = ${job.id}`), RESTRICT_VIOLATION);
        // running -> running (a heartbeat) is fine.
        await asApp(A, sql`update jobs set heartbeat_at = now() where id = ${job.id}`);
        await finish(A, job.id);
        expect((await stateOf(job.id)).status).toBe("succeeded");

        const other = await target(A);
        const j2 = await insertAsApp(A, genJob(A, other));
        await asApp(A, sql`update jobs set status = 'failed', result_code = 'failed', failure_code = 'access_ended' where id = ${j2.id}`);
        expect((await stateOf(j2.id)).status).toBe("failed");
      });

      it("a finished job never changes, for the app and for the table owner", async () => {
        for (const final of ["succeeded", "failed"] as const) {
          const tg = await target(A);
          const job = await insertAsApp(A, genJob(A, tg));
          await start(A, job.id);
          if (final === "succeeded") await finish(A, job.id);
          else await asApp(A, sql`update jobs set status = 'failed', result_code = 'failed', failure_code = 'timeout' where id = ${job.id}`);
          const before = await stateOf(job.id);
          const attempts = [
            sql`update jobs set status = 'running', heartbeat_at = now() where id = ${job.id}`,
            sql`update jobs set status = 'queued' where id = ${job.id}`,
            sql`update jobs set attempts = attempts + 1 where id = ${job.id}`,
            sql`update jobs set result_code = 'failed' where id = ${job.id}`,
            sql`update jobs set sensitive = true where id = ${job.id}`,
          ];
          for (const stmt of attempts) {
            await expectPgError(asApp(A, stmt), RESTRICT_VIOLATION);
            await expectPgError(owner.execute(stmt), RESTRICT_VIOLATION);
          }
          expect(await stateOf(job.id)).toEqual(before);
        }
      });

      it("the request columns and the organization never change once the row exists (table owner included)", async () => {
        const tg = await target(A);
        const job = await insertAsApp(A, genJob(A, tg));
        const tg2 = await target(A);
        const [colleague] = await owner.insert(schema.users).values({ organizationId: A.orgId, email: `jobs-${crypto.randomUUID()}@example.test`, displayName: "Synthetic Colleague", role: "associate" }).returning();
        const moves = [
          sql`update jobs set section_id = ${tg2.sectionId} where id = ${job.id}`,
          sql`update jobs set resource_id = ${tg2.reportId} where id = ${job.id}`,
          sql`update jobs set resource_type = 'client' where id = ${job.id}`,
          sql`update jobs set type = 'synthetic' where id = ${job.id}`,
          sql`update jobs set base_version = 5 where id = ${job.id}`,
          sql`update jobs set replace_edited = true where id = ${job.id}`,
          sql`update jobs set confirm = true where id = ${job.id}`,
          sql`update jobs set requested_by_user_id = ${colleague.id} where id = ${job.id}`,
          sql`update jobs set mode = 'real' where id = ${job.id}`,
          sql`update jobs set config_key = ${"b".repeat(64)} where id = ${job.id}`,
        ];
        for (const stmt of moves) await expectPgError(owner.execute(stmt), RESTRICT_VIOLATION);
        await expectPgError(owner.execute(sql`update jobs set organization_id = ${B.orgId} where id = ${job.id}`), RESTRICT_VIOLATION);
        expect((await stateOf(job.id)).section_id).toBe(tg.sectionId);
      });

      it("a generation job is born queued, never finished", async () => {
        const tg = await target(A);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { status: "succeeded", resultCode: "needs_confirmation_thin" })), RESTRICT_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { status: "running", heartbeatAt: new Date() })), RESTRICT_VIOLATION);
      });
    });

    describe("column grants for app_runtime", () => {
      it("has no DELETE and no table-wide UPDATE on jobs, and no rights over the identity, request, payload or last_error columns", async () => {
        const priv = await owner.execute(sql`select has_table_privilege(${APP_ROLE}, 'jobs', 'DELETE') as d, has_table_privilege(${APP_ROLE}, 'jobs', 'UPDATE') as u,
                                                    has_table_privilege(${APP_ROLE}, 'jobs', 'SELECT') as s, has_table_privilege(${APP_ROLE}, 'jobs', 'INSERT') as i`);
        expect(priv.rows[0]).toEqual({ d: false, u: false, s: true, i: true });
        const column = async (c: string) => (await owner.execute(sql`select has_column_privilege(${APP_ROLE}, 'jobs', ${c}, 'UPDATE') as ok`)).rows[0].ok as boolean;
        for (const c of ["organization_id", "id", "type", "resource_type", "resource_id", "requested_by_user_id", "section_id", "base_version", "replace_edited", "confirm", "mode", "config_key", "payload", "last_error", "run_at", "created_at"]) {
          expect(await column(c), c).toBe(false);
        }
        for (const c of ["status", "attempts", "locked_at", "heartbeat_at", "result_code", "failure_code", "result_version_id", "missing", "sensitive", "flags", "updated_at"]) {
          expect(await column(c), c).toBe(true);
        }
      });

      it("refuses an actual update of those columns and an actual delete, even on the app's own row", async () => {
        const tg = await target(A);
        const job = await insertAsApp(A, genJob(A, tg));
        const tg2 = await target(A);
        for (const stmt of [
          sql`update jobs set organization_id = ${B.orgId} where id = ${job.id}`,
          sql`update jobs set resource_id = ${tg2.reportId} where id = ${job.id}`,
          sql`update jobs set requested_by_user_id = ${A.userId} where id = ${job.id}`,
          sql`update jobs set payload = '{"x":1}'::jsonb where id = ${job.id}`,
          sql`update jobs set last_error = 'free text' where id = ${job.id}`,
          sql`update jobs set config_key = ${"c".repeat(64)} where id = ${job.id}`,
        ]) {
          await expectPgError(asApp(A, stmt), INSUFFICIENT_PRIVILEGE);
        }
        await expectPgError(asApp(A, sql`delete from jobs where id = ${job.id}`), INSUFFICIENT_PRIVILEGE);
        await expectPgError(asApp(A, sql`truncate jobs`), INSUFFICIENT_PRIVILEGE);
        expect((await stateOf(job.id)).status).toBe("queued");
      });
    });

    describe("CHECK constraints", () => {
      it("no free text in a generation job: a payload other than {} or any last_error is refused", async () => {
        const tg = await target(A);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { payload: { note: "free text" } })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { lastError: "boom" })), CHECK_VIOLATION);
        // The table owner is bound by the CHECKs too (a script cannot slip text in either).
        await expectPgError(
          owner.execute(sql`insert into jobs (organization_id, type, resource_type, resource_id, section_id, base_version, replace_edited, confirm, requested_by_user_id, mode, config_key, last_error)
                            values (${A.orgId}, 'generate_section', 'report', ${tg.reportId}, ${tg.sectionId}, 0, false, false, ${A.userId}, 'stub', ${CONFIG_KEY}, 'boom')`),
          CHECK_VIOLATION,
        );
        expect(await tA.find(schema.jobs, { where: eq(schema.jobs.resourceId, tg.reportId), limit: 5 })).toHaveLength(0);
      });

      it("the request must be complete and well-formed", async () => {
        const tg = await target(A);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { requestedByUserId: null })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { configKey: null })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { mode: null })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { baseVersion: null })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { confirm: null })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { resourceType: "client" })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { baseVersion: -1 })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { configKey: "abc" })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { configKey: "A".repeat(64) })), CHECK_VIOLATION); // upper case is not a SHA-256 hex digest
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { mode: "cloud" as "real" })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { sectionId: null })), FK_VIOLATION); // the insert trigger needs a real section first
      });

      it("a result must match the status, and every code and list comes from its closed list", async () => {
        const tg = await target(A);
        // A queued job carries no result.
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { resultCode: "generated" })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { failureCode: "timeout" })), CHECK_VIOLATION);
        await expectPgError(tA.insert(schema.jobs, genJob(A, tg, { flags: ["insufficient_input"] })), CHECK_VIOLATION);

        const job = await insertAsApp(A, genJob(A, tg));
        // running needs its lease clock
        await expectPgError(asApp(A, sql`update jobs set status = 'running' where id = ${job.id}`), CHECK_VIOLATION);
        await start(A, job.id);
        const bad = [
          sql`update jobs set status = 'succeeded', result_code = 'generated' where id = ${job.id}`, // generated needs a version
          sql`update jobs set status = 'succeeded', result_code = 'needs_confirmation_thin', result_version_id = ${crypto.randomUUID()} where id = ${job.id}`, // only generated has one
          sql`update jobs set status = 'succeeded', result_code = 'failed' where id = ${job.id}`,
          sql`update jobs set status = 'succeeded', result_code = 'maybe' where id = ${job.id}`,
          sql`update jobs set status = 'succeeded', result_code = 'needs_confirmation_thin', failure_code = 'timeout' where id = ${job.id}`,
          sql`update jobs set status = 'succeeded', result_code = 'needs_confirmation_thin', missing = array['observations', 'diagnosis'] where id = ${job.id}`,
          sql`update jobs set status = 'succeeded', result_code = 'needs_confirmation_thin', missing = array['observations', null] where id = ${job.id}`,
          sql`update jobs set status = 'succeeded', result_code = 'needs_confirmation_thin', flags = array['made_up_flag'] where id = ${job.id}`,
          sql`update jobs set status = 'failed', result_code = 'failed' where id = ${job.id}`, // failed needs a code
          sql`update jobs set status = 'failed', result_code = 'failed', failure_code = 'because I said so' where id = ${job.id}`,
          sql`update jobs set status = 'failed', result_code = 'generated', failure_code = 'timeout' where id = ${job.id}`,
        ];
        for (const stmt of bad) await expectPgError(asApp(A, stmt), CHECK_VIOLATION);
        expect((await stateOf(job.id)).status).toBe("running");

        // The good shapes: thin notes end succeeded with a closed missing list, sensitive and flags.
        await asApp(A, sql`update jobs set status = 'succeeded', result_code = 'needs_confirmation_thin', missing = array['observations', 'quotes'], sensitive = true, flags = array['insufficient_input'] where id = ${job.id}`);
        const [row] = await owner.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
        expect(row).toMatchObject({ status: "succeeded", resultCode: "needs_confirmation_thin", missing: ["observations", "quotes"], sensitive: true, flags: ["insufficient_input"], lastError: null, payload: {} });
      });

      it("every closed failure code is accepted, including the three only a job can have", async () => {
        for (const code of schema.JOB_FAILURE_CODES) {
          const tg = await target(A);
          const job = await insertAsApp(A, genJob(A, tg));
          await asApp(A, sql`update jobs set status = 'failed', result_code = 'failed', failure_code = ${code} where id = ${job.id}`);
          expect((await stateOf(job.id)).status).toBe("failed");
        }
      });
    });

    describe("generic jobs and the previous deploy", () => {
      it("a bare generic job row (what code from before this migration inserts) still works and stays unconstrained", async () => {
        const r = await asApp(A, sql`insert into jobs (organization_id, type) values (${A.orgId}, 'synthetic') returning id, status, section_id, requested_by_user_id, config_key, payload`);
        expect(r.rows[0]).toMatchObject({ status: "queued", section_id: null, requested_by_user_id: null, config_key: null, payload: {} });
        const id = r.rows[0].id as string;
        // A generic job may carry a payload and a last_error (the CHECKs are for generate_section only), and moves along the same status path.
        await owner.execute(sql`update jobs set payload = '{"ids":[1]}'::jsonb, last_error = 'code only' where id = ${id}`);
        await asApp(A, sql`update jobs set status = 'running', locked_at = now() where id = ${id}`);
        await asApp(A, sql`update jobs set status = 'succeeded' where id = ${id}`);
        expect((await stateOf(id)).status).toBe("succeeded");
      });

      it("the read_limit_counters key list accepts generation_poll and still refuses an unknown key", async () => {
        const hit = await tenantDb({ organizationId: A.orgId }, app).transaction((t) => t.countRead(A.userId, "generation_poll", 5));
        expect(hit.count).toBe(1);
        await expectPgError(
          owner.execute(sql`insert into read_limit_counters (organization_id, user_id, key, window_start, count) values (${A.orgId}, ${A.userId}, 'bogus_key', now(), 1)`),
          CHECK_VIOLATION,
        );
      });
    });

    describe("hard deletion", () => {
      it("purge_client() still deletes every job of a purged client's reports, finished or not, while the app role cannot", async () => {
        const victim = await seedClientSubtree(A.orgId, A.userId, A.templateId, A.promptId, "purge-jobs");
        const tg = { reportId: victim.reportId, sectionId: victim.sectionId };
        const done = await insertAsApp(A, genJob(A, tg));
        await start(A, done.id);
        await finish(A, done.id);
        const live = await insertAsApp(A, genJob(A, tg, { confirm: true }));
        const count = async () => Number((await owner.execute(sql`select count(*)::int as n from jobs where resource_id = ${victim.reportId}`)).rows[0].n);
        expect(await count()).toBe(3); // the fixture's generic job, the finished one and the queued one

        await expectPgError(asApp(A, sql`delete from jobs where resource_id = ${victim.reportId}`), INSUFFICIENT_PRIVILEGE);
        const result = await tA.purgeClient(victim.clientId);
        expect(result.jobs).toBe(3);
        expect(await count()).toBe(0);
        expect(Number((await owner.execute(sql`select count(*)::int as n from jobs where id = ${live.id}`)).rows[0].n)).toBe(0);
        // Another practice's jobs are untouched.
        expect(Number((await owner.execute(sql`select count(*)::int as n from jobs where organization_id = ${B.orgId}`)).rows[0].n)).toBeGreaterThan(0);
      });
    });
  });

  describe("methodology prompt loader (audit 14 item 4)", () => {
    // The loader reads through tenantDb on the app_runtime login, as production does. Contents here
    // are synthetic stand-ins; the practice owner's methodology text is in no fixture.
    const okContent = { role: "SYNTHETIC ROLE TEXT", constraints: "SYNTHETIC CONSTRAINTS TEXT" };

    async function seedTemplate(t: ReturnType<typeof tenantDb>, userId: string, slug: string, content: Record<string, unknown> | null) {
      const [tpl] = await t.insert(schema.reportTemplates, { slug, name: `Synthetic ${slug}`, structure: { sections: [] } });
      if (content === null) return { templateId: tpl.id, promptId: null };
      const [prompt] = await t.insert(schema.methodologyPrompts, { templateId: tpl.id, versionNumber: 1, content, notes: `synthetic ${slug}`, createdByUserId: userId });
      await t.update(schema.reportTemplates, tpl.id, { activeMethodologyPromptId: prompt.id });
      return { templateId: tpl.id, promptId: prompt.id };
    }

    const refused = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: "PipelineError", code: "methodology_unavailable" });

    it("loads the active prompt version for the template, and follows the pointer when a new version is activated", async () => {
      const ok = await seedTemplate(tA, A.userId, "loader-ok", okContent);
      const first = await loadActivePrompt({ organizationId: A.orgId }, ok.templateId, app);
      expect(first).toEqual({ promptId: ok.promptId, versionNumber: 1, methodology: okContent });

      const [v2] = await tA.insert(schema.methodologyPrompts, { templateId: ok.templateId, versionNumber: 2, content: { role: "SYNTHETIC ROLE TEXT V2" }, notes: "synthetic v2", createdByUserId: A.userId });
      await tA.update(schema.reportTemplates, ok.templateId, { activeMethodologyPromptId: v2.id });
      const second = await loadActivePrompt({ organizationId: A.orgId }, ok.templateId, app);
      expect(second.promptId).toBe(v2.id);
      expect(second.versionNumber).toBe(2);
    });

    it("refuses a placeholder prompt, a template with no active prompt, and content that does not parse", async () => {
      const placeholder = await seedTemplate(tA, A.userId, "loader-placeholder", { placeholder: true });
      const none = await seedTemplate(tA, A.userId, "loader-none", null);
      const odd = await seedTemplate(tA, A.userId, "loader-odd", { note: "not a methodology section" });
      for (const { templateId } of [placeholder, none, odd]) await refused(loadActivePrompt({ organizationId: A.orgId }, templateId, app));
    });

    it("refuses an unknown or malformed template id", async () => {
      await refused(loadActivePrompt({ organizationId: A.orgId }, "99999999-9999-4999-8999-999999999999", app));
      await refused(loadActivePrompt({ organizationId: A.orgId }, "not-a-uuid", app));
    });

    it("loadPromptById reads the pinned version even when it is no longer the active one", async () => {
      const t = await seedTemplate(tA, A.userId, "loader-pinned", okContent);
      const [v2] = await tA.insert(schema.methodologyPrompts, { templateId: t.templateId, versionNumber: 2, content: { role: "SYNTHETIC ROLE TEXT V2" }, notes: "synthetic v2", createdByUserId: A.userId });
      await tA.update(schema.reportTemplates, t.templateId, { activeMethodologyPromptId: v2.id });

      const pinned = await loadPromptById({ organizationId: A.orgId }, t.templateId, t.promptId!, app);
      expect(pinned).toEqual({ promptId: t.promptId, versionNumber: 1, methodology: okContent });
      expect((await loadActivePrompt({ organizationId: A.orgId }, t.templateId, app)).promptId).toBe(v2.id);
    });

    it("loadPromptById loads categories that live in the database with the methodology", async () => {
      const t = await seedTemplate(tA, A.userId, "loader-categories", { ...okContent, sensitive_categories: ["SYNTHETIC CATEGORY ONE", "SYNTHETIC CATEGORY TWO"] });
      const loaded = await loadPromptById({ organizationId: A.orgId }, t.templateId, t.promptId!, app);
      expect(loaded.methodology.sensitive_categories).toEqual(["SYNTHETIC CATEGORY ONE", "SYNTHETIC CATEGORY TWO"]);
    });

    it("loadPromptById refuses a prompt that belongs to another template, even in the same practice", async () => {
      const one = await seedTemplate(tA, A.userId, "loader-one", okContent);
      const two = await seedTemplate(tA, A.userId, "loader-two", okContent);
      await refused(loadPromptById({ organizationId: A.orgId }, one.templateId, two.promptId!, app));
      await refused(loadPromptById({ organizationId: A.orgId }, two.templateId, one.promptId!, app));
    });

    it("loadPromptById refuses another practice's prompt or template, the same as a missing one", async () => {
      const a = await seedTemplate(tA, A.userId, "loader-pin-a", okContent);
      const b = await seedTemplate(tB, B.userId, "loader-pin-b", okContent);
      await refused(loadPromptById({ organizationId: A.orgId }, a.templateId, b.promptId!, app)); // B's prompt id, A's template
      await refused(loadPromptById({ organizationId: A.orgId }, b.templateId, b.promptId!, app)); // B's template and prompt, A's session
      await refused(loadPromptById({ organizationId: B.orgId }, b.templateId, a.promptId!, app)); // and the other way round
      expect((await loadPromptById({ organizationId: B.orgId }, b.templateId, b.promptId!, app)).promptId).toBe(b.promptId);
    });

    it("loadPromptById refuses an unknown id, a placeholder, unparseable content and a deleted template", async () => {
      await refused(loadPromptById({ organizationId: A.orgId }, A.templateId, "99999999-9999-4999-8999-999999999999", app));
      const placeholder = await seedTemplate(tA, A.userId, "loader-pin-placeholder", { placeholder: true });
      const odd = await seedTemplate(tA, A.userId, "loader-pin-odd", { note: "not a methodology section" });
      await refused(loadPromptById({ organizationId: A.orgId }, placeholder.templateId, placeholder.promptId!, app));
      await refused(loadPromptById({ organizationId: A.orgId }, odd.templateId, odd.promptId!, app));

      const gone = await seedTemplate(tA, A.userId, "loader-pin-gone", okContent);
      await tA.softDelete(schema.reportTemplates, gone.templateId);
      await refused(loadPromptById({ organizationId: A.orgId }, gone.templateId, gone.promptId!, app));
    });

    it("reads only the caller's practice: another practice's template is the same refusal as a missing one", async () => {
      const b = await seedTemplate(tB, B.userId, "loader-b", okContent);
      await refused(loadActivePrompt({ organizationId: A.orgId }, b.templateId, app));
      expect((await loadActivePrompt({ organizationId: B.orgId }, b.templateId, app)).promptId).toBe(b.promptId);
    });
  });
});

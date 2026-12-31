import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/neon-serverless";
import * as schema from "@/lib/db/schema";
import { SECTION_FLAGS, EXTRACT_FIELDS } from "@/lib/ai/pipeline/schemas";
import { AUDIT_ACTIONS, AUDIT_EXPORT_FORMATS, AUDIT_MISSING_FIELDS, AUDIT_SECTION_FLAGS, AUDIT_METADATA_KEYS, audit, buildAuditRow } from "./audit";

const org = "11111111-1111-4111-8111-111111111111";

describe("buildAuditRow (what may be written)", () => {
  it("builds a row from ids and allow-listed metadata", () => {
    const row = buildAuditRow({
      action: "auth.login_failed",
      resourceType: "users",
      resourceId: org,
      outcome: "failure",
      metadata: { reason: "bad_credentials", ip: "203.0.113.9" },
    });
    expect(row).toEqual({
      action: "auth.login_failed",
      resourceType: "users",
      resourceId: org,
      outcome: "failure",
      metadata: { reason: "bad_credentials", ip: "203.0.113.9" },
    });
  });

  it("defaults outcome to success and metadata to empty", () => {
    const row = buildAuditRow({ action: "auth.logout", resourceType: "users" });
    expect(row.outcome).toBe("success");
    expect(row.metadata).toEqual({});
    expect(row.resourceId).toBeNull();
  });

  it.each(["email", "password", "token", "display_name", "client_name", "note", "body", "ssn"])(
    "rejects the metadata key %s (could carry PHI or a secret)",
    (key) => {
      expect(() => buildAuditRow({ action: "auth.login", resourceType: "users", metadata: { [key]: "x" } })).toThrow(/not allowed/);
    },
  );

  it("rejects non-primitive and oversized values (no pasted bodies or objects)", () => {
    expect(() => buildAuditRow({ action: "auth.login", resourceType: "users", metadata: { reason: { a: 1 } as never } })).toThrow(/string, number or boolean/);
    expect(() => buildAuditRow({ action: "auth.login", resourceType: "users", metadata: { reason: "x".repeat(101) } })).toThrow(/too long/);
  });

  it("rejects unknown actions and malformed resource types", () => {
    expect(() => buildAuditRow({ action: "auth.oops" as never, resourceType: "users" })).toThrow(/unknown audit action/);
    expect(() => buildAuditRow({ action: "auth.login", resourceType: "Users; drop" })).toThrow(/resourceType/);
  });

  it("`fields` accepts only the closed list of client column names", () => {
    const ok = buildAuditRow({ action: "client.updated", resourceType: "client", metadata: { fields: "display_name,grade_level" } });
    expect(ok.metadata.fields).toBe("display_name,grade_level");
    for (const bad of ["Jane Doe", "display_name,Jane", "2015-04-02", "", "display_name,", "email"]) {
      expect(() => buildAuditRow({ action: "client.updated", resourceType: "client", metadata: { fields: bad } }), bad).toThrow(/known field list/);
    }
  });

  it("the allow-list holds no key that names client content", () => {
    // The two token COUNTS are the only keys allowed to contain "token": they accept whole numbers only (below).
    for (const key of AUDIT_METADATA_KEYS.filter((k) => k !== "input_tokens" && k !== "output_tokens")) expect(key).not.toMatch(/name|note|body|content|text|email|password|token|secret/);
    for (const action of AUDIT_ACTIONS) expect(action).toMatch(/^[a-z_]+\.[a-z_]+$/);
  });
});

describe("generation events (feat/generate-section-stub)", () => {
  const started = { action: "report.generated", resourceType: "report_version" } as const;

  it("accepts a model tag, whole-number counts and a known mode", () => {
    const row = buildAuditRow({ ...started, metadata: { role: "owner", mode: "stub", model: "qwen3:1.7b", input_tokens: 12, output_tokens: 3, latency_ms: 840 } });
    expect(row.metadata).toEqual({ role: "owner", mode: "stub", model: "qwen3:1.7b", input_tokens: 12, output_tokens: 3, latency_ms: 840 });
  });

  it("rejects free text where a tag, count or mode belongs", () => {
    for (const model of ["Jane Doe", "https://box.tailnet.ts.net", "x".repeat(101), "", "a b"]) {
      expect(() => buildAuditRow({ ...started, metadata: { model } }), model).toThrow(/model tag|too long/);
    }
    for (const n of [-1, 1.5, Number.NaN, "12", Number.POSITIVE_INFINITY, 2e9]) {
      expect(() => buildAuditRow({ ...started, metadata: { input_tokens: n as never } }), String(n)).toThrow(/whole number/);
      expect(() => buildAuditRow({ ...started, metadata: { latency_ms: n as never } }), String(n)).toThrow(/whole number/);
    }
    expect(() => buildAuditRow({ ...started, metadata: { mode: "cloud" } })).toThrow(/stub or real/);
  });

  it("a failed generation carries one code from the closed list and nothing else in `reason`", () => {
    for (const reason of ["unreachable", "timeout", "bad_response", "invalid_output", "invalid_config", "not_implemented", "stale", "internal"]) {
      expect(buildAuditRow({ action: "report.generation_failed", resourceType: "report", metadata: { reason } }).metadata.reason).toBe(reason);
    }
    for (const reason of ["connect ECONNREFUSED 100.64.0.1:11434", "Jane Doe wrote", "", "set"]) {
      expect(() => buildAuditRow({ action: "report.generation_failed", resourceType: "report", metadata: { reason } }), reason).toThrow(/generation failure code/);
    }
    expect(() => buildAuditRow({ action: "report.generation_failed", resourceType: "report" })).toThrow(/generation failure code/);
  });
});

describe("export events (feat/report-export-docx)", () => {
  const exported = { action: "report.exported", resourceType: "report", resourceId: "33333333-3333-4333-8333-333333333333" } as const;

  it("carries the role and a format from the closed list, nothing else", () => {
    expect([...AUDIT_EXPORT_FORMATS]).toEqual(["docx"]);
    expect(buildAuditRow({ ...exported, metadata: { role: "owner", format: "docx" } }).metadata).toEqual({ role: "owner", format: "docx" });
  });

  it("refuses a missing format and any value outside the list (a file name or title cannot get in)", () => {
    expect(() => buildAuditRow({ ...exported, metadata: { role: "owner" } })).toThrow(/needs a format/);
    for (const format of ["pdf", "DOCX", "report-1.docx", "Jane Doe.docx", "", true as never, 1 as never]) {
      expect(() => buildAuditRow({ ...exported, metadata: { format } }), String(format)).toThrow(/export format/);
    }
  });
});

describe("audit (write behavior)", () => {
  it("does not block the caller when the database write fails, and logs no payload", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingDb = drizzle.mock({ schema });
    failingDb.transaction = () => Promise.reject(Object.assign(new Error("boom with secret-detail"), { code: "08006" }));
    const ok = await audit({ organizationId: org, actorUserId: org }, { action: "auth.login", resourceType: "users", metadata: { ip: "203.0.113.9" } }, failingDb);
    expect(ok).toBe(false);
    const logged = spy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("audit_write_failed");
    expect(logged).toContain("08006");
    expect(logged).not.toContain("secret-detail");
    expect(logged).not.toContain("203.0.113.9");
    spy.mockRestore();
  });

  it("still throws on an invalid event (a programming error, not an outage)", async () => {
    await expect(audit({ organizationId: org }, { action: "auth.login", resourceType: "users", metadata: { email: "a@b.c" } as never })).rejects.toThrow(/not allowed/);
  });
});

describe("invitation audit rows (feat/invitations)", () => {
  const id = "22222222-2222-4222-8222-222222222222";

  it("records the invitation id and a role: never the address, the token or its hash", () => {
    const row = buildAuditRow({ action: "invitation.created", resourceType: "invitation", resourceId: id, metadata: { role: "associate" } });
    expect(row.metadata).toEqual({ role: "associate" });
    for (const key of ["email", "token", "token_hash", "address", "name"]) {
      expect(() => buildAuditRow({ action: "invitation.created", resourceType: "invitation", resourceId: id, metadata: { [key]: "x" } }), key).toThrow(/not allowed/);
    }
  });

  it("an owner's refusal (invitation.refused) has one reason: the address already has an account", () => {
    expect(buildAuditRow({ action: "invitation.refused", resourceType: "invitation", resourceId: id, outcome: "denied", metadata: { reason: "address_in_use" } }).metadata.reason).toBe("address_in_use");
    for (const bad of ["expired", "Jane", "", "address_in_use "]) {
      expect(() => buildAuditRow({ action: "invitation.refused", resourceType: "invitation", resourceId: id, outcome: "denied", metadata: { reason: bad } }), bad).toThrow(/invitation refusal/);
    }
    expect(() => buildAuditRow({ action: "invitation.refused", resourceType: "invitation", resourceId: id, outcome: "denied" })).toThrow(/invitation refusal/);
  });

  it("a link that could not be used (invitation.accept_refused) says why from a closed list", () => {
    for (const reason of ["expired", "revoked", "used", "address_in_use"]) {
      expect(buildAuditRow({ action: "invitation.accept_refused", resourceType: "invitation", resourceId: id, outcome: "denied", metadata: { reason } }).metadata.reason).toBe(reason);
    }
    for (const bad of ["unknown_token", "wrong", "some text"]) {
      expect(() => buildAuditRow({ action: "invitation.accept_refused", resourceType: "invitation", resourceId: id, outcome: "denied", metadata: { reason: bad } }), bad).toThrow(/invitation refusal/);
    }
  });

  it("the invitation actions are on the list", () => {
    for (const action of ["invitation.created", "invitation.resent", "invitation.revoked", "invitation.accepted", "invitation.refused", "invitation.accept_refused"]) {
      expect((AUDIT_ACTIONS as readonly string[]).includes(action), action).toBe(true);
    }
  });
});

describe("real-mode generation vocabulary (flags, missing, generation_warned)", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("the closed lists equal the pipeline's own lists, so a flag added there cannot slip past here unnoticed", () => {
    expect([...AUDIT_SECTION_FLAGS]).toEqual([...SECTION_FLAGS]);
    expect([...AUDIT_MISSING_FIELDS]).toEqual([...EXTRACT_FIELDS]);
  });

  it("a warning row carries ids, role, mode, a model tag and category names, nothing else", () => {
    const row = buildAuditRow({
      action: "report.generation_warned",
      resourceType: "report_generation",
      resourceId: id,
      metadata: { role: "owner", mode: "real", model: "qwen3:1.7b", latency_ms: 1200, missing: "observations,quotes", flags: "insufficient_input,sensitive_content_detected" },
    });
    expect(row.metadata.missing).toBe("observations,quotes");
  });

  it("flags and missing accept only comma lists of known names, without repeats, and never free text", () => {
    for (const key of ["flags", "missing"] as const) {
      for (const bad of ["", "free text about a child", "observations,", ",observations", "observations,observations", "insufficient_input, quotes", 5, true, "OBSERVATIONS"]) {
        expect(() => buildAuditRow({ action: "report.generated", resourceType: "report_version", resourceId: id, metadata: { [key]: bad } }), `${key}: ${String(bad)}`).toThrow(/known name list/);
      }
    }
    expect(() => buildAuditRow({ action: "report.generated", resourceType: "report_version", resourceId: id, metadata: { flags: "quotes" } })).toThrow(/known name list/);
    expect(() => buildAuditRow({ action: "report.generated", resourceType: "report_version", resourceId: id, metadata: { missing: "low_confidence_interpretation" } })).toThrow(/known name list/);
  });
});


describe("regenerate vocabulary (report.regenerated, from_status)", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("report.regenerated is on the list and carries ids, role, mode, a model tag, counts and the earlier status", () => {
    expect((AUDIT_ACTIONS as readonly string[]).includes("report.regenerated")).toBe(true);
    const row = buildAuditRow({
      action: "report.regenerated",
      resourceType: "report_version",
      resourceId: id,
      metadata: { role: "owner", mode: "real", model: "qwen3:8b", latency_ms: 900, input_tokens: 10, output_tokens: 5, flags: "insufficient_input", from_status: "generated" },
    });
    expect(row.metadata.from_status).toBe("generated");
  });

  it("from_status accepts only draft, error and generated; anything else, free text included, is refused", () => {
    for (const ok of ["draft", "error", "generated"]) {
      expect(buildAuditRow({ action: "report.generation_started", resourceType: "report_generation", resourceId: id, metadata: { from_status: ok } }).metadata.from_status).toBe(ok);
    }
    for (const bad of ["generating", "finalized", "", "Generated", "generated,draft", "free text about a child", 1, true]) {
      expect(() => buildAuditRow({ action: "report.generation_failed", resourceType: "report", resourceId: id, metadata: { reason: "stale", from_status: bad } }), String(bad)).toThrow(/from_status/);
    }
  });
});

describe("async generation vocabulary (job_id, the job-only failure codes)", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("job_id is an allow-listed key and carries a UUID on any generation row, never text", () => {
    expect((AUDIT_METADATA_KEYS as readonly string[]).includes("job_id")).toBe(true);
    for (const action of ["report.generation_warned", "report.generated", "report.regenerated", "report.generation_failed"] as const) {
      const metadata = { role: "owner", mode: "real" as const, job_id: id, ...(action === "report.generation_failed" ? { reason: "stale" } : {}) };
      expect(buildAuditRow({ action, resourceType: "report", resourceId: id, metadata }).metadata.job_id).toBe(id);
    }
    for (const bad of ["", "not-a-uuid", `${id} `, "a note about a child", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", 5, true]) {
      expect(() => buildAuditRow({ action: "report.generated", resourceType: "report_version", resourceId: id, metadata: { job_id: bad } as never }), String(bad)).toThrow(/job_id/);
    }
  });

  it("a failed generation may say config_changed, access_ended or interrupted, and still nothing outside the closed list", () => {
    for (const reason of ["config_changed", "access_ended", "interrupted"]) {
      expect(buildAuditRow({ action: "report.generation_failed", resourceType: "report", resourceId: id, outcome: "failure", metadata: { reason, job_id: id } }).metadata.reason).toBe(reason);
    }
    expect(() => buildAuditRow({ action: "report.generation_failed", resourceType: "report", resourceId: id, outcome: "failure", metadata: { reason: "access ended for a child" } })).toThrow(/known generation failure code/);
  });
});

describe("session notes vocabulary (report.notes_created, report.notes_deleted, length)", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  it("both actions are on the list and carry the report id, the role and a length only", () => {
    for (const action of ["report.notes_created", "report.notes_deleted"] as const) {
      expect((AUDIT_ACTIONS as readonly string[]).includes(action)).toBe(true);
      expect(buildAuditRow({ action, resourceType: "report_notes", resourceId: id, metadata: { role: "owner", length: 1234 } }).metadata).toEqual({ role: "owner", length: 1234 });
    }
  });

  it("length is a whole number and never text", () => {
    for (const bad of ["12", "free text about a child", -1, 1.5, 1e10, true, null as unknown as number]) {
      expect(() => buildAuditRow({ action: "report.notes_created", resourceType: "report_notes", resourceId: id, metadata: { length: bad as number } }), String(bad)).toThrow(/length/);
    }
  });
});

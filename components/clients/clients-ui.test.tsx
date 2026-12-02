import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {}, push: () => {} }) }));

import { Page } from "@/components/ui/page";
import { reportStatusTone } from "@/lib/ui/status-tone";
import { ClientForm } from "./client-form";
import { DeleteClientButton } from "./delete-client-button";

// No browser here: the pieces of the clients screens that can be rendered on their own, as markup.
// What the form sends and says is unchanged and is on the click-through list.
describe("the client form", () => {
  const html = renderToStaticMarkup(<ClientForm />);
  const edit = renderToStaticMarkup(<ClientForm clientId="c1" initial={{ displayName: "Synthetic Client", dateOfBirth: "2016-04-02", gradeLevel: "3", externalId: "EXT-1" }} />);

  it("labels all four boxes with the same words as before, each bound to its box", () => {
    for (const label of ["Display name", "Date of birth (optional)", "Grade level (optional)", "External ID (optional)"]) expect(html).toContain(`>${label}</label>`);
    const ids = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0].match(/\sid="([^"]+)"/)?.[1]);
    expect(ids).toHaveLength(4);
    for (const id of ids) expect(html).toMatch(new RegExp(`<label[^>]*for="${id}"`));
  });

  it("has one main submit button, named for create or save", () => {
    expect(html).toMatch(/<button[^>]*bg-primary[^>]*>Create client</);
    expect(edit).toMatch(/<button[^>]*bg-primary[^>]*>Save changes</);
    expect(edit).toContain('value="Synthetic Client"');
  });

  it("keeps the 16 px field text and the field border token", () => {
    expect(html).toMatch(/<input[^>]*class="[^"]*\btext-base\b[^"]*\bborder-input\b|<input[^>]*class="[^"]*\bborder-input\b[^"]*\btext-base\b/);
  });
});

describe("the page frame", () => {
  const html = renderToStaticMarkup(
    <Page title="Client" back={{ href: "/clients", label: "Back to clients" }}>
      <p>body</p>
    </Page>,
  );
  it("is one main with one h1, a back link first, and a 16 px gutter on a phone", () => {
    expect(html.match(/<main/g)).toHaveLength(1);
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html.indexOf("Back to clients")).toBeLessThan(html.indexOf("<h1"));
    expect(html).toMatch(/<main[^>]*\bp-4\b[^>]*\bsm:p-6\b/);
    const link = html.match(/<a[^>]*>/)?.[0] ?? "";
    expect(link).toContain('href="/clients"');
    expect(link).toContain("max-sm:min-h-11");
  });
  it("has no back link when none is given", () => {
    expect(renderToStaticMarkup(<Page title="Clients">x</Page>)).not.toContain("<a");
  });
});

describe("the report status chip", () => {
  it("is quiet for finished, danger for error, amber while running, neutral otherwise", () => {
    expect(reportStatusTone("finalized")).toBe("accent");
    expect(reportStatusTone("error")).toBe("danger");
    expect(reportStatusTone("generating")).toBe("warn");
    expect(reportStatusTone("draft")).toBe("neutral");
    expect(reportStatusTone("generated")).toBe("neutral");
  });
});

describe("delete client", () => {
  it("is one destructive button, with the question closed", () => {
    const html = renderToStaticMarkup(<DeleteClientButton clientId="c1" />);
    expect(html).toMatch(/<button[^>]*border-destructive[^>]*>Delete client</);
    expect(html).not.toContain("Delete this client?");
  });
});

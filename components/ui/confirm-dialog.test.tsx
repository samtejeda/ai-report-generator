import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { CONFIRM } from "@/lib/ui/confirm-messages";

// No browser here: this pins the markup (a labelled modal, Cancel first, the right button kinds, no
// text while closed). Focus, Esc and the inert page are native <dialog> behaviour and are on the
// click-through list in the PR.
const noop = () => {};
const render = (open: boolean, destructive = false, text: Parameters<typeof ConfirmDialog>[0]["text"] = CONFIRM.deleteClient) =>
  renderToStaticMarkup(<ConfirmDialog open={open} text={text} destructive={destructive} onCancel={noop} onConfirm={noop} />);

describe("ConfirmDialog markup", () => {
  it("is a closed, empty <dialog> until it is asked", () => {
    const html = render(false);
    expect(html).toMatch(/^<dialog /);
    expect(html).not.toContain(CONFIRM.deleteClient.heading);
    expect(html).not.toContain("<button");
    expect(html).not.toMatch(/\sopen(=|\s|>)/);
  });

  it("is labelled by its heading when open", () => {
    const html = render(true);
    const labelledBy = html.match(/aria-labelledby="([^"]+)"/)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(html).toContain(`<h2 id="${labelledBy}"`);
    expect(html).toContain(CONFIRM.deleteClient.heading);
    expect(html).toContain(CONFIRM.deleteClient.body);
  });

  it("puts Cancel before the confirm button, both type=button", () => {
    const html = render(true);
    expect(html.indexOf(">Cancel<")).toBeGreaterThan(-1);
    expect(html.indexOf(">Cancel<")).toBeLessThan(html.indexOf(">Delete client<"));
    expect(html.match(/<button[^>]*type="button"/g)).toHaveLength(2);
    expect(html).not.toContain('type="submit"');
  });

  it("gives a destructive question the destructive button and any other the main one", () => {
    const destructive = render(true, true);
    expect(destructive).toMatch(/<button[^>]*border-destructive[^>]*>Delete client</);
    const main = render(true, false, CONFIRM.finalizeReport);
    expect(main).toMatch(/<button[^>]*bg-primary[^>]*>Finalize report</);
    expect(main).not.toContain("border-destructive");
  });

  it("leaves out the body paragraph when a question has none", () => {
    const html = render(true, true, CONFIRM.removeOwner);
    expect(html).toContain(CONFIRM.removeOwner.heading.replace("'", "&#x27;"));
    expect(html).not.toContain("<p>");
  });

  it("uses tokens only (a surface, a line, a foreground-tinted backdrop)", () => {
    const html = render(true);
    expect(html).toContain("bg-card");
    expect(html).toContain("border-border");
    expect(html).toContain("backdrop:bg-foreground/40");
    expect(html).not.toMatch(/#[0-9a-f]{3,8}\b|zinc|black\/|dark:|outline-none/);
  });
});

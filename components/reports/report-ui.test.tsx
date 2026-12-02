import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {}, push: () => {} }) }));

import { DownloadUnsavedDialog } from "@/components/reports/download-unsaved-dialog";
import { FinalizeBlockedDialog } from "@/components/reports/finalize-blocked-dialog";
import { GenerateChoiceDialog } from "@/components/reports/generate-choice-dialog";
import { SectionEditor } from "@/components/reports/section-editor";
import { SectionReviewNotes } from "@/components/reports/section-review-notes";
import { UnsavedList } from "@/components/unsaved/unsaved-list";
import { REVIEW_FLAGS } from "@/lib/reports/generate-call";
import { REVIEW_HEADING, REVIEW_PROMPT } from "@/lib/reports/generate-messages";

// No browser here: the report page's parts rendered to markup in the state a person first sees them.
// What they do (saving, generating, the dialogs' focus and Esc) is unchanged and is on the click-through
// list; the Dialog behaviour itself is pinned in components/ui/dialog.test.ts.
const RAW = /#[0-9a-f]{3,8}\b|\b(zinc|red|gray|slate|neutral|amber)-\d{2,3}\b|dark:|outline-none|black\//;
const section = (over: Partial<Parameters<typeof SectionEditor>[0]> = {}) =>
  renderToStaticMarkup(
    <SectionEditor
      reportId="r1"
      sectionId="s1"
      title="Reason for Referral"
      position={1}
      initialText="Synthetic section text."
      initialVersion={2}
      editable
      offer={null}
      realMode
      isModelText={false}
      flags={[]}
      editType="human_edit"
      authorName="Synthetic Author"
      editedAt="2026-12-02T15:00:00.000Z"
      {...over}
    />,
  );

describe("a section of the report", () => {
  const html = section();

  it("is a card (a <section>) with a serif heading, its text box labelled by the title, and one main Save button", () => {
    expect(html).toMatch(/^<section[^>]*\bbg-card\b/);
    expect(html).toMatch(/<h2[^>]*class="[^"]*\btext-xl\b[^"]*">Reason for Referral<\/h2>/);
    expect(html).toMatch(/<textarea[^>]*aria-label="Reason for Referral"/);
    const box = html.match(/<textarea[^>]*>/)?.[0] ?? "";
    expect(box).toContain("text-base");
    expect(box).toContain("border-input");
    expect([...html.matchAll(/<button[^>]*bg-primary[^>]*>/g)]).toHaveLength(1);
    expect(html).toContain(">Save section<");
  });

  it("shows the history as a quiet link-style button with the version count", () => {
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>Show history \(2 versions\)<\/button>/);
    expect(html).toMatch(/<button[^>]*text-primary[^>]*underline[^>]*>Show history/);
  });

  it("shows no unsaved label when the box matches the saved text (the label is a danger chip with words)", () => {
    expect(html).not.toMatch(/<span[^>]*border-destructive/);
    expect(html).not.toContain("Unsaved");
  });

  it("a read-only section is the text and nothing editable", () => {
    const ro = section({ editable: false });
    expect(ro).not.toContain("<textarea");
    expect(ro).not.toContain(">Save section<");
    expect(ro).toContain("Synthetic section text.");
  });

  it("marks model text in muted words and shows the review prompts in an accent-edged note", () => {
    const flag = REVIEW_FLAGS[0];
    const model = section({ isModelText: true, flags: [flag] });
    expect(model).toMatch(/<p[^>]*text-muted-foreground[^>]*>/);
    expect(model).toMatch(new RegExp(`<div[^>]*role="note"[^>]*border-primary|<div[^>]*border-primary[^>]*role="note"`));
    expect(model).toContain(REVIEW_PROMPT[flag]);
  });

  it("uses tokens only", () => {
    expect(html).not.toMatch(RAW);
    expect(section({ isModelText: true, flags: [REVIEW_FLAGS[0]] })).not.toMatch(RAW);
  });
});

describe("review prompts", () => {
  it("are one boxed note with the heading as its title and one line per known flag; nothing for none or an unknown name", () => {
    const html = renderToStaticMarkup(<SectionReviewNotes flags={[REVIEW_FLAGS[0], "made_up_flag"]} />);
    expect(html).toContain(REVIEW_HEADING);
    expect(html.match(/<li>/g)).toHaveLength(1);
    expect(renderToStaticMarkup(<SectionReviewNotes flags={[]} />)).toBe("");
    expect(renderToStaticMarkup(<SectionReviewNotes flags={["made_up_flag"]} />)).toBe("");
  });
});

describe("the unsaved list", () => {
  it("says what it is in words and names each section; the colour only supports it", () => {
    const html = renderToStaticMarkup(<UnsavedList intro="These sections have changes that are not saved:" titles={["Reason for Referral", "Background"]} />);
    expect(html).toContain("These sections have changes that are not saved:");
    expect(html.match(/<li>/g)).toHaveLength(2);
    expect(html).toContain("text-destructive");
    expect(html).not.toMatch(RAW);
  });
});

describe("the report dialogs, open", () => {
  const blocked = renderToStaticMarkup(<FinalizeBlockedDialog blocked={{ titles: ["Background"], firstKey: "s2" }} onClose={() => {}} />);
  const download = renderToStaticMarkup(<DownloadUnsavedDialog warn={{ titles: ["Background"], firstKey: "s2" }} onGoBack={() => {}} onDownloadAnyway={() => {}} />);
  const choice = renderToStaticMarkup(
    <GenerateChoiceDialog open heading="Heading" safeLabel="Safe" onSafe={() => {}} otherLabel="Other" onOther={() => {}}>
      <p>body</p>
    </GenerateChoiceDialog>,
  );

  it("are labelled modals with the safe, main button first", () => {
    for (const html of [blocked, download, choice]) {
      const id = html.match(/aria-labelledby="([^"]+)"/)?.[1];
      expect(html).toContain(`<h2 id="${id}"`);
      expect(html.match(/<button[^>]*bg-primary[^>]*>/g)).toHaveLength(1);
    }
    expect(download.indexOf("Go back")).toBeLessThan(download.indexOf("Download anyway"));
    expect(choice.indexOf(">Safe<")).toBeLessThan(choice.indexOf(">Other<"));
  });

  it("have a single way forward when there is only one (finalize blocked) and a quiet second choice when there are two", () => {
    expect(blocked.match(/<button/g)).toHaveLength(1);
    expect(download.match(/<button/g)).toHaveLength(2);
    expect(download).toMatch(/<button[^>]*border-input[^>]*>Download anyway</);
  });

  it("are empty and closed when nothing is asked, and use tokens only", () => {
    const closed = renderToStaticMarkup(<FinalizeBlockedDialog blocked={null} onClose={() => {}} />);
    expect(closed).not.toContain("<button");
    expect(closed).not.toContain("<h2");
    for (const html of [blocked, download, choice]) expect(html).not.toMatch(RAW);
  });
});

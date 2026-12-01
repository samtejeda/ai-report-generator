import { describe, expect, it } from "vitest";
import { NOTES_FINALIZED_NOTE } from "@/lib/reports/generate-messages";
import type { NotesStatus } from "@/lib/reports/notes-autosave";
import {
  NOTES_CLEAR_BODY,
  NOTES_CLEAR_FAILED,
  NOTES_FLUSH_FAILED,
  NOTES_STATUS_EMPTY_KEPT,
  NOTES_STATUS_NOT_SAVED,
  notesStatusText,
} from "@/lib/reports/notes-messages";

const ALL: NotesStatus[] = ["loading", "load_retrying", "load_failed", "idle", "saving", "saved", "retrying", "not_saved", "empty_kept", "closed"];

describe("the notes status line", () => {
  it("uses Sam's three save states word for word", () => {
    expect(notesStatusText({ status: "saving", clearing: false })).toBe("Saving…");
    expect(notesStatusText({ status: "saved", clearing: false })).toBe("Saved");
    expect(notesStatusText({ status: "retrying", clearing: false })).toBe("Not saved, retrying");
  });

  it("has a sentence for every state except closed (the box shows the finalized sentence itself)", () => {
    for (const status of ALL) {
      const text = notesStatusText({ status, clearing: false });
      if (status === "closed") expect(text).toBe("");
      else expect(text.length, status).toBeGreaterThan(0);
    }
    expect(NOTES_FINALIZED_NOTE).toBe("Notes are removed when a report is finalized.");
  });

  it("a clear in progress says so, whatever the state", () => {
    expect(notesStatusText({ status: "saved", clearing: true })).toBe("Clearing…");
  });

  it("an emptied box says plainly that the saved notes are kept until Clear notes", () => {
    expect(NOTES_STATUS_EMPTY_KEPT).toMatch(/empty/);
    expect(NOTES_STATUS_EMPTY_KEPT).toMatch(/saved notes are kept until you press Clear notes/);
  });

  it("no sentence tells the person to reload while text is only in the box, and none says notes are cleared by leaving", () => {
    expect(NOTES_STATUS_NOT_SAVED).not.toMatch(/reload/i);
    for (const text of [NOTES_STATUS_NOT_SAVED, NOTES_CLEAR_BODY, NOTES_CLEAR_FAILED, NOTES_FLUSH_FAILED, NOTES_STATUS_EMPTY_KEPT]) {
      expect(text).not.toMatch(/cleared when you leave|never stored|not stored/i);
    }
  });

  it("the flush failure says nothing was generated", () => {
    expect(NOTES_FLUSH_FAILED).toMatch(/nothing was generated/);
  });
});

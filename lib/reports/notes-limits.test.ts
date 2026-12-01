import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NOTES_SAVES_PER_MINUTE } from "./notes-limits";

describe("notes autosave limit", () => {
  it("is 90 and API.md says the same number", () => {
    expect(NOTES_SAVES_PER_MINUTE).toBe(90);
    expect(readFileSync("API.md", "utf8")).toContain(
      `${NOTES_SAVES_PER_MINUTE} saves per person per minute`,
    );
  });
});

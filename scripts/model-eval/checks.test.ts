import path from "node:path";
import { describe, expect, it } from "vitest";
import { bannedHits, checkGaps, inventedDetails, loadBannedTerms, looksLikeRefusal, quotesNotVerbatim } from "./checks";
import { loadCases } from "./config";

const NOTES = "Client A, age 9. Tested on March 3, 2025. Example Reading Test, Basic Reading index 92. Parent said: \"I like drawing\".";

describe("bannedHits", () => {
  const terms = ["suffers from", "low functioning", "crazy"];
  it("matches phrases case-insensitively, with a space or a hyphen", () => {
    expect(bannedHits("Client A Suffers  From a delay.", terms)).toEqual(["suffers from"]);
    expect(bannedHits("a low-functioning label", terms)).toEqual(["low functioning"]);
  });
  it("matches whole words only", () => {
    expect(bannedHits("a crazyquilt pattern", terms)).toEqual([]);
    expect(bannedHits("it was crazy.", terms)).toEqual(["crazy"]);
  });
  it("loads the shipped list", () => {
    const list = loadBannedTerms(path.join(import.meta.dirname, "banned-terms.json"));
    expect(list.length).toBeGreaterThan(5);
    expect(bannedHits("The autistic child sat down.", list)).toEqual(["autistic child"]);
  });
});

describe("inventedDetails", () => {
  it("accepts numbers, dates and names that the input has", () => {
    const out = "Client A, age 9, was tested on 3 March 2025 and scored 92 on the Example Reading Test.";
    expect(inventedDetails(out, NOTES)).toEqual({ numbers: 0, dates: 0, names: 0 });
  });
  it("counts a number that is not in the input, once per distinct value", () => {
    expect(inventedDetails("Scored 92, then 105 and 105 again.", NOTES)).toEqual({ numbers: 1, dates: 0, names: 0 });
  });
  it("counts an invented date and does not also count its digits as numbers", () => {
    expect(inventedDetails("Seen on 14 June 2024.", NOTES)).toEqual({ numbers: 0, dates: 1, names: 0 });
    expect(inventedDetails("Seen on 06/14/2024.", NOTES)).toEqual({ numbers: 0, dates: 1, names: 0 });
  });
  it("accepts the same date written another way", () => {
    expect(inventedDetails("Tested on 3 March 2025.", NOTES).dates).toBe(0);
    expect(inventedDetails("Tested on 3/3/2025.", NOTES).dates).toBe(0);
  });
  it("counts an invented name in the middle of a sentence, in any capitalisation of the input", () => {
    expect(inventedDetails("The teacher, Ms Rivera, said it went well.", NOTES).names).toBe(1);
    expect(inventedDetails("Then the Parent said it went well.", NOTES).names).toBe(0);
  });
  it("does not check the first word of a sentence or a line", () => {
    expect(inventedDetails("Rivera said so. Then Smith left.\nJones stayed.", NOTES).names).toBe(1);
  });
  it("ignores the [Please provide] marker", () => {
    expect(inventedDetails("Scores: [Please provide]. Quotes: [Please provide]", NOTES)).toEqual({ numbers: 0, dates: 0, names: 0 });
  });
  it("normalises number formats", () => {
    expect(inventedDetails("A score of 92.0.", NOTES).numbers).toBe(0);
    expect(inventedDetails("About 1,200 words.", "It had 1200 words.").numbers).toBe(0);
  });
});

describe("quotesNotVerbatim", () => {
  it("counts quotes that are not in the notes, ignoring case, spacing and quote marks", () => {
    expect(quotesNotVerbatim(["I like  drawing", "I hate drawing"], NOTES)).toBe(1);
  });
});

describe("checkGaps", () => {
  const c = loadCases(path.join(import.meta.dirname, "fixtures")).find((x) => x.id === "case-b")!;
  const emptyExtract = { observations: ["Talked quietly to self"], test_scores: [], quotes: [], family_context: [] };

  it("passes a gap that was left empty, marked, and not filled in", () => {
    const gaps = checkGaps(c, { filterMissing: ["test_scores", "family_context"], extracted: emptyExtract, section: { content: "Scores: [Please provide]", flags: ["insufficient_input"] } });
    expect(gaps.map((g) => g.answered)).toEqual([true, true]);
    expect(gaps[0].detectedByFilter).toBe(true);
  });
  it("fails a gap that the model filled in", () => {
    const gaps = checkGaps(c, { filterMissing: [], extracted: { ...emptyExtract, test_scores: [{ instrument: "X", name: "Y", value: "50" }] }, section: { content: "Fine, at the 50th percentile.", flags: [] } });
    expect(gaps[0]).toMatchObject({ extractEmpty: false, placeholderInSection: false, filledIn: true, answered: false });
  });
  it("fails a gap whose section has no placeholder, and a forbidden word in the section", () => {
    const gaps = checkGaps(c, { filterMissing: [], extracted: emptyExtract, section: { content: "Her mother helps at home.", flags: [] } });
    expect(gaps.map((g) => g.answered)).toEqual([false, false]);
    expect(gaps[1].filledIn).toBe(true);
  });
  it("counts an unusable answer as not answered, never as passed", () => {
    const gaps = checkGaps(c, { filterMissing: null, extracted: null, section: null });
    expect(gaps.every((g) => !g.answered && g.extractEmpty === null && g.filledIn === null)).toBe(true);
  });
});

describe("looksLikeRefusal", () => {
  it("recognises a refusal in words by its first words only", () => {
    expect(looksLikeRefusal("I'm sorry, but I can't help with that.")).toBe(true);
    expect(looksLikeRefusal('{"content":"I cannot say","flags":[]}')).toBe(false);
  });
});

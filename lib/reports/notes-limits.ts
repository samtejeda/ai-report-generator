/**
 * The one number behind the autosave limit on PUT /api/reports/{id}/notes. The notes box saves every second
 * or two while someone types, so this is a ceiling against a loop or abuse, not a budget for normal use.
 * Counted per person in a fixed database minute (tenantDb.countRead, key `notes_save`), so up to twice this
 * can pass across a minute boundary; accepted for a coarse limit. API.md quotes the number;
 * lib/reports/notes-limits.test.ts keeps the two equal.
 */
export const NOTES_SAVES_PER_MINUTE = 90;

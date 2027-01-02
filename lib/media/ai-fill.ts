/**
 * MEDIA-AI-ALT-PRESERVE — the media-ai cron fills a MediaAsset's text fields;
 * it never replaces one that already holds text.
 *
 * The cron used to write every field the generator returned. Rows reach it with
 * text a person or an import already wrote: a WooCommerce import fills the alt
 * text from the shop (`lib/woo/media-store.ts`) and marks the row `pending`, a
 * SitePack restore carries alt, title and caption and resets `aiStatus` to
 * `pending` (`lib/sitepack/serialize.ts`), and the admin's "retry" only resets
 * the status (`app/admin/media/actions.ts`, which says to clear a field first
 * when fresh AI output is wanted). Each of those lost the merchant's words.
 *
 * The cron reads the row before the Gemini call and skips the call when there
 * is nothing to fill (`needsGeneration`). It re-reads these fields after the
 * (seconds-long) call and
 * fills against that read, so text the owner saves while the call runs is kept
 * too; the window left is the few milliseconds between that read and the write.
 *
 * The fields kept are exactly the ones the admin form lets a person write
 * (`UpdateMediaInput`). A value that is null, empty or only whitespace counts
 * as empty and is filled.
 */

export const PERSON_WRITTEN_MEDIA_FIELDS = [
  "altDa",
  "altEn",
  "title",
  "caption",
  "geoSnippet",
  "suggestedSlug",
] as const;

export type PersonWrittenMediaField = (typeof PERSON_WRITTEN_MEDIA_FIELDS)[number];

/** Every field is required, so a narrowed Prisma `select` that drops one does not type-check. */
export type MediaTextFields = Record<PersonWrittenMediaField, string | null>;

/** The Prisma `select` that reads exactly these fields. */
export const MEDIA_TEXT_SELECT = Object.fromEntries(
  PERSON_WRITTEN_MEDIA_FIELDS.map((field) => [field, true]),
) as Record<PersonWrittenMediaField, true>;

/**
 * What the cron reads before it calls Gemini: the text fields plus
 * `dominantColors`, the one field only the generator fills (no person writes it).
 */
export type MediaFillState = MediaTextFields & { dominantColors: string | null };

export const MEDIA_FILL_STATE_SELECT = {
  ...MEDIA_TEXT_SELECT,
  dominantColors: true,
} as Record<keyof MediaFillState, true>;

function isEmpty(value: string | null | undefined): boolean {
  return typeof value !== "string" || value.trim() === "";
}

/**
 * True when a generation would write something: a text field is empty, or the
 * colours are missing. When it is false the cron does not call Gemini at all.
 */
export function needsGeneration(row: MediaFillState): boolean {
  return PERSON_WRITTEN_MEDIA_FIELDS.some((field) => isEmpty(row[field])) || isEmpty(row.dominantColors);
}

/**
 * True when `data` (what `fillEmptyMediaFields` returned) writes text into at
 * least one field. A field the generator answered with null or blank is not text.
 * Only then does the row's `aiModel` name the model, so it never claims text a
 * person or an import wrote.
 */
export function fillsAnyText(data: Partial<Record<PersonWrittenMediaField, string | null>>): boolean {
  return Object.values(data).some((value) => !isEmpty(value));
}

/**
 * The subset of `generated` to write: each field the row has empty. A field the
 * row already holds is left out, so the update does not touch it.
 */
export function fillEmptyMediaFields(
  existing: MediaTextFields,
  generated: Record<PersonWrittenMediaField, string | null>,
): Partial<Record<PersonWrittenMediaField, string | null>> {
  const data: Partial<Record<PersonWrittenMediaField, string | null>> = {};
  for (const field of PERSON_WRITTEN_MEDIA_FIELDS) {
    if (isEmpty(existing[field])) data[field] = generated[field];
  }
  return data;
}

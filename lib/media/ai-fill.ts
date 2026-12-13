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
 * The cron re-reads these fields after the (seconds-long) Gemini call and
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

function isEmpty(value: string | null): boolean {
  return typeof value !== "string" || value.trim() === "";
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

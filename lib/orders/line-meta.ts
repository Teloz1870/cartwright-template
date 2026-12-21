import { z } from "zod";

/**
 * Line metadata (TIL1-b): what a custom quote/order line carries beyond its
 * snapshot (`productName`, `unitPriceDkk`, `quantity`), stored as JSON text in
 * `OrderItem.metaJson` (schema batch E). Owner decision 4 in the ops spec: a
 * whitelist on its own column, not `_`-prefixed keys inside `variantAttributes`.
 *
 * The keys follow the fence quote flow the column is for (a bill of materials
 * with lines that are not catalogue products): a fence run or gate built to
 * measure (width, height, run length), the fitting, the freight, and a note.
 *
 * - Customer keys may be shown to the buyer on a quote or receipt.
 * - Internal keys are for the operator only (orders.get, the admin), never a
 *   customer surface (`customerLineMeta` leaves them out).
 *
 * A key outside the whitelist, or a value of the wrong type or size (or text
 * holding a control character other than tab and line breaks), is dropped on
 * read and on write, so anything `serializeLineMeta` stores reads back. Nothing here touches the database, and
 * nothing here throws: a stored value that is not valid JSON reads as null.
 * Nothing writes the column yet; the writer is OPS-11 (quotes.create_from_spec).
 */

export const LINE_KINDS = ["custom", "montage", "freight"] as const;
export type LineKind = (typeof LINE_KINDS)[number];

/** The most JSON text a stored value may be. Larger is refused whole (read as null). */
export const LINE_META_MAX_CHARS = 4096;
const NOTE_MAX_CHARS = 500;
const SPEC_REF_MAX_CHARS = 120;
/** 100 m in millimetres: no gate or panel is larger. */
const MM_MAX = 100_000;
/** 10 km of fence: a run length beyond it is a typo. */
const LENGTH_M_MAX = 10_000;

/**
 * Text JSON writes at most two characters per character: no control character
 * other than tab, line feed and carriage return, and no lone surrogate. JSON
 * writes those as a six-character `\uXXXX` escape, so text at the largest sizes
 * could serialize past LINE_META_MAX_CHARS, which the reader refuses whole.
 */
function writesShort(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return false;
    if (c >= 0xdc00 && c <= 0xdfff) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    }
  }
  return true;
}

const text = (max: number) => z.string().trim().min(1).max(max).refine(writesShort);
const millimetres = z.number().int().min(1).max(MM_MAX);

const CUSTOMER = {
  kind: z.enum(LINE_KINDS).describe("What the line is: custom (built to measure), montage (fitting), freight."),
  widthMm: millimetres.describe("Width in millimetres."),
  heightMm: millimetres.describe("Height in millimetres."),
  lengthM: z.number().positive().max(LENGTH_M_MAX).describe("Run length in metres."),
  note: text(NOTE_MAX_CHARS).describe("A note the customer may see on the line."),
} as const;

const INTERNAL = {
  internalNote: text(NOTE_MAX_CHARS).describe("A note for the operator only."),
  specRef: text(SPEC_REF_MAX_CHARS).describe("Which line of the quote spec this came from."),
} as const;

export const CUSTOMER_LINE_META_KEYS = Object.keys(CUSTOMER) as (keyof typeof CUSTOMER)[];
export const INTERNAL_LINE_META_KEYS = Object.keys(INTERNAL) as (keyof typeof INTERNAL)[];

const FIELDS = { ...CUSTOMER, ...INTERNAL };
type Fields = typeof FIELDS;
export type LineMeta = { [K in keyof Fields]?: z.output<Fields[K]> };
export type CustomerLineMeta = Pick<LineMeta, keyof typeof CUSTOMER>;

/** The shape a tool output publishes for a parsed value: every key optional, nothing else. */
export const lineMetaOutput = z.strictObject(
  Object.fromEntries(Object.entries(FIELDS).map(([k, v]) => [k, v.optional()])) as {
    [K in keyof Fields]: z.ZodOptional<Fields[K]>;
  },
);

function pick(value: unknown, fields: Record<string, z.ZodType>): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(fields)) {
    if (!Object.hasOwn(value, key)) continue;
    const parsed = schema.safeParse((value as Record<string, unknown>)[key]);
    if (parsed.success) out[key] = parsed.data;
  }
  return Object.keys(out).length ? out : null;
}

/** The whitelisted metadata in a stored `metaJson`, or null (none, too large, not JSON, nothing kept). */
export function parseLineMeta(raw: string | null | undefined): LineMeta | null {
  if (typeof raw !== "string" || raw.length > LINE_META_MAX_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return pick(value, FIELDS) as LineMeta | null;
}

/** The text to store for `meta`, with the same whitelist; null when nothing is kept. */
export function serializeLineMeta(meta: unknown): string | null {
  const kept = pick(meta, FIELDS);
  return kept ? JSON.stringify(kept) : null;
}

/** Only what the buyer may see: the internal keys are left out. */
export function customerLineMeta(meta: LineMeta | null): CustomerLineMeta | null {
  return pick(meta, CUSTOMER) as CustomerLineMeta | null;
}

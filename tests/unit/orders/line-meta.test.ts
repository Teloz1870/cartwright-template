/**
 * TIL1-b — the whitelist for OrderItem.metaJson (lib/orders/line-meta.ts): what a
 * custom quote line may carry, what the buyer may see of it, and that a stored
 * value read back can never throw or bring along a key nobody listed.
 */
import { describe, expect, it } from "vitest";

import {
  CUSTOMER_LINE_META_KEYS,
  INTERNAL_LINE_META_KEYS,
  LINE_META_MAX_CHARS,
  customerLineMeta,
  lineMetaOutput,
  parseLineMeta,
  serializeLineMeta,
} from "@/lib/orders/line-meta";

const FULL = {
  kind: "custom",
  widthMm: 2400,
  heightMm: 1800,
  lengthM: 12.5,
  note: "Inkl. montage",
  internalNote: "Kostpris 7000 kr",
  specRef: "spec-17#3",
};

describe("parseLineMeta", () => {
  it("keeps every whitelisted key, in the whitelist's order", () => {
    const shuffled = JSON.stringify(Object.fromEntries(Object.entries(FULL).reverse()));
    const parsed = parseLineMeta(shuffled);
    expect(parsed).toEqual(FULL);
    expect(Object.keys(parsed!)).toEqual([...CUSTOMER_LINE_META_KEYS, ...INTERNAL_LINE_META_KEYS]);
  });

  it("drops a key outside the whitelist, and a key with the wrong type or size", () => {
    // "__proto__" is an own key after JSON.parse; it is not listed either.
    const raw = '{"__proto__":{"admin":true},' + JSON.stringify({
      widthMm: 2400,
      costDkk: 7000, // not listed
      heightMm: 18.5, // not a whole millimetre
      lengthM: -1, // not positive
      kind: "gift", // not a kind
      note: "x".repeat(501), // over 500 characters
      specRef: "   ", // blank after trimming
    }).slice(1);
    const parsed = parseLineMeta(raw);
    expect(parsed).toEqual({ widthMm: 2400 });
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect((parsed as Record<string, unknown>).admin).toBeUndefined();
  });

  it("trims the text it keeps", () => {
    expect(parseLineMeta(JSON.stringify({ note: "  Inkl. montage  " }))).toEqual({ note: "Inkl. montage" });
  });

  it("refuses a stored value over the size cap whole, even when its keys are valid", () => {
    const padded = JSON.stringify({ widthMm: 2400 }) + " ".repeat(LINE_META_MAX_CHARS);
    expect(parseLineMeta(padded)).toBeNull();
    expect(parseLineMeta(JSON.stringify({ widthMm: 2400 }) + " ".repeat(10))).toEqual({ widthMm: 2400 });
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["not JSON", "{widthMm: 2400"],
    ["an empty string", ""],
    ["a JSON array", "[1,2]"],
    ["a JSON string", '"custom"'],
    ["a JSON null", "null"],
    ["an object with nothing whitelisted", '{"costDkk":7000}'],
  ])("%s reads as null and never throws", (_name, raw) => {
    expect(parseLineMeta(raw as string | null)).toBeNull();
  });
});

describe("serializeLineMeta", () => {
  it("stores the same whitelist the reader keeps, and reads back equal", () => {
    const text = serializeLineMeta({ ...FULL, costDkk: 7000 });
    expect(JSON.parse(text!)).toEqual(FULL);
    expect(parseLineMeta(text)).toEqual(FULL);
  });

  it("stores nothing when nothing is kept", () => {
    expect(serializeLineMeta({ costDkk: 7000 })).toBeNull();
    expect(serializeLineMeta(null)).toBeNull();
    expect(serializeLineMeta(["custom"])).toBeNull();
  });

  it("anything it stores fits under the reader's size cap, at the largest values allowed", () => {
    const quote = '"'.repeat(500); // each one becomes \" in JSON text
    const text = serializeLineMeta({ ...FULL, note: quote, internalNote: quote, specRef: '"'.repeat(120) });
    expect(text!.length).toBeLessThanOrEqual(LINE_META_MAX_CHARS);
    expect(parseLineMeta(text)).toEqual({ ...FULL, note: quote, internalNote: quote, specRef: '"'.repeat(120) });
  });

  // JSON writes a control character or a lone surrogate as a six-character \uXXXX escape: at
  // the largest sizes allowed that came to 6,045+ chars, which the reader then refused whole
  // (Codex, PR #850 R3). Such text is not kept, so what is stored always reads back.
  it.each([
    ["NUL", "\u0000"],
    ["unit separator", "\u001f"],
    ["vertical tab", "\u000b"],
    ["lone high surrogate", "\ud800"],
    ["lone low surrogate", "\udc00"],
  ])("text holding a %s is not kept, and the rest of the line still reads back", (_name, ch) => {
    const text = serializeLineMeta({ ...FULL, note: ch.repeat(500), internalNote: `a${ch}b`, specRef: ch.repeat(120) });
    expect(text!.length).toBeLessThanOrEqual(LINE_META_MAX_CHARS);
    const { note: _n, internalNote: _i, specRef: _s, ...rest } = FULL;
    expect(parseLineMeta(text)).toEqual(rest);
    expect(parseLineMeta(JSON.stringify({ kind: "custom", note: `a${ch}b` }))).toEqual({ kind: "custom" });
  });

  it("keeps a tab, a line break and a character outside the BMP, which JSON writes short", () => {
    const note = "Line 1\r\nLine 2\tend 🙂";
    expect(parseLineMeta(serializeLineMeta({ kind: "custom", note }))).toEqual({ kind: "custom", note });
  });
});

describe("customerLineMeta", () => {
  it("leaves the internal keys out", () => {
    expect(customerLineMeta(parseLineMeta(JSON.stringify(FULL)))).toEqual({
      kind: "custom",
      widthMm: 2400,
      heightMm: 1800,
      lengthM: 12.5,
      note: "Inkl. montage",
    });
    expect(customerLineMeta({ internalNote: "Kostpris" })).toBeNull();
    expect(customerLineMeta(null)).toBeNull();
  });
});

describe("lineMetaOutput", () => {
  it("takes what the reader returns and refuses a key outside the whitelist", () => {
    expect(lineMetaOutput.safeParse(parseLineMeta(JSON.stringify(FULL))).success).toBe(true);
    expect(lineMetaOutput.safeParse({ widthMm: 2400, costDkk: 7000 }).success).toBe(false);
  });
});

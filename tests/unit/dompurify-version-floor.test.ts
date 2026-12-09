import createDOMPurify from "dompurify";
import { describe, expect, it } from "vitest";

/**
 * `lib/v0/transform/sanitize-strict.ts` is the ingest gate for third-party HTML
 * (v0 output, SitePack imports, the visual builder), so the DOMPurify behind it
 * must stay on a line that still gets security fixes.
 *
 * 3.5.0 (2026-11-22) closes GHSA-qm7q-q8h9-jg8q (< 3.4.18) and
 * GHSA-hrxw-jjj6-2g2j (< 3.5.0), and its release notes say "There will be no
 * further 3.4.x release". Both advisories need `SAFE_FOR_TEMPLATES`, which
 * `sanitizeUserHtml` does not set, so the engine was not exposed; the floor is
 * here so a lockfile re-resolve or a careless downgrade cannot put the gate back
 * on the unmaintained line.
 */
function parse(version: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) throw new Error(`not a semver version: ${version}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function atLeast(version: string, floor: string): boolean {
  const a = parse(version);
  const b = parse(floor);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

describe("DOMPurify version floor", () => {
  it("the comparison itself orders versions numerically", () => {
    expect(atLeast("3.5.0", "3.5.0")).toBe(true);
    expect(atLeast("3.10.0", "3.5.0")).toBe(true);
    expect(atLeast("3.4.18", "3.5.0")).toBe(false);
    expect(atLeast("3.4.17", "3.5.0")).toBe(false);
  });

  it("the installed DOMPurify is 3.5.0 or newer within major 3", () => {
    const version = createDOMPurify.version;
    expect(parse(version)[0]).toBe(3);
    expect(atLeast(version, "3.5.0")).toBe(true);
  });
});

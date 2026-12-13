import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { footerGithubHref } from "@/lib/footer-github";

/**
 * HØST-Vidual-1-a. `create-cartwright` empties `brand.footer.githubUrl` in every
 * scaffold (first-impression contract: hidden until the owner sets one), but both
 * shared footers rendered the link unconditionally — so a fresh customer store
 * shipped `<a href="">GitHub Profile</a>`. The engine default (our template repo,
 * which the canaries render) must keep its exact href.
 */
describe("footerGithubHref", () => {
  it("returns null when there is nothing to link to", () => {
    expect(footerGithubHref("")).toBeNull();
    expect(footerGithubHref("   ")).toBeNull();
    expect(footerGithubHref("\n\t")).toBeNull();
    expect(footerGithubHref(undefined)).toBeNull();
    expect(footerGithubHref(null)).toBeNull();
    expect(footerGithubHref(42)).toBeNull();
  });

  it("keeps a filled URL exactly (the canaries' default is byte-identical)", () => {
    const engineDefault = "https://github.com/Teloz1870/cartwright-template";
    expect(footerGithubHref(engineDefault)).toBe(engineDefault);
    expect(footerGithubHref(" https://github.com/acme ")).toBe("https://github.com/acme");
  });
});

const FILES = ["components/Footer.tsx", "components/Footer.static.tsx"];

describe("both shared footers gate the GitHub link", () => {
  for (const file of FILES) {
    it(`${file} renders the link only through footerGithubHref`, () => {
      const src = readFileSync(join(process.cwd(), file), "utf8");
      // The raw config value is never an href on its own.
      expect(src).not.toMatch(/href=\{brand\.footer\.githubUrl\}/);
      expect(src).toContain("footerGithubHref(brand.footer.githubUrl)");
      // The whole <p> (icon + label) sits behind the guard, not just the href.
      expect(src).toMatch(/\{githubHref && \(\s*<p>\s*<a href=\{githubHref\}/);
      const label = src.indexOf("GitHub Profile");
      const guard = src.indexOf("{githubHref && (");
      expect(guard).toBeGreaterThan(-1);
      expect(label).toBeGreaterThan(guard);
      expect(src.slice(guard, label)).not.toContain(")}");
    });
  }
});

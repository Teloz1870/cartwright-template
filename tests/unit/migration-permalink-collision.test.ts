import { describe, expect, it } from "vitest";
import { CHECK_CATALOG } from "@/lib/migration/catalog";
import { REDIRECT_CHECKS, judgePermalinkCollisions, permalinkCollisionSummarySchema } from "@/lib/migration/checks/redirect";
import type { PermalinkHolder, PermalinkTable } from "@/lib/permalinks/content";

/**
 * MIGD `redirect.permalink-collision`, pure (URL-PAGE-POST-COLLISIONS + -b3): the
 * stored permalinks the runner read, held against each other. Only one entry
 * answers at an address, so the board names the one the proxy serves there and
 * every entry that loses its old URL to it. What the runner reads (live, published,
 * blog on, no trust alias) is pinned on a real database in
 * migration-redirect-db.test.ts.
 */

const h = (table: PermalinkTable, slug: string, permalink: string | null): PermalinkHolder => ({ table, slug, permalink });
const judge = (holders: PermalinkHolder[], permalinkBranch = true) => {
  const r = judgePermalinkCollisions({ holders, permalinkBranch });
  // Every verdict is one the tool's output schema takes.
  expect(permalinkCollisionSummarySchema.safeParse(r).success).toBe(true);
  return r;
};

describe("redirect.permalink-collision", () => {
  it("a page and a category on one old address fail, the category answering and the page named as the loser (the HF /hegn/ shape)", () => {
    const r = judge([h("category", "hegn", "/hegn/"), h("page", "om-hegn", "/hegn")]);
    expect(r).toMatchObject({ status: "fail", permalinkBranch: true, checked: 2 });
    expect(r.collisions).toEqual({
      count: 1,
      first: [{ key: "/hegn", servedBy: { table: "category", slug: "hegn" }, losers: [{ table: "page", slug: "om-hegn" }] }],
    });
    expect(r.detail).toContain("1 old addresses are stored by more than one entry");
    expect(r.detail).toContain("a product first, then a category, then a page");
  });

  it("the order holds however the rows were read: a product beats a category beats a page", () => {
    const r = judge([h("page", "p", "/a/"), h("category", "c", "/a/"), h("product", "x", "/a")]);
    expect(r.collisions.first[0]).toEqual({
      key: "/a", servedBy: { table: "product", slug: "x" }, losers: [{ table: "page", slug: "p" }, { table: "category", slug: "c" }],
    });
  });

  it("a product and a post on one address fail: the product answers, the post loses it", () => {
    const r = judge([h("product", "type-1", "/hegn/type-1/"), h("post", "type-1-nyhed", "/hegn/type-1/")]);
    expect(r.status).toBe("fail");
    expect(r.collisions.first).toEqual([{ key: "/hegn/type-1", servedBy: { table: "product", slug: "type-1" }, losers: [{ table: "post", slug: "type-1-nyhed" }] }]);
    expect(r.detail).toContain("then a page, then a post.");
    expect(r.detail).not.toContain("not served");
  });

  it("a page and a post on one address: the page answers, the post loses it (URL-PAGE-POST-c serves posts after pages)", () => {
    const r = judge([h("post", "hegn-nyhed", "/om-hegn/"), h("page", "om-hegn", "/om-hegn")]);
    expect(r.status).toBe("fail");
    expect(r.collisions.first).toEqual([{ key: "/om-hegn", servedBy: { table: "page", slug: "om-hegn" }, losers: [{ table: "post", slug: "hegn-nyhed" }] }]);
  });

  it("two posts on one address: which spelling the map keeps is not fixed, so both are named as losing it", () => {
    const r = judge([h("post", "a", "/nyt/"), h("post", "b", "/nyt")]);
    expect(r.collisions.first).toEqual([{ key: "/nyt", servedBy: null, losers: [{ table: "post", slug: "a" }, { table: "post", slug: "b" }] }]);
  });

  it("two pages: the @unique stops one spelling twice, but `/om/` and `/om` are one key, and which one the map keeps is not fixed", () => {
    const r = judge([h("page", "om-a", "/om/"), h("page", "om-b", "/om")]);
    expect(r.status).toBe("fail");
    expect(r.collisions.first).toEqual([{ key: "/om", servedBy: null, losers: [{ table: "page", slug: "om-a" }, { table: "page", slug: "om-b" }] }]);
  });

  it("two pages and a category on one key: the category answers and both pages lose", () => {
    const r = judge([h("page", "a", "/x/"), h("page", "b", "/x"), h("category", "c", "/x/")]);
    expect(r.collisions.first[0]).toMatchObject({ servedBy: { table: "category", slug: "c" }, losers: [{ slug: "a" }, { slug: "b" }] });
  });

  it("every address held once passes, counting only the permalinks that have a key", () => {
    const r = judge([h("product", "a", "/a/"), h("category", "b", "/b/"), h("page", "c", "/c/"), h("post", "d", "/d/"), h("page", "e", "/../"), h("page", "f", null)]);
    expect(r).toMatchObject({ status: "pass", checked: 4, collisions: { count: 0, first: [] } });
    expect(r.detail).toBe("None of the 4 stored permalinks is stored by a second entry.");
  });

  it("nothing stores a permalink: skip, never a pass", () => {
    expect(judge([])).toMatchObject({ status: "skip", checked: 0, collisions: { count: 0 } });
    expect(judge([h("page", "x", null), h("product", "y", "/./")])).toMatchObject({ status: "skip", checked: 0 });
  });

  it("with the permalink branch off the collision still fails, and says nothing is served yet", () => {
    const r = judge([h("category", "c", "/hegn/"), h("page", "p", "/hegn/")], false);
    expect(r).toMatchObject({ status: "fail", permalinkBranch: false });
    expect(r.detail).toContain("brand.urls.permalinks) is off, so none is served yet");
    expect(judge([h("category", "c", "/hegn/"), h("page", "p", "/hegn/")]).detail).not.toContain("is off");
  });

  it("the lists are capped like the other checks' (20), the count is not", () => {
    const many = Array.from({ length: 25 }, (_, i) => [h("category", `c${i}`, `/k${i}/`), h("page", `p${i}`, `/k${i}`)]).flat();
    const r = judge(many);
    expect(r.collisions.count).toBe(25);
    expect(r.collisions.first).toHaveLength(20);
    const crowd = judge([h("product", "x", "/a/"), ...Array.from({ length: 30 }, (_, i) => h("page", `p${i}`, i % 2 ? "/a" : "/a/"))]);
    expect(crowd.collisions.first[0].losers).toHaveLength(20);
  });

  it("the detail itself names each address, who answers and who loses it: the board and migration.status show only the detail", () => {
    const r = judge([h("category", "hegn", "/hegn/"), h("page", "om-hegn", "/hegn"), h("post", "a", "/nyt/"), h("post", "b", "/nyt")]);
    expect(r.detail).toContain("/hegn (the category hegn answers; the page om-hegn loses it)");
    expect(r.detail).toContain("/nyt (the post a and the post b store it, and which one answers is not fixed)");
    const crowd = judge([h("product", "x", "/a/"), ...Array.from({ length: 5 }, (_, i) => h("page", `p${i}`, `/a${i % 2 ? "" : "/"}`))]);
    expect(crowd.detail).toContain("/a (the product x answers; the page p0, the page p1, the page p2 and 2 more lose it)");
    const many = judge(Array.from({ length: 25 }, (_, i) => [h("category", `c${i}`, `/k${i}/`), h("page", `p${i}`, `/k${i}`)]).flat());
    expect(many.detail).toContain("/k4 (the category c4 answers; the page p4 loses it) and 20 more (migration.run_checks lists the first 20).");
    expect(many.detail).not.toContain("/k5 (");
  });

  it("is a non-required redirect row on the board, run before the switch", () => {
    expect(REDIRECT_CHECKS).toContain("redirect.permalink-collision");
    expect(CHECK_CATALOG.find((r) => r.id === "redirect.permalink-collision")).toMatchObject({ group: "redirect", verify: "machine", phase: "before", required: false });
  });
});

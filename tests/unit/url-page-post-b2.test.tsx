import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * URL-PAGE-POST-b2/-b4 — the page links the chrome writes by hand (the db
 * footer's shipping/returns/FAQ/terms/cookies, the trust badges, the mega
 * footer chrome part) name a page's permalink when the proxy serves one, through
 * ONE rule (`servedPageHref`, lib/urls.ts). With the option off, or on with no
 * page permalink stored (every canary today), each renders the strings it did
 * before, link for link. The trust pages keep their routes (b2): the proxy's map
 * never holds one, and the log names the redirect an unserved old address needs.
 */

const urls: { permalinks: boolean; trailingSlash?: boolean } = { permalinks: false };
const served = new Map<string, string>();

vi.mock("@/brand.config", async () => {
  const actual = await vi.importActual<typeof import("@/brand.config")>("@/brand.config");
  return { ...actual, brand: { ...actual.brand, defaultLocale: "da", locales: ["da", "en"], urls } };
});
vi.mock("@/lib/permalinks/resolve-request", async () => {
  const actual = await vi.importActual<typeof import("@/lib/permalinks/resolve-request")>(
    "@/lib/permalinks/resolve-request",
  );
  // The real loader returns an empty map with the option off and reads nothing.
  return { ...actual, loadServedPagePermalinks: vi.fn(async () => (urls.permalinks ? served : new Map())) };
});

afterEach(() => {
  urls.permalinks = false;
  delete urls.trailingSlash;
  served.clear();
  vi.restoreAllMocks();
});

/** Every `href` prop in a React element tree, in document order. Nothing is rendered. */
function hrefsIn(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) hrefsIn(child, out);
  } else if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props: Record<string, unknown> }).props;
    if (typeof props.href === "string") out.push(props.href);
    hrefsIn(props.children, out);
  }
  return out;
}

const CHROME_MOCKS = [
  "@/lib/brand",
  "@/lib/data-source/brand",
  "@/lib/data-source/nav",
  "@/lib/theme",
  "@/lib/genome/read",
  "@/lib/annotate/server",
  "@/lib/profile-capabilities",
  "next-intl/server",
];

async function mockChrome() {
  vi.resetModules();
  const { brand } = await import("@/brand.config");
  vi.doMock("@/lib/brand", () => ({
    getBrand: async () => ({
      ...brand,
      ecommerceEnabled: true,
      features: { ...brand.features, genomeResolve: false, newsletter: false, cartwrightBadge: false, mcpPublic: false },
    }),
  }));
  vi.doMock("@/lib/data-source/brand", () => ({ fetchBrandingSettings: async () => null }));
  vi.doMock("@/lib/data-source/nav", () => ({
    fetchNavCategories: async () => [],
    fetchInfoPages: async () => [{ slug: "faq" }],
    // The seam the core chrome parts read: the db variant is the loader above.
    fetchServedPagePermalinks: async () => (urls.permalinks ? served : new Map()),
  }));
  vi.doMock("@/lib/theme", () => ({ getActiveDesign: async () => null }));
  vi.doMock("@/lib/genome/read", () => ({ readField: async () => "" }));
  vi.doMock("@/lib/annotate/server", () => ({ isAnnotateEditEnabled: async () => false }));
  vi.doMock("@/lib/profile-capabilities", () => ({
    profileCapabilities: { trustPages: true, engineMarketing: false, agentApi: true, accountAndAdmin: true, dbPages: true },
  }));
  vi.doMock("next-intl/server", () => ({
    getLocale: async () => "da",
    getTranslations: async () => (key: string) => key,
  }));
}

async function chromeHrefs(): Promise<Record<string, string[]>> {
  await mockChrome();
  const { default: Footer } = await import("@/components/Footer");
  const { default: TrustBadges } = await import("@/components/TrustBadges");
  const { MegaFooter } = await import("@/components/chrome-parts/MegaFooter");
  const out = {
    footer: hrefsIn(await Footer()).filter((h) => h.startsWith("/")),
    badges: hrefsIn(await TrustBadges({ variant: "footer" })).filter((h) => h.startsWith("/")),
    mega: hrefsIn(await MegaFooter({ locale: "da" })).filter((h) => h.startsWith("/")),
  };
  for (const mod of CHROME_MOCKS) vi.doUnmock(mod);
  return out;
}

const STORED: [string, string][] = [
  ["shipping", "/levering-og-fragt/"],
  ["returns", "/returnering/"],
  ["faq", "/spoergsmaal/"],
  ["terms", "/handelsbetingelser/"],
  ["cookies", "/cookiepolitik/"],
];

/** What the three rendered before URL-PAGE-POST-b4, with the mocks above. */
const BEFORE = {
  footer: [
    "/da",
    "/da/produkter",
    "/da/contact",
    "/da/info/faq",
    "/da/info/shipping",
    "/da/info/returns",
    "/da/about",
    "/da/info/terms",
    "/da/privacy",
    "/da/info/cookies",
    "/da/contact",
    "/sitemap.xml",
    "/robots.txt",
    "/llms.txt",
  ],
  badges: ["/da/info/shipping", "/da/info/returns", "/da/info/faq", "/da/privacy"],
  mega: ["/da", "/da", "/da/services", "/da/contact", "/da/info/faq", "/da/info/terms", "/da/privacy", "/da/privacy", "/da/contact"],
};

describe("the hand-built page links follow a served permalink (URL-PAGE-POST-b4)", () => {
  it("off, with permalinks stored: every link is the old string", async () => {
    for (const [slug, permalink] of STORED) served.set(slug, permalink);
    expect(await chromeHrefs()).toEqual(BEFORE);
  });

  it("on, with no page permalink stored (every canary): every link is the old string", async () => {
    urls.permalinks = true;
    expect(await chromeHrefs()).toEqual(BEFORE);
  });

  it("on: the footer, the trust badges and the mega footer link each served page at its permalink", async () => {
    urls.permalinks = true;
    for (const [slug, permalink] of STORED) served.set(slug, permalink);
    expect(await chromeHrefs()).toEqual({
      footer: [
        "/da",
        "/da/produkter",
        "/da/contact",
        "/da/spoergsmaal",
        "/da/levering-og-fragt",
        "/da/returnering",
        "/da/about",
        "/da/handelsbetingelser",
        "/da/privacy",
        "/da/cookiepolitik",
        "/da/contact",
        "/sitemap.xml",
        "/robots.txt",
        "/llms.txt",
      ],
      badges: ["/da/levering-og-fragt", "/da/returnering", "/da/spoergsmaal", "/da/privacy"],
      mega: ["/da", "/da", "/da/services", "/da/contact", "/da/spoergsmaal", "/da/handelsbetingelser", "/da/privacy", "/da/privacy", "/da/contact"],
    });
  });
});

describe("servedPageHref is pageHref with the served map, and nothing else", () => {
  it("empty map: the route — /info/<slug>, or a trust page's own — byte for byte", async () => {
    vi.resetModules();
    const { localeHref, pageHref, servedPageHref } = await import("@/lib/urls");
    for (const on of [false, true]) {
      urls.permalinks = on;
      for (const slug of ["faq", "terms", "levering"]) {
        expect(servedPageHref(slug, "da", new Map())).toBe(localeHref(`/info/${slug}`, "da"));
      }
      for (const slug of ["about", "om-os", "contact", "privacy"]) {
        expect(servedPageHref(slug, "en", new Map())).toBe(pageHref(slug, "en"));
      }
    }
  });

  it("a served page: its permalink in the given locale; another slug's entry is never used", async () => {
    vi.resetModules();
    urls.permalinks = true;
    const { servedPageHref } = await import("@/lib/urls");
    const map = new Map([["terms", "/handelsbetingelser/"]]);
    expect(servedPageHref("terms", "en", map)).toBe("/en/handelsbetingelser");
    expect(servedPageHref("cookies", "en", map)).toBe("/en/info/cookies");
  });
});

describe("the nav seam: the db variant is the loader, the static variant is empty", () => {
  it("lib/data-source/nav.ts hands back what loadServedPagePermalinks serves", async () => {
    vi.resetModules();
    vi.doMock("@/lib/db", () => ({ prisma: {} }));
    vi.doMock("@/lib/public-pages", () => ({}));
    const { fetchServedPagePermalinks } = await vi.importActual<typeof import("@/lib/data-source/nav")>(
      "@/lib/data-source/nav",
    );
    urls.permalinks = true;
    served.set("terms", "/handelsbetingelser/");
    expect([...(await fetchServedPagePermalinks())]).toEqual([["terms", "/handelsbetingelser/"]]);
    vi.doUnmock("@/lib/db");
    vi.doUnmock("@/lib/public-pages");
  });

  it("lib/data-source/nav.static.ts (the `site` profile) serves none", async () => {
    const { fetchServedPagePermalinks } = await import("@/lib/data-source/nav.static");
    expect((await fetchServedPagePermalinks()).size).toBe(0);
  });
});

describe("a trust page keeps its route, and the log names the redirect it needs (URL-PAGE-POST-b2)", () => {
  async function readMap(pages: { slug: string; permalink: string }[]) {
    vi.resetModules();
    vi.doMock("@/lib/db", () => ({
      prisma: {
        category: { findMany: async () => [] },
        product: { findMany: async () => [] },
        page: { findMany: async () => pages },
        post: { findMany: async () => [] },
        brandingSettings: { findUnique: async () => null },
      },
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { readPermalinkMap, servedPagePermalinks } = await vi.importActual<
      typeof import("@/lib/permalinks/resolve-request")
    >("@/lib/permalinks/resolve-request");
    const map = await readPermalinkMap();
    vi.doUnmock("@/lib/db");
    return { served: [...servedPagePermalinks(map)], warnings: warn.mock.calls.map((c) => String(c[0])) };
  }

  const PAGES = [
    { slug: "about", permalink: "/om-hegnsfabrikken/" },
    { slug: "om-os", permalink: "/om-os/" },
    { slug: "Contact", permalink: "/kontakt/" },
    { slug: "privacy", permalink: "https://old-shop.dk/privatlivspolitik/" },
    { slug: "levering", permalink: "/levering-og-fragt/" },
  ];

  it("on: no trust page is served; each one whose old address nothing answers gets one line, /om-os/ none", async () => {
    urls.permalinks = true;
    const { served: map, warnings } = await readMap(PAGES);
    expect(map).toEqual([["levering", "/levering-og-fragt/"]]);
    expect(warnings).toEqual([
      'page "about" keeps its route /da/about: its permalink /om-hegnsfabrikken/ is not served — add a redirect from /om-hegnsfabrikken to /about in /admin/redirects.',
      'page "Contact" keeps its route /da/contact: its permalink /kontakt/ is not served — add a redirect from /kontakt to /contact in /admin/redirects.',
      'page "privacy" keeps its route /da/privacy: its permalink https://old-shop.dk/privatlivspolitik/ is not served — add a redirect from /privatlivspolitik to /privacy in /admin/redirects.',
    ].map((line) => `[permalinks] ${line}`));
  });

  // What a migrated English site (its old address IS the route) or a permalink
  // typed with its locale stores (triad R2): the route already answers the
  // first two, so no redirect is named; the third is named without the locale.
  const EDGE = [
    { slug: "about", permalink: "/about/" },
    { slug: "contact", permalink: "/da/contact" },
    { slug: "privacy", permalink: "/da/privatliv/" },
  ];

  it("on: an old address that is the route itself names no redirect; one with a locale names it without", async () => {
    urls.permalinks = true;
    const { warnings } = await readMap(EDGE);
    expect(warnings).toEqual([
      '[permalinks] page "privacy" keeps its route /da/privacy: its permalink /da/privatliv/ is not served — add a redirect from /privatliv to /privacy in /admin/redirects.',
    ]);
  });

  it("on, with trailing slashes: the route itself still names no redirect", async () => {
    urls.permalinks = true;
    urls.trailingSlash = true;
    const { warnings } = await readMap(EDGE);
    expect(warnings).toEqual([
      '[permalinks] page "privacy" keeps its route /da/privacy/: its permalink /da/privatliv/ is not served — add a redirect from /privatliv to /privacy/ in /admin/redirects.',
    ]);
  });

  // A non-ASCII old address (triad R4): a browser requests it percent-encoded,
  // and `matchRedirect` compares that pathname as sent, so the source the log
  // names must be the encoded one. WordPress writes its escapes in lower case
  // (`%c3%b8`); a link keeps them as they are, so the log does too.
  const ENCODED = [
    { slug: "about", permalink: "/om-b%C3%B8rn/" },
    { slug: "contact", permalink: "/kontakt-os-på-mail/" },
    { slug: "privacy", permalink: "/da/privatlivs-%c3%a6ndring/" },
    { slug: "om-os", permalink: "https://old-shop.dk/vores historie/" },
  ];

  it("on: a non-ASCII old address is named as the browser requests it, percent-encoded", async () => {
    urls.permalinks = true;
    const { warnings } = await readMap(ENCODED);
    expect(warnings.map((line) => line.match(/add a redirect from (\S+) to/)?.[1])).toEqual([
      "/om-b%C3%B8rn",
      "/kontakt-os-p%C3%A5-mail",
      "/privatlivs-%c3%a6ndring",
      "/vores%20historie",
    ]);
  });

  it.each([
    ["PAGES", PAGES, 3],
    ["EDGE", EDGE, 1],
    ["ENCODED", ENCODED, 4],
  ] as const)("on: every redirect the log names for %s is one /admin/redirects saves as written and the old address hits", async (_name, pages, lines) => {
    urls.permalinks = true;
    const { warnings } = await readMap([...pages]);
    vi.doMock("@/lib/db", () => ({ prisma: {} }));
    const { redirectInputError } = await import("@/lib/redirects/store");
    const { matchRedirect, normalizeFromPath } = await import("@/lib/redirects/match");
    vi.doUnmock("@/lib/db");
    const named = warnings.map((line) =>
      line.match(/its permalink (.+) is not served — add a redirect from (\S+) to (\S+) in \/admin\/redirects\.$/),
    );
    expect(named).toHaveLength(lines);
    for (const m of named) {
      expect(m, "the line names a source and a destination").not.toBeNull();
      const [, oldAddress, from, to] = m!;
      // The source is one the store keeps (in its one spelling: an encoded
      // `ø` is stored as `ø`, REDIRECT-ENCODING), and the pair is accepted.
      expect(normalizeFromPath(normalizeFromPath(from)), from).toBe(normalizeFromPath(from));
      expect(decodeURIComponent(normalizeFromPath(from)), from).toBe(decodeURIComponent(from));
      expect(redirectInputError(from, to), `${from} → ${to}`).toBeNull();
      // Saved that way — or as written, a row from before sources had one
      // spelling — the redirect answers the old address as a browser sends it.
      const pathname = new URL(oldAddress, "https://shop.test").pathname;
      for (const key of [normalizeFromPath(from), from]) {
        const saved = { [key]: { to, status: 301 } };
        expect(matchRedirect(pathname, saved, { trailingSlash: urls.trailingSlash }), `${pathname} → ${key}`).not.toBeNull();
      }
    }
  });

  it("off: nothing is said", async () => {
    const { warnings } = await readMap(PAGES);
    expect(warnings).toEqual([]);
  });
});

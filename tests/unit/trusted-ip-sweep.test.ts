import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * IP-TRUST-SWEEP part 2 (+ CONSENT-LOG-IP, ADMIN-CHAT-AUDIT-IP).
 *
 * Every row that STORES a client address — the consent proof, the agent
 * guardian's audit row, the voice dispatch and admin audit rows — reads it
 * through `auditClientIp`, which is `trustedClientIp` with "unknown" stored as
 * `null`. Before, these routes stored `X-Forwarded-For` as sent: self-hosted
 * without CARTWRIGHT_TRUST_PROXY_IP_HEADERS that header is the caller's own
 * text, so `/api/consent/log` — unauthenticated — filed a consent proof under
 * any address, or any string, the caller liked; on Vercel it stored the whole
 * proxy chain in a column named `ip`.
 *
 * The last block keeps it that way: no file may read a forwarding header
 * itself. `lib/trusted-client-ip.ts` is the one reader.
 */

const mocks = vi.hoisted(() => ({
  logConsentDecision: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/gdpr/consent-log", () => ({
  logConsentDecision: mocks.logConsentDecision,
}));

import { auditClientIp } from "@/lib/audit-client-ip";
import { POST as consentLog } from "@/app/api/consent/log/route";

const SELF_HOSTED = { vercel: "", trustProxyIpHeaders: "" };
const DECLARED_PROXY = { vercel: "", trustProxyIpHeaders: "true" };
const VERCEL = { vercel: "1", trustProxyIpHeaders: "" };

describe("auditClientIp — an address the server can stand behind, or null", () => {
  it("self-hosted without a declared proxy: null, whatever the caller sent", () => {
    const headers = new Headers({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "198.51.100.2" });
    expect(auditClientIp(headers, SELF_HOSTED)).toBeNull();
  });

  it("behind a declared proxy: the first hop, and only an IP literal", () => {
    expect(auditClientIp(new Headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }), DECLARED_PROXY)).toBe(
      "203.0.113.7",
    );
    expect(auditClientIp(new Headers({ "x-forwarded-for": "drop table;--" }), DECLARED_PROXY)).toBeNull();
    expect(auditClientIp(new Headers(), DECLARED_PROXY)).toBeNull();
  });

  it("on Vercel: Vercel's own header wins over X-Forwarded-For", () => {
    const headers = new Headers({ "x-vercel-forwarded-for": "192.0.2.44", "x-forwarded-for": "203.0.113.7" });
    expect(auditClientIp(headers, VERCEL)).toBe("192.0.2.44");
  });
});

describe("POST /api/consent/log — the consent proof's address (CONSENT-LOG-IP)", () => {
  beforeEach(() => {
    mocks.logConsentDecision.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function storedIp(headers: Record<string, string>): Promise<unknown> {
    const res = await consentLog(
      new Request("http://localhost/api/consent/log", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ analytics: true }),
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(mocks.logConsentDecision).toHaveBeenCalledTimes(1);
    return mocks.logConsentDecision.mock.calls[0]![1].ip;
  }

  it("self-hosted without a declared proxy: no address, not the one the caller claimed", async () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");
    expect(await storedIp({ "x-forwarded-for": "203.0.113.7" })).toBeNull();
  });

  it("behind a declared proxy: the client's hop, not the chain and not free text", async () => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "true");
    expect(await storedIp({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" })).toBe("203.0.113.7");
    mocks.logConsentDecision.mockClear();
    expect(await storedIp({ "x-forwarded-for": "someone-else@example.test" })).toBeNull();
  });
});

describe("no file reads a client-address header itself", () => {
  const ROOT = process.cwd();

  /** The one reader; everything else goes through trustedClientIp. */
  const READER = "lib/trusted-client-ip.ts";

  const HEADER = "x-forwarded-for|x-real-ip|x-vercel-forwarded-for|cf-connecting-ip|true-client-ip|x-client-ip|fly-client-ip|forwarded";
  const RAW_READ = new RegExp(
    String.raw`(?:\.get\(\s*|\[\s*)["'\x60](?:${HEADER})["'\x60]\s*[)\]]`,
    "i",
  );

  const SKIP_DIRS = new Set(["node_modules", "tests", "coverage", "graphify-out", "public", "out", "dist"]);
  const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

  function sourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue; // .next, .git, .claude worktrees …
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) out.push(...sourceFiles(full));
      } else if (SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        out.push(full);
      }
    }
    return out;
  }

  it("the pattern catches every way a route reads one, and not a mention in a comment", () => {
    expect(RAW_READ.test(`request.headers.get("x-forwarded-for")`)).toBe(true);
    expect(RAW_READ.test(`req.headers.get( 'X-Real-IP' )`)).toBe(true);
    expect(RAW_READ.test("(await headers()).get(`cf-connecting-ip`)")).toBe(true);
    expect(RAW_READ.test(`req.headers["x-forwarded-for"]`)).toBe(true);
    expect(RAW_READ.test(`// trustedClientIp, ikke rå x-forwarded-for`)).toBe(false);
    expect(RAW_READ.test(`headers: { "x-forwarded-for": "203.0.113.7" }`)).toBe(false);
  });

  it("only lib/trusted-client-ip.ts reads X-Forwarded-For and its siblings", () => {
    const offenders = sourceFiles(ROOT)
      .map((file) => relative(ROOT, file).split(sep).join("/"))
      .filter((rel) => rel !== READER)
      .filter((rel) => RAW_READ.test(readFileSync(join(ROOT, rel), "utf8")));
    expect(
      offenders,
      "Read the client's address through trustedClientIp (a rate-limit key: \"unknown\" is the shared bucket) " +
        "or auditClientIp (a stored address: null when it cannot be trusted) — never the raw header, which is the " +
        "caller's own text on a self-hosted server without CARTWRIGHT_TRUST_PROXY_IP_HEADERS.",
    ).toEqual([]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { publicAgentPerIpLimiter } from "@/lib/public-agent-rate-limit";
import {
  AUTH_ATTEMPT_RATE_LIMIT,
  authAttemptPerIpLimiter,
} from "@/lib/auth-attempt-rate-limit";

/**
 * AUDIT-0691-APIKEY-SHARED-BUCKET: self-hosted without
 * CARTWRIGHT_TRUST_PROXY_IP_HEADERS every client resolves to "unknown", and
 * the auth-attempt bucket used to be ONE bucket for all of them — a junk-key
 * flood put the shop's own agents into 429. A key that has authenticated now
 * draws from its own bucket there; unproven tokens still draw from the shared
 * one BEFORE the lookup. A known client address keeps its per-address bucket.
 *
 * Seams only (brand, registry, api-auth, the MCP SDK); the real route
 * handlers and the real limiter run.
 */

const VALID = "sb_live_valid_shop_agent";
const SCOPELESS = "sb_live_valid_without_scope";

const { registryMock, apiAuthMock } = vi.hoisted(() => {
  const actor = {
    type: "apikey" as const,
    apiKeyId: "k1",
    userId: "u1",
    scopes: ["catalog:read"],
  };
  const lookup = (req: Request) => {
    const header = req.headers.get("authorization") ?? "";
    if (header === "Bearer sb_live_valid_shop_agent") return { actor };
    if (header === "Bearer sb_live_valid_without_scope") {
      return {
        error: { status: 403, body: { error: "API key missing required scope" } },
      };
    }
    return { error: { status: 401, body: { error: "Invalid API key" } } };
  };
  return {
    registryMock: {
      listTools: vi.fn(() => [] as unknown[]),
      buildToolManifest: vi.fn(() => [] as unknown[]),
      getTool: vi.fn(() => ({ name: "orders.list", scope: "catalog:read" })),
      invokeTool: vi.fn(async () => ({ ok: true, result: { ok: 1 } })),
    },
    apiAuthMock: {
      authenticateApiKey: vi.fn(async (req: Request) => lookup(req)),
      requireApiScope: vi.fn(async (req: Request) => lookup(req)),
      apiErrorResponse: vi.fn(
        (e: { status: number; body: { error: string } }) =>
          Response.json({ ok: false, ...e.body }, { status: e.status }),
      ),
      actorToAuditString: vi.fn(() => "apikey:k1"),
    },
  };
});

vi.mock("@/lib/brand", () => ({
  getFeatures: vi.fn(async () => ({ mcpPublic: true })),
  getFeatureGateState: vi.fn(async () => ({
    available: true,
    features: { mcpPublic: true },
  })),
  getBrand: vi.fn(async () => ({ url: "https://shop.example/", storeName: "Example Shop", storeSlug: "example-shop", ecommerceEnabled: false, defaultLocale: "en", company: {}, contact: {} })),
}));
vi.mock("@/lib/tools/registry", () => registryMock);
vi.mock("@/lib/api-auth", () => apiAuthMock);
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    registerTool() {}
    registerResource() {}
    async connect() {}
  },
}));
vi.mock(
  "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js",
  () => ({
    WebStandardStreamableHTTPServerTransport: class {
      async handleRequest() {
        return new Response("mcp-transport", { status: 200 });
      }
    },
  }),
);

type Surface = {
  name: "REST" | "MCP";
  lookup: () => ReturnType<typeof vi.fn>;
  call: (token: string, ip?: string) => Promise<Response>;
};

function headers(token: string, ip?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...(ip ? { "x-vercel-forwarded-for": ip } : {}),
  };
}

const REST: Surface = {
  name: "REST",
  lookup: () => apiAuthMock.requireApiScope,
  async call(token, ip) {
    const { POST } = await import("@/app/api/v1/tools/[name]/route");
    return POST(
      new NextRequest("http://localhost:3000/api/v1/tools/orders.list", {
        method: "POST",
        body: "{}",
        headers: headers(token, ip),
      }),
      { params: Promise.resolve({ name: "orders.list" }) },
    );
  },
};

const MCP: Surface = {
  name: "MCP",
  lookup: () => apiAuthMock.authenticateApiKey,
  async call(token, ip) {
    const { POST } = await import("@/app/api/mcp/route");
    return POST(
      new NextRequest("http://localhost:3000/api/mcp", {
        method: "POST",
        body: "{}",
        headers: headers(token, ip),
      }),
    );
  },
};

async function flood(surface: Surface, count: number, ip?: string) {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 1) {
    statuses.push((await surface.call(`sb_live_junk_${i}`, ip)).status);
  }
  return statuses;
}

function selfHostedWithoutTrustedProxy() {
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "");
}

beforeEach(() => {
  // A frozen clock: the buckets refill 2 tokens/s, and a slow run must not
  // hand a flood extra tokens mid-test.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  publicAgentPerIpLimiter.reset();
  authAttemptPerIpLimiter.reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([REST, MCP])("$name: client address unknown", (surface) => {
  beforeEach(selfHostedWithoutTrustedProxy);

  it("refuses a junk-key flood with 429 once the shared bound is spent, before the lookup", async () => {
    const statuses = await flood(surface, AUTH_ATTEMPT_RATE_LIMIT);
    expect(statuses.every((s) => s === 401)).toBe(true);
    expect(surface.lookup()).toHaveBeenCalledTimes(AUTH_ATTEMPT_RATE_LIMIT);

    const refused = await surface.call("sb_live_junk_next");
    expect(refused.status).toBe(429);
    await expect(refused.json()).resolves.toMatchObject({
      code: "authentication_rate_limit_exceeded",
    });
    expect(surface.lookup()).toHaveBeenCalledTimes(AUTH_ATTEMPT_RATE_LIMIT);
  });

  it("answers a key that has authenticated with 200 during the flood", async () => {
    expect((await surface.call(VALID)).status).toBe(200);
    await flood(surface, AUTH_ATTEMPT_RATE_LIMIT + 5);

    const during = await surface.call(VALID);
    expect(during.status).toBe(200);
    expect(during.headers.get("ratelimit-policy")).toBe(
      '"auth-attempt";q=120;w=60',
    );
    // The first call drew from the shared bucket; this one is the first
    // draw from the key's own.
    expect(during.headers.get("ratelimit-remaining")).toBe(
      String(AUTH_ATTEMPT_RATE_LIMIT - 1),
    );
  });

  it("still bounds a recognised key by its own bucket", async () => {
    // One cold call from the shared bucket, then a full bucket of its own.
    for (let i = 0; i < AUTH_ATTEMPT_RATE_LIMIT + 1; i += 1) {
      expect((await surface.call(VALID)).status).toBe(200);
    }
    const lookups = surface.lookup().mock.calls.length;
    expect((await surface.call(VALID)).status).toBe(429);
    expect(surface.lookup()).toHaveBeenCalledTimes(lookups);
  });

  it("forgets a recognised key once its lookup fails (revoked)", async () => {
    expect((await surface.call(VALID)).status).toBe(200);
    surface.lookup().mockResolvedValueOnce({
      error: { status: 401, body: { error: "API key revoked" } },
    });
    expect((await surface.call(VALID)).status).toBe(401);
    await flood(surface, AUTH_ATTEMPT_RATE_LIMIT);

    expect((await surface.call(VALID)).status).toBe(429);
  });

  it("documented limit: a key's FIRST call during a flood meets the shared bound", async () => {
    await flood(surface, AUTH_ATTEMPT_RATE_LIMIT);
    expect((await surface.call(VALID)).status).toBe(429);
  });
});

describe("REST: a valid key without the tool's scope is still a valid key", () => {
  beforeEach(selfHostedWithoutTrustedProxy);

  it("a 403 recognises the key, so it is not refused by the shared bucket", async () => {
    expect((await REST.call(SCOPELESS)).status).toBe(403);
    await flood(REST, AUTH_ATTEMPT_RATE_LIMIT);
    expect((await REST.call(SCOPELESS)).status).toBe(403);
  });
});

describe("REST and MCP share one recognition", () => {
  beforeEach(selfHostedWithoutTrustedProxy);

  it.each([
    [REST, MCP],
    [MCP, REST],
  ])("a key proven on $name passes the other surface during a flood", async (first, second) => {
    expect((await first.call(VALID)).status).toBe(200);
    await flood(second, AUTH_ATTEMPT_RATE_LIMIT);
    expect((await second.call(VALID)).status).toBe(200);
  });
});

describe.each([REST, MCP])("$name: known client address — unchanged", (surface) => {
  beforeEach(() => vi.stubEnv("VERCEL", "1"));

  it("charges every authenticated call to the address's bucket, valid keys included", async () => {
    expect((await surface.call(VALID, "203.0.113.7")).status).toBe(200);
    await flood(surface, AUTH_ATTEMPT_RATE_LIMIT - 1, "203.0.113.7");

    const valid = await surface.call(VALID, "203.0.113.7");
    expect(valid.status).toBe(429);
    expect((await surface.call(VALID, "198.51.100.9")).status).toBe(200);
  });
});

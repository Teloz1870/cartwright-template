import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  ErrorCode,
  McpError,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { withLenientMcpAccept } from "@/lib/mcp/accept";
import { listTools, invokeTool } from "@/lib/tools/registry";
import {
  authenticateApiKey,
  actorToAuditString,
} from "@/lib/api-auth";
import type { ApiKeyActor } from "@/lib/api-auth";
import { mcpPublicDisabledResponse } from "@/lib/tools/public-gate";
import { mcpOriginRejection } from "@/lib/mcp/origin";
import { MCP_SERVER_VERSION } from "@/lib/mcp/version";
import { isPublicAgentTool, publicAgentTools, PUBLIC_AGENT_SCOPES } from "@/lib/tools/public";
import {
  applyRateLimitHeaders,
  publicAgentIp,
  publicAgentPerIpLimiter,
  rateLimitHeaders,
  type RateLimitResult,
} from "@/lib/public-agent-rate-limit";
import { invokeErrorCode, problemResponse, safeInvokeErrorDetail } from "@/lib/api-problem";
import {
  applyAuthAttemptRateLimitHeaders,
  takeAuthAttempt,
  authAttemptRateLimitHeaders,
} from "@/lib/auth-attempt-rate-limit";
import { GET as getLlmsTxt } from "@/app/llms.txt/route";
import sitemap from "@/app/sitemap";
import { getBrand } from "@/lib/brand";
import { getDefaultLegalContent } from "@/lib/legal/default-content";
import { publicPageSourceSlugs } from "@/lib/canonical-public-routes";
import { hasToolScopes } from "@/lib/tools/required-scopes";
import { profileCapabilities } from "@/lib/profile-capabilities";
import {
  findFirstPublishedPageBySlugs,
  findPublishedPageBySlug,
} from "@/lib/public-pages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PUBLIC_RESOURCE_ERROR =
  "The resource could not be loaded because of an internal service error.";

// Anonymous tools/call ceiling. The SDK counts array elements plus object
// members recursively (not bytes) in the arguments the transport receives —
// after normalizeLegacyArguments has unwrapped `{args:{…}}` — and refuses a
// larger call before Zod validation or invokeTool runs. No public tool takes
// an array today, so a legitimate anonymous call stays far below it.
// Authenticated sessions get no ceiling: import and admin tools carry large
// arrays by design. Not exported: a route module may export only route fields.
const ANONYMOUS_MAX_TOOL_INPUT_ELEMENTS = 1000;

function safePublicResource(
  name: string,
  read: (uri: URL) => Promise<ReadResourceResult>,
) {
  return async (uri: URL): Promise<ReadResourceResult> => {
    try {
      return await read(uri);
    } catch {
      // The SDK serializes thrown error messages into JSON-RPC verbatim. Do
      // not log the original either: provider errors may contain credentials.
      console.error(`[mcp] Public resource "${name}" could not be loaded.`);
      throw new McpError(ErrorCode.InternalError, PUBLIC_RESOURCE_ERROR);
    }
  };
}

/**
 * Model Context Protocol-endpoint. Claude Desktop og andre MCP-klienter
 * forbinder hertil for at få den fulde tool-overflade automatisk discovered.
 *
 * Streamable HTTP er den moderne MCP-transport (afløser SSE) — én HTTP-route
 * der håndterer både request/response og server-sent stream over POST.
 *
 * Auth: Bearer API-key i Authorization header. Tools' scope-krav håndhæves
 * pr. invocation via samme invokeTool() som REST-endpointet.
 */
async function buildMcpServer(actor: ApiKeyActor | null, request: NextRequest): Promise<McpServer> {
  const resolvedBrand = await getBrand();
  const registryTools = listTools();
  const tools = actor
    ? registryTools.filter((tool) => hasToolScopes(actor.scopes, tool))
    : publicAgentTools(registryTools);
  const server = new McpServer(
    {
      name: resolvedBrand.storeSlug,
      version: MCP_SERVER_VERSION,
    },
    {
      instructions:
        `You are connected to ${resolvedBrand.storeName}'s public ${resolvedBrand.ecommerceEnabled ? "store" : "site"}. You have ` +
        tools.length +
        (actor
          ? " scoped tools permitted by this API key. "
          : " public read-only tools for browsing the catalogue and published pages. ") +
        "Private data and every write require a scoped API key. Destructive operations " +
        "(*.delete, audit.revert) require explicit confirm:true in the arguments." +
        // Only to a key that is shown the tool: one without discounts:write is not (DRØM134-b).
        (tools.some((tool) => tool.name === "marketing.create_campaign")
          ? " Use marketing.create_campaign to create a discount code and set the announcement bar in one call."
          : ""),
      ...(actor ? {} : { maxToolInputElements: ANONYMOUS_MAX_TOOL_INPUT_ELEMENTS }),
    },
  );

  const resolvedIp = publicAgentIp(request.headers);
  const ip = resolvedIp === "unknown" ? null : resolvedIp;
  const userAgent = request.headers.get("user-agent") ?? null;

  for (const tool of tools) {
    const publicReadOnly = isPublicAgentTool(tool.name);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input,
        ...(tool.output ? { outputSchema: z.object({ result: tool.output }) } : {}),
        ...(publicReadOnly
          ? {
              annotations: {
                title: tool.name,
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            }
          : {}),
      },
      async (input: unknown) => {
        const result = await invokeTool(
          tool.name,
          input,
          {
            actor: actor
              ? (actorToAuditString(actor) as `apikey:${string}`)
              : "system:public-agent",
            requestId: randomUUID(),
            ip,
            userAgent,
          },
          actor?.scopes ?? PUBLIC_AGENT_SCOPES,
        );

        if (result.ok) {
          const serializedResult = JSON.parse(JSON.stringify(result.result)) as unknown;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(serializedResult, null, 2),
              },
            ],
            ...(tool.output ? { structuredContent: { result: serializedResult } } : {}),
          };
        }
        // Structured error alongside the human text: a stable machine code +
        // status mirrors the REST surface's problem+json contract, so an MCP
        // client can branch on `code` instead of parsing prose.
        // A tool refusal (409/404 with its own code) keeps its public message;
        // only a 500 is replaced by the generic text (safeInvokeErrorDetail).
        const errorCode = invokeErrorCode(result);
        return {
          content: [
            {
              type: "text",
              text: `[error ${result.status}] ${safeInvokeErrorDetail(result)}`,
            },
          ],
          isError: true,
          structuredContent: {
            error: {
              code: errorCode,
              status: result.status,
              message: safeInvokeErrorDetail(result),
            },
          },
        };
      },
    );
  }

  const resolvedBase = resolvedBrand.url.replace(/\/+$/, "");
  server.registerResource("llms.txt", `${resolvedBase}/llms.txt`, {
    title: "Agent-readable site guide",
    description: "Capabilities, navigation and safe-use guidance for this public site.",
    mimeType: "text/markdown",
  }, safePublicResource("llms.txt", async (uri) => {
    const response = await getLlmsTxt();
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: await response.text() }] };
  }));
  server.registerResource("sitemap", `${resolvedBase}/sitemap.xml`, {
    title: "Public sitemap",
    description: "URLs for public, indexable content.",
    mimeType: "application/xml",
  }, safePublicResource("sitemap", async (uri) => {
    const entries = await sitemap();
    const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.map((entry) => `<url><loc>${entry.url}</loc></url>`).join("")}</urlset>`;
    return { contents: [{ uri: uri.href, mimeType: "application/xml", text: xml }] };
  }));
  server.registerResource("public-trust", `${resolvedBase}/${resolvedBrand.defaultLocale}/about`, {
    title: "Public company, contact and policy information",
    description: "Public trust information. No customer or operational data is included.",
    mimeType: "application/json",
  }, safePublicResource("public-trust", async (uri) => {
    const locale = resolvedBrand.defaultLocale;
    const trustPage = async (slug: "about" | "privacy") => {
      const page = slug === "about"
        ? await findFirstPublishedPageBySlugs(publicPageSourceSlugs("about"))
        : await findPublishedPageBySlug(slug);
      if (page) {
        return {
          slug,
          title: page.title,
          body: page.body,
          metaDescription: page.metaDescription,
          updatedAt: page.updatedAt,
        };
      }
      const fallback = getDefaultLegalContent(slug, locale);
      return fallback
        ? { slug, ...fallback, metaDescription: null, updatedAt: null }
        : null;
    };
    const [about, privacy] = await Promise.all([
      trustPage("about"),
      trustPage("privacy"),
    ]);
    const trust = {
      company: resolvedBrand.company,
      contact: resolvedBrand.contact,
      about,
      privacy,
    };
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(trust, null, 2) }] };
  }));

  return server;
}

async function unknownToolCallRejection(
  request: NextRequest,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  try {
    const body = (await request.clone().json()) as {
      id?: unknown;
      method?: string;
      params?: { name?: unknown };
    };
    if (body.method !== "tools/call") return null;
    // Notifications (no id) never get a response body — the transport answers
    // 202. And batches (array bodies parse with method undefined above) stay
    // the SDK's problem: a batch answer must be a batch, and the anonymous
    // path already rejects batches wholesale before this point.
    if (body.id === undefined || body.id === null) return null;
    const name = body.params?.name;
    if (typeof name !== "string") return null;
    if (listTools().some((tool) => tool.name === name)) return null;
    return Response.json({
      jsonrpc: "2.0",
      id:
        typeof body.id === "string" || typeof body.id === "number"
          ? body.id
          : null,
      error: {
        code: -32602,
        message: `Tool ${name} not found. Call tools/list to see the available tools.`,
      },
    });
  } catch {
    // Malformed bodies stay the transport's problem — this shim only answers
    // the one well-formed case it exists for.
    return null;
  }
}

async function normalizeLegacyArguments(request: NextRequest): Promise<Request> {
  if (request.method !== "POST") return request;
  try {
    const body = await request.clone().json() as { method?: string; params?: { arguments?: unknown } };
    const args = body.params?.arguments;
    if (body.method === "tools/call" && args && typeof args === "object" && "args" in args) {
      body.params!.arguments = (args as { args: unknown }).args;
      return new Request(request.url, { method: request.method, headers: request.headers, body: JSON.stringify(body) });
    }
  } catch {
    // The MCP transport owns malformed-body errors; compatibility parsing is fail-soft.
  }
  return request;
}

/**
 * What every verb passes through before anything else runs.
 *
 * Order is load-bearing: the `mcpPublic` gate answers first, so a shop with the
 * surface turned off returns the same `404` to every caller. Only once the
 * endpoint admits to existing does the `Origin` check get to answer `403` — the
 * reverse order would let a foreign origin tell the two states apart.
 *
 * That makes a turned-off shop *near*-indistinguishable from one that never had
 * the endpoint, and the gap between those two words is worth stating: a verb no
 * handler covers (`PUT`, `PATCH`) still gets the framework's `405`, and the
 * `404` itself carries a JSON body an absent route would not produce. Every
 * verb that reaches a handler here is gated — `OPTIONS` included, which is the
 * whole reason it is exported below.
 */
async function guard(request: NextRequest): Promise<Response | null> {
  const gated = await mcpPublicDisabledResponse(request.nextUrl.pathname);
  if (gated) return gated;
  return await mcpOriginRejection(request.headers.get("origin"), request);
}

async function takeAnonymousRateLimit(
  request: NextRequest,
): Promise<RateLimitResult> {
  return publicAgentPerIpLimiter.check(publicAgentIp(request.headers));
}

function anonymousRateLimitProblem(
  request: NextRequest,
  rate: RateLimitResult,
): Response {
  return problemResponse({
    status: 429,
    title: "Too Many Requests",
    detail: "The anonymous public-agent request limit has been exceeded.",
    instance: request.nextUrl.pathname,
    code: "rate_limit_exceeded",
    resolution: `Retry after ${rate.retryAfterSec} seconds or authenticate with a scoped API key.`,
    headers: {
      ...rateLimitHeaders(rate),
      "Retry-After": String(rate.retryAfterSec),
    },
  });
}

function authAttemptRateLimitProblem(
  request: NextRequest,
  rate: RateLimitResult,
): Response {
  return problemResponse({
    status: 429,
    title: "Too Many Requests",
    detail: "The per-IP authentication-attempt limit has been exceeded.",
    instance: request.nextUrl.pathname,
    code: "authentication_rate_limit_exceeded",
    resolution: `Retry after ${rate.retryAfterSec} seconds.`,
    headers: {
      ...authAttemptRateLimitHeaders(rate),
      "Retry-After": String(rate.retryAfterSec),
    },
  });
}

async function isAnonymousJsonRpcBatch(request: NextRequest): Promise<boolean> {
  if (request.method !== "POST") return false;
  try {
    return Array.isArray(await request.clone().json());
  } catch {
    // Let the MCP transport produce its normal malformed-message response.
    return false;
  }
}

/**
 * Refusing the batch is right; answering with a problem document was not.
 *
 * A caller that sends JSON-RPC expects JSON-RPC back. This endpoint replied
 * `application/problem+json`, which no conformant client can parse as a
 * protocol response — it reads as "the server broke", not "that request was
 * refused". Measured 2026-08-29 against demo.cartwright.app: a batched
 * handshake returns `400 {"type":"https://cartwright.app/problems/…"}`.
 *
 * `-32600 Invalid Request` is the correct code: MCP removed JSON-RPC batching
 * in the 2025-06-18 revision, so "this endpoint does not take batches" is a
 * statement about the request, not an internal failure. The machine-readable
 * code and the resolution move into `error.data`, so anything that consumed
 * them still can.
 *
 * The guard itself is unchanged: one anonymous HTTP request must not fan out
 * into N tool calls that each escape the per-request rate limit.
 */
function anonymousBatchProblem(request: NextRequest): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message:
          "Anonymous MCP requests must contain exactly one JSON-RPC message.",
        data: {
          code: "anonymous_mcp_batch_not_allowed",
          instance: request.nextUrl.pathname,
          resolution:
            "Send each public MCP message as a separate request, or authenticate with a scoped API key.",
        },
      },
    }),
    {
      status: 400,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    },
  );
}

async function serve(request: NextRequest) {
  const hasToken = request.headers.has("authorization");
  const authAttempt = hasToken ? takeAuthAttempt(request.headers) : null;
  const authRate = authAttempt?.rate ?? null;
  if (authRate && !authRate.allowed) {
    return authAttemptRateLimitProblem(request, authRate);
  }

  const auth = authAttempt
    ? authAttempt.settle(await authenticateApiKey(request))
    : null;
  const actor = auth && !("error" in auth) ? auth.actor : null;
  const publicRate = hasToken ? null : await takeAnonymousRateLimit(request);
  if (publicRate && !publicRate.allowed) {
    return anonymousRateLimitProblem(request, publicRate);
  }

  if (auth && "error" in auth) {
    const response = problemResponse({
      status: auth.error.status,
      title: auth.error.status === 401 ? "Unauthorized" : "Forbidden",
      detail: auth.error.body.error,
      instance: request.nextUrl.pathname,
      code: auth.error.status === 401 ? "authentication_required" : "insufficient_scope",
      resolution: "Send a valid Bearer API key with the required scope, or omit Authorization to use public read-only tools.",
      headers:
        auth.error.status === 401
          ? { "WWW-Authenticate": 'Bearer realm="cartwright-mcp"' }
          : undefined,
    });
    return authRate
      ? applyAuthAttemptRateLimitHeaders(response, authRate)
      : response;
  }

  if (!actor && (await isAnonymousJsonRpcBatch(request))) {
    const response = anonymousBatchProblem(request);
    return publicRate ? applyRateLimitHeaders(response, publicRate) : response;
  }

  {
    // Unknown tool → JSON-RPC protocol error (-32602), not a tool RESULT with
    // isError. The SDK's call-tool handler wraps every throw — the not-found
    // throw included — into an execution result, but "this tool does not
    // exist" is a protocol-level condition: clients (and scanners) branch on
    // `error.code`, and an isError text blob gives them nothing structured.
    // Names are checked against the FULL registry, so a real-but-unauthorized
    // tool still flows through to the scope layer's structured error.
    const rejection = await unknownToolCallRejection(request);
    if (rejection) {
      if (authRate) return applyAuthAttemptRateLimitHeaders(rejection, authRate);
      return publicRate ? applyRateLimitHeaders(rejection, publicRate) : rejection;
    }
  }

  const server = await buildMcpServer(actor, request);
  // Stateless mode (sessionIdGenerator: undefined). Hver request er
  // selvstændig: ingen krav om initialize-først, ingen session-tracking.
  // Egner sig perfekt til Next.js serverless-runtime hvor cross-request
  // state alligevel ikke er garanteret. Klienter som Claude Desktop
  // håndterer både stateful og stateless transports.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  const response = await transport.handleRequest(
    withLenientMcpAccept(await normalizeLegacyArguments(request)),
  );
  if (authRate) return applyAuthAttemptRateLimitHeaders(response, authRate);
  return publicRate ? applyRateLimitHeaders(response, publicRate) : response;
}

async function handle(request: NextRequest) {
  const blocked = await guard(request);
  if (blocked) return blocked;
  return serve(request);
}

/**
 * GET uden Authorization-header → returnér menneske-/journalist-venlig
 * intro så folk der klikker linket fra footer ikke får en bar 401.
 * Hvis Authorization ER sat, fortsætter vi til normal MCP-handling.
 */
export async function GET(request: NextRequest) {
  const blocked = await guard(request);
  if (blocked) return blocked;

  const hasAuth = request.headers.has("authorization");
  if (!hasAuth) {
    // Streamable-HTTP conformance: a GET that explicitly asks for
    // `text/event-stream` is a client opening the server-initiated SSE
    // stream. The spec's contract is binary — serve the stream, or answer
    // 405. This stateless endpoint offers no server-push stream, and the
    // human-friendly JSON descriptor below would read as a broken handshake
    // to such a client, so it is reserved for browsers (whose Accept lists
    // text/html) and plain fetches. Parsing is case-insensitive and honours
    // quality values: `text/event-stream;q=0` explicitly DECLINES the stream.
    const acceptEntries = (request.headers.get("accept") ?? "")
      .toLowerCase()
      .split(",")
      .map((entry) => {
        const [type, ...params] = entry.trim().split(";");
        const qParam = params
          .map((p) => p.trim())
          .find((p) => p.startsWith("q="));
        const q = qParam ? Number.parseFloat(qParam.slice(2)) : 1;
        return { type: type.trim(), q: Number.isFinite(q) ? q : 1 };
      });
    const accepts = (type: string) =>
      acceptEntries.some((e) => e.type === type && e.q > 0);
    if (accepts("text/event-stream") && !accepts("text/html")) {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }

    const rate = await takeAnonymousRateLimit(request);
    if (!rate.allowed) return anonymousRateLimitProblem(request, rate);

    const resolvedBrand = await getBrand();
    const resolvedBase = resolvedBrand.url.replace(/\/+$/, "");
    const response = Response.json(
      {
        name: `${resolvedBrand.storeSlug} MCP`,
        version: MCP_SERVER_VERSION,
        protocol: "Model Context Protocol (Streamable HTTP transport)",
        about:
          `Dette endpoint giver AI-klienter anonym, rate-limited læseadgang til ${resolvedBrand.storeName}'s offentlige katalog og sider. ` +
          "Add a scoped Bearer key for private reads or operational actions.",
        anonymousTools: publicAgentTools(listTools()).map((tool) => tool.name),
        publicCatalog: "/api/v1/tools",
        // The server card: same `mcpPublic` gate and same module as this
        // route, so it answers whenever this intro does. It replaced
        // `manifest: "/manifest"` (MCP-INTRO-MANIFEST), a page that answers
        // 307 → 404 on every deploy — see tests/helpers/known-shadowed.ts.
        serverCard: "/.well-known/mcp.json",
        howToConnect: {
          clientConfig: {
            mcpServers: {
              [resolvedBrand.storeSlug]: {
                url: `${resolvedBase}/api/mcp`,
                headers: {
                  Authorization: "Bearer sb_live_...",
                },
              },
            },
          },
          getKey:
            "Create a scoped key in /admin/api-keys; only the site owner can access it.",
        },
        whyMcp:
          "MCP is an open protocol for connecting AI clients to governed tools and public resources.",
        // Engine-only routes (scaffold/engine-only.ts) — omitted rather than
        // advertised to an agent in a scaffold where the CLI removed them.
        // `Boolean(...)`, never `=== true` (#550/#551/#572).
        ...(Boolean(profileCapabilities.engineMarketing)
          ? { liveChangelog: "/changelog" }
          : {}),
      },
      { status: 200 },
    );
    return applyRateLimitHeaders(response, rate);
  }
  return serve(request);
}
export const POST = handle;
export const DELETE = handle;

/**
 * Every method this route answers. RFC 9110 §10.2.1 asks only for a
 * comma-separated list, not a sorted one; the order here matches what Next's
 * own automatic handler produced (it sorts), so the header a caller sees does
 * not change character for character.
 *
 * `HEAD` is in the list and NOT in the exports below on purpose: Next fills it
 * in from `GET` whenever a module exports `GET` and not `HEAD`
 * (`autoImplementMethods`, `methods.HEAD = handlers.GET`). So `HEAD /api/mcp`
 * really does run the gated `GET` handler, and omitting it here would advertise
 * fewer methods than the resource supports. The test derives this value from
 * the module's own exports plus that one framework-implemented verb, so a fifth
 * export cannot land without the string going stale in view.
 */
const ALLOWED_METHODS = "DELETE, GET, HEAD, OPTIONS, POST";

/**
 * `OPTIONS` is the verb Next fills in for you. When a route module exports no
 * handler for it, the framework installs one that answers `204` with an `Allow`
 * header — and that substitute is not this route's code, so it never reaches
 * `guard()`. The effect was that a shop with `mcpPublic` turned off replied
 * `404` to GET/POST/DELETE while still answering
 * `204 Allow: DELETE, GET, HEAD, OPTIONS, POST` to anyone who asked — exactly
 * the tell the 404-before-403 ordering in `guard()` exists to remove, handed
 * out on the one method nobody checks. Exporting the verb puts it behind the
 * same gate.
 *
 * What this does NOT close, stated rather than implied: a method the route
 * handles for nobody — `PUT`, `PATCH` — still gets the framework's `405`, which
 * is its own "something is mounted here" tell. The sibling REST surface
 * (`/api/v1/tools*`, `/.well-known/mcp.json`) was the same shape of gap and is
 * now closed the same way; other flag-gated routes that export no `OPTIONS`
 * still are not.
 *
 * Deliberately NOT a CORS preflight response: the route sends no
 * `Access-Control-Allow-*` headers and must not start, so a browser preflight
 * for `/api/mcp` is still meant to fail. What ships is the same plain HTTP
 * `OPTIONS` answer — same `204`, same `Allow` value — only now gated, plus the
 * two headers below that the framework's substitute never sent.
 *
 * The two headers state what the body cannot: this answer varies with the
 * caller's `Origin`, and with a flag an admin can flip without a redeploy.
 *
 * On the wire only one of them survives, and the reason is local, not a rule of
 * the framework: this project's own `next.config.ts` `headers()` block sets
 * `Cache-Control: no-cache, must-revalidate` on everything outside
 * `_next/static` in production, and Next (on this version) appends a handler's
 * header only when the name is not already set — `vary` is one of the few
 * exempt names, so `Vary: Origin` is added while `no-store` is dropped.
 * (Measured on a production build; the docs describe handler headers as
 * overriding config ones, so do not rely on either direction.) A fork that
 * trims that config rule gets `no-store` through. Both
 * values bar a shared cache from reusing this without revalidating, and the
 * handler states its own the same way `mcpForbiddenOriginResponse()` does,
 * rather than depending on a config file it does not own.
 */
export async function OPTIONS(request: NextRequest) {
  const blocked = await guard(request);
  if (blocked) return blocked;

  return new Response(null, {
    status: 204,
    headers: {
      allow: ALLOWED_METHODS,
      "cache-control": "no-store",
      vary: "Origin",
    },
  });
}

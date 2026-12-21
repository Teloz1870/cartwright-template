import bcrypt from "bcryptjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * AUTH-AUTHORIZE-E2E: the login throttle is unit-tested on its own
 * (tests/unit/login-throttle.test.ts), but nothing pinned that the Credentials
 * provider's `authorize()` in lib/auth.ts actually obeys it. A mutant that
 * ignored the throttle's answer (`if (!throttle.allowed)` → `if (false)`)
 * survived every test (falsifier M8 on #870).
 *
 * The real lib/auth.ts `authorize`, the real throttle and the real limiters run
 * here. NextAuth is a stub that hands back its config, and the account lookup is
 * a mock that returns one account whose password is known, so an attempt past
 * the limit with the RIGHT password shows whether the throttle, and not a wrong
 * password, is what turns it away.
 */

const PASSWORD = "correct-horse";
const EMAIL = "victim@example.com";

const mocks = vi.hoisted(() => ({
  config: null as null | { providers: Array<Record<string, unknown>> },
  findAccountsByEmail: vi.fn(),
}));

vi.mock("@/lib/auth/account-email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/account-email")>()),
  findAccountsByEmail: mocks.findAccountsByEmail,
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/mailer", () => ({ sendMagicLinkEmail: vi.fn() }));
vi.mock("@auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }));
vi.mock("next-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-auth")>()),
  default: (config: { providers: Array<Record<string, unknown>> }) => {
    mocks.config = config;
    return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() };
  },
}));
vi.mock("next-auth/providers/credentials", () => ({
  default: (options: Record<string, unknown>) => ({ id: "credentials", ...options }),
}));

import "@/lib/auth";
import { loginPerEmailLimiter, loginPerIpLimiter } from "@/lib/rate-limit";

const ACCOUNT = {
  id: "user-1",
  email: EMAIL,
  name: "Ada",
  role: "customer",
  passwordHash: bcrypt.hashSync(PASSWORD, 4),
};

function logIn(
  password: string,
  { email = EMAIL, forwardedFor }: { email?: string; forwardedFor?: string } = {},
): Promise<{ id: string } | null> {
  const credentials = mocks.config!.providers.find((p) => p.id === "credentials") as {
    authorize: (c: Record<string, string>, req: Request) => Promise<{ id: string } | null>;
  };
  const headers: Record<string, string> = forwardedFor ? { "x-forwarded-for": forwardedFor } : {};
  return credentials.authorize({ email, password }, new Request("https://shop.test/api/auth", { headers }));
}

beforeEach(() => {
  loginPerEmailLimiter.reset();
  loginPerIpLimiter.reset();
  mocks.findAccountsByEmail.mockReset();
  mocks.findAccountsByEmail.mockResolvedValue([ACCOUNT]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("authorize() obeys the login throttle", () => {
  it("signs in with the right password while the address has attempts left", async () => {
    expect(await logIn(PASSWORD)).toEqual(expect.objectContaining({ id: "user-1", email: EMAIL }));
    expect(mocks.findAccountsByEmail).toHaveBeenCalledTimes(1);
  });

  it("refuses the 6th attempt even with the right password, without looking the account up", async () => {
    for (let i = 0; i < 5; i++) {
      expect(await logIn("wrong-password")).toBeNull();
    }
    expect(mocks.findAccountsByEmail).toHaveBeenCalledTimes(5);

    expect(await logIn(PASSWORD)).toBeNull();
    // Turned away before the database: the lookup count did not move.
    expect(mocks.findAccountsByEmail).toHaveBeenCalledTimes(5);
  });

  it("lets the same right password in again once the address's bucket is refilled", async () => {
    for (let i = 0; i < 5; i++) await logIn("wrong-password");
    expect(await logIn(PASSWORD)).toBeNull();

    loginPerEmailLimiter.reset();
    expect(await logIn(PASSWORD)).toEqual(expect.objectContaining({ id: "user-1" }));
  });
});

// AUTH-THROTTLE-IP-PIN: the tests above send no forwarding header, so the client
// is "unknown" and only the per-email bucket applies; a mutant that dropped the
// per-IP bucket from authorize() would pass them. Here a self-hosted server
// behind a trusted proxy names the client in X-Forwarded-For.
describe("authorize() obeys the per-IP login throttle", () => {
  const CLIENT = "203.0.113.7";

  beforeEach(() => {
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CARTWRIGHT_TRUST_PROXY_IP_HEADERS", "1");
  });

  it("refuses an 11th attempt from one address, even on a fresh account with the right password", async () => {
    // Ten wrong guesses, each against a different account: no per-email bucket empties.
    for (let i = 0; i < 10; i++) {
      expect(await logIn("wrong-password", { email: `guess-${i}@example.com`, forwardedFor: CLIENT })).toBeNull();
    }
    expect(mocks.findAccountsByEmail).toHaveBeenCalledTimes(10);

    // The victim's own bucket is full, so only the address's bucket can turn this away.
    expect(await logIn(PASSWORD, { forwardedFor: CLIENT })).toBeNull();
    expect(mocks.findAccountsByEmail).toHaveBeenCalledTimes(10);
  });

  it("keeps the bucket per address: another client signs in at the same moment", async () => {
    for (let i = 0; i < 10; i++) {
      await logIn("wrong-password", { email: `guess-${i}@example.com`, forwardedFor: CLIENT });
    }
    expect(await logIn(PASSWORD, { forwardedFor: "198.51.100.23" })).toEqual(expect.objectContaining({ id: "user-1" }));
  });
});

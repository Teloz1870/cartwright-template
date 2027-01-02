import { describe, expect, it, vi, beforeEach } from "vitest";
import bcrypt from "bcryptjs";

/**
 * /admin/konto change-password-action + password-styrkevalidering. Mocket
 * requireAdmin + prisma; rigtig bcrypt (få runs, hurtigt nok) for realisme.
 *
 * bcrypt is real at cost 4 instead of the action's 10 (AUTH-BCRYPT-LOOP-LEAK,
 * after GATE-LOAD-FLAKES-1219 in auth-reg1-register-guard.test.tsx). At cost 10
 * every case paid a ~50 ms hash in `beforeEach`, and the happy path three more
 * slow operations in its own body (compare the current password, hash the new
 * one, compare it back: ~200 ms idle), the most of any case in the suite.
 * Under gate load a case that passes vitest's timeout is not stopped and keeps
 * hashing beside the next one (reproduce with `--testTimeout=120` on the
 * cost-10 file: the happy path times out). The cost factor is not what a case
 * here tests, and it stays observable: `hash` records the cost the action
 * asked for, and the happy path pins that it is still 10.
 */

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  prisma: { user: { findUnique: vi.fn(), update: vi.fn() } },
  /** The cost each `bcrypt.hash` call asked for, before it ran at 4. */
  hashRounds: [] as number[],
}));

vi.mock("bcryptjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("bcryptjs")>();
  const hash = (password: string, rounds: number) => {
    mocks.hashRounds.push(rounds);
    return actual.default.hash(password, 4);
  };
  return { ...actual, hash, default: { ...actual.default, hash } };
});

vi.mock("@/lib/admin", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

function fd(obj: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(obj)) f.set(k, v);
  return f;
}

async function load() {
  vi.resetModules();
  return import("@/app/admin/konto/actions");
}

const CURRENT = "correct-current-pw";
const STRONG = "new-strong-password";

describe("changeAdminPassword", () => {
  beforeEach(async () => {
    mocks.requireAdmin.mockReset().mockResolvedValue({ user: { id: "u1" } });
    mocks.hashRounds = [];
    const hash = bcrypt.hashSync(CURRENT, 4);
    mocks.prisma.user.findUnique
      .mockReset()
      .mockResolvedValue({ passwordHash: hash });
    mocks.prisma.user.update.mockReset().mockResolvedValue({});
  });

  it("afviser når nuværende adgangskode er forkert", async () => {
    const { changeAdminPassword } = await load();
    const r = await changeAdminPassword(
      { status: "idle" },
      fd({ current: "wrong", next: STRONG, confirm: STRONG }),
    );
    expect(r.status).toBe("error");
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
  });

  it("afviser svagt nyt password (<12 tegn)", async () => {
    const { changeAdminPassword } = await load();
    const r = await changeAdminPassword(
      { status: "idle" },
      fd({ current: CURRENT, next: "short", confirm: "short" }),
    );
    expect(r.status).toBe("error");
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
  });

  it("afviser når de to nye ikke matcher", async () => {
    const { changeAdminPassword } = await load();
    const r = await changeAdminPassword(
      { status: "idle" },
      fd({ current: CURRENT, next: STRONG, confirm: "different-strong-pw" }),
    );
    expect(r.status).toBe("error");
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
  });

  it("afviser magic-link-konto uden passwordHash", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ passwordHash: null });
    const { changeAdminPassword } = await load();
    const r = await changeAdminPassword(
      { status: "idle" },
      fd({ current: "x", next: STRONG, confirm: STRONG }),
    );
    expect(r.status).toBe("error");
    expect(mocks.prisma.user.update).not.toHaveBeenCalled();
  });

  it("happy path: hasher nyt password + rydder mustChangePassword", async () => {
    const { changeAdminPassword } = await load();
    const r = await changeAdminPassword(
      { status: "idle" },
      fd({ current: CURRENT, next: STRONG, confirm: STRONG }),
    );
    expect(r.status).toBe("success");
    expect(mocks.prisma.user.update).toHaveBeenCalledTimes(1);
    const arg = mocks.prisma.user.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: "u1" });
    expect(arg.data.mustChangePassword).toBe(false);
    expect(await bcrypt.compare(STRONG, arg.data.passwordHash)).toBe(true);
    // Hashed here at cost 4; the action itself still asks for 10.
    expect(mocks.hashRounds).toEqual([10]);
  });
});

describe("validatePasswordStrength", () => {
  it("afviser tom og for kort, accepterer >=12 tegn", async () => {
    const { validatePasswordStrength } = await import("@/lib/auth/password");
    expect(validatePasswordStrength("").ok).toBe(false);
    expect(validatePasswordStrength("short").ok).toBe(false);
    expect(validatePasswordStrength("a-twelve-char").ok).toBe(true);
  });
});

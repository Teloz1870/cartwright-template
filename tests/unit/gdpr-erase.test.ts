import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Soft-erasure (B2) — verificér at anonymizeCustomer anonymiserer PII, BEHOLDER
 * finansielle felter (sætter dem ikke), sletter leads/ACP, tilbagekalder keys
 * og markerer request done. Mocket prisma — INGEN rigtig DB, ingen rigtig data.
 */

const mocks = vi.hoisted(() => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    dataErasureRequest: { create: vi.fn(), update: vi.fn() },
    order: { updateMany: vi.fn() },
    productReview: { updateMany: vi.fn() },
    lead: { deleteMany: vi.fn() },
    acpCheckoutSession: { deleteMany: vi.fn() },
    apiKey: { updateMany: vi.fn() },
    auditLog: { updateMany: vi.fn(), create: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: mocks.prisma }));

function resetAll() {
  vi.resetModules();
  for (const m of Object.values(mocks.prisma)) {
    for (const fn of Object.values(m)) fn.mockReset();
  }
  mocks.prisma.order.updateMany.mockResolvedValue({ count: 2 });
  mocks.prisma.productReview.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.lead.deleteMany.mockResolvedValue({ count: 1 });
  mocks.prisma.acpCheckoutSession.deleteMany.mockResolvedValue({ count: 0 });
  mocks.prisma.apiKey.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.auditLog.updateMany.mockResolvedValue({ count: 3 });
  mocks.prisma.auditLog.create.mockResolvedValue({});
  mocks.prisma.dataErasureRequest.create.mockResolvedValue({ id: "req1" });
  mocks.prisma.dataErasureRequest.update.mockResolvedValue({});
  mocks.prisma.user.update.mockResolvedValue({});
}

describe("anonymizeCustomer", () => {
  beforeEach(resetAll);

  it("fejler for ukendt bruger", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue(null);
    const { anonymizeCustomer } = await import("@/lib/gdpr/erase");
    const r = await anonymizeCustomer("nope", "user:admin");
    expect(r.ok).toBe(false);
  });

  it("anonymiserer PII, beholder finansielle felter, sletter leads", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "u1", email: "a@b.dk" });
    const { anonymizeCustomer } = await import("@/lib/gdpr/erase");
    const r = await anonymizeCustomer("u1", "user:admin");

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.summary.ordersAnonymized).toBe(2);
      expect(r.summary.leadsDeleted).toBe(1);
      expect(r.summary.apiKeysRevoked).toBe(1);
    }

    // Ordre-update: PII redacted, men INGEN finansielle felter sat.
    const orderData = mocks.prisma.order.updateMany.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(orderData.shippingName).toBe("[redacted]");
    expect(String(orderData.email)).toContain("@anonymized.invalid");
    expect(orderData.totalDkk).toBeUndefined();
    expect(orderData.stripePaymentIntentId).toBeUndefined();

    // User-update: passwordHash nulles, email hashes.
    const userData = mocks.prisma.user.update.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(userData.passwordHash).toBeNull();
    expect(String(userData.email)).toContain("@anonymized.invalid");

    // Leads slettes, request markeres done.
    expect(mocks.prisma.lead.deleteMany).toHaveBeenCalled();
    const reqUpdate = mocks.prisma.dataErasureRequest.update.mock.calls[0][0] as {
      data: { status: string };
    };
    expect(reqUpdate.data.status).toBe("done");
  });
});

/**
 * DRØM101-a: the log of an erasure must not name the person it erased. Every
 * value the erasure WRITES (request row, audit row, the console line of a failed
 * audit write) and every value it RETURNS is checked for the plaintext address,
 * in any case. `where` filters are reads, so they may carry it.
 */
describe("anonymizeCustomer keeps no plaintext address (DRØM101-a)", () => {
  beforeEach(resetAll);

  const EMAIL = "Kunde.Navn+tag@Example.dk";

  function writes(): unknown[] {
    const out: unknown[] = [];
    for (const m of Object.values(mocks.prisma)) {
      for (const fn of Object.values(m)) {
        for (const call of fn.mock.calls) {
          const arg = call[0] as { data?: unknown } | undefined;
          if (arg && typeof arg === "object" && "data" in arg) out.push(arg.data);
        }
      }
    }
    return out;
  }

  function expectNoPlaintext(value: unknown) {
    const text = JSON.stringify(value).toLowerCase();
    expect(text).not.toContain(EMAIL.toLowerCase());
    // The local part alone also names the person.
    expect(text).not.toContain("kunde.navn");
  }

  it("success: the request row and the audit snapshot carry the same hash as the anonymised rows", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "u1", email: EMAIL });
    const { anonymizeCustomer } = await import("@/lib/gdpr/erase");
    const r = await anonymizeCustomer("u1", "user:admin");

    expect(r.ok).toBe(true);
    expectNoPlaintext(r);
    expectNoPlaintext(writes());

    const orderHash = String(mocks.prisma.order.updateMany.mock.calls[0][0].data.email);
    expect(orderHash).toMatch(/^erased-[0-9a-f]{16}@anonymized\.invalid$/);
    const reqData = mocks.prisma.dataErasureRequest.create.mock.calls[0][0].data as {
      email: string;
    };
    expect(reqData.email).toBe(orderHash);
    const auditData = mocks.prisma.auditLog.create.mock.calls[0][0].data as {
      beforeJson: string;
      ok: boolean;
    };
    expect(auditData.ok).toBe(true);
    expect(JSON.parse(auditData.beforeJson)).toEqual({ email: orderHash });
  });

  it("failure: an error that quotes the address is scrubbed in the request row, the audit row and the result", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "u1", email: EMAIL });
    // A database error that renders the failed query and quotes the address
    // twice, in two spellings: every occurrence must go, not only the first.
    mocks.prisma.order.updateMany.mockRejectedValue(
      new Error(
        `Invalid \`prisma.order.updateMany()\` invocation: where: { email: "${EMAIL.toUpperCase()}" } (input: ${EMAIL.toLowerCase()})`,
      ),
    );
    const { anonymizeCustomer } = await import("@/lib/gdpr/erase");
    const r = await anonymizeCustomer("u1", "user:admin");

    expect(r.ok).toBe(false);
    expectNoPlaintext(r);
    expectNoPlaintext(writes());

    const hash = (mocks.prisma.dataErasureRequest.create.mock.calls[0][0].data as { email: string })
      .email;
    if (!r.ok) expect(r.error).toContain(hash);
    const auditData = mocks.prisma.auditLog.create.mock.calls[0][0].data as {
      ok: boolean;
      errorMsg: string;
    };
    expect(auditData.ok).toBe(false);
    expect(auditData.errorMsg).toContain(hash);
    const failed = mocks.prisma.dataErasureRequest.update.mock.calls[0][0].data as {
      status: string;
      errorMsg: string;
    };
    expect(failed.status).toBe("failed");
    expect(failed.errorMsg).toContain(hash);
  });

  it("a failed audit write logs an entry without the address", async () => {
    mocks.prisma.user.findUnique.mockResolvedValue({ id: "u1", email: EMAIL });
    mocks.prisma.auditLog.create.mockRejectedValue(new Error("db down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { anonymizeCustomer } = await import("@/lib/gdpr/erase");
      const r = await anonymizeCustomer("u1", "user:admin");
      expect(r.ok).toBe(true);
      expect(log).toHaveBeenCalled();
      expectNoPlaintext(log.mock.calls.map((c) => c.map((x) => (x instanceof Error ? x.message : x))));
    } finally {
      log.mockRestore();
    }
  });
});

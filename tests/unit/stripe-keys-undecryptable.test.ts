import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// STRIPE-DECRYPT-FALLBACK: a Stripe key stored in the database that cannot be
// decrypted (AUTH_SECRET rotated, damaged ciphertext) must never be replaced
// by the env key of the same name. That key may belong to another account, or
// be a test key where the saved one was live. Env only fills a field the
// database leaves empty.

const { findUnique, decryptSecret } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  decryptSecret: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ prisma: { integrationSettings: { findUnique } } }));
vi.mock("@/lib/secret-encryption", () => ({ decryptSecret }));

const stored = {
  stripeSecretKey: "enc-s",
  stripePublishableKey: "enc-p",
  stripeWebhookSecret: "enc-w",
};

/** decryptSecret fails for exactly the given ciphertexts. */
function failFor(...bad: string[]) {
  decryptSecret.mockImplementation((value: string) =>
    bad.includes(value) ? null : `plain-${value}`,
  );
}

async function freshStripe() {
  vi.resetModules();
  return import("@/lib/stripe");
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  findUnique.mockReset();
  decryptSecret.mockReset();
  failFor();
  vi.stubEnv("STRIPE_SECRET_KEY", "env-sk");
  vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "env-pk");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "env-wh");
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  vi.unstubAllEnvs();
});

describe("a stored Stripe key that cannot be decrypted never falls back to env", () => {
  it("an undecryptable stored secret key is unavailable, with env keys set", async () => {
    findUnique.mockResolvedValue(stored);
    failFor("enc-s");
    const { getStripeKeys, getStripeMode, getStripeClient } = await freshStripe();
    expect(await getStripeMode()).toBe("unavailable");
    expect(await getStripeKeys()).toBeNull();
    expect(await getStripeClient()).toBeNull();
  });

  it("an undecryptable stored webhook secret alone is unavailable", async () => {
    findUnique.mockResolvedValue(stored);
    failFor("enc-w");
    const { getStripeKeys, getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("unavailable");
    expect(await getStripeKeys()).toBeNull();
  });

  it("an undecryptable stored publishable key alone is unavailable", async () => {
    findUnique.mockResolvedValue(stored);
    failFor("enc-p");
    const { getStripeKeys, getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("unavailable");
    expect(await getStripeKeys()).toBeNull();
  });

  it("a row that stores only the secret key, undecryptable, does not borrow env for it", async () => {
    findUnique.mockResolvedValue({
      stripeSecretKey: "enc-s",
      stripePublishableKey: null,
      stripeWebhookSecret: null,
    });
    failFor("enc-s");
    const { getStripeKeys, getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("unavailable");
    expect(await getStripeKeys()).toBeNull();
  });

  it("logs which field failed, never the value or the ciphertext", async () => {
    findUnique.mockResolvedValue(stored);
    failFor("enc-w");
    const { getStripeMode } = await freshStripe();
    await getStripeMode();
    const lines: string[] = errorSpy.mock.calls.map((call: unknown[]) => call.map(String).join(" "));
    const line = lines.find((l: string) => l.includes("[stripe]"));
    expect(line).toBeDefined();
    expect(line).toContain("stripeWebhookSecret");
    expect(line).not.toContain("stripeSecretKey");
    expect(line).not.toContain("enc-");
    expect(line).not.toContain("env-");
    expect(line).not.toContain("plain-");
  });

  it("the unavailable answer is not cached: the next call reads again and can recover", async () => {
    findUnique.mockResolvedValue(stored);
    failFor("enc-s");
    const { getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("unavailable");
    failFor();
    expect(await getStripeMode()).toBe("stripe");
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});

describe("what does not change", () => {
  it("nothing stored and env keys set is stripe with the env keys", async () => {
    findUnique.mockResolvedValue(null);
    const { getStripeKeys, getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("stripe");
    expect(await getStripeKeys()).toEqual({
      secretKey: "env-sk",
      publishableKey: "env-pk",
      webhookSecret: "env-wh",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("a field the row does not store still comes from env", async () => {
    findUnique.mockResolvedValue({
      stripeSecretKey: "enc-s",
      stripePublishableKey: null,
      stripeWebhookSecret: "",
    });
    const { getStripeKeys, getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("stripe");
    expect(await getStripeKeys()).toEqual({
      secretKey: "plain-enc-s",
      publishableKey: "env-pk",
      webhookSecret: "env-wh",
    });
  });

  it("all three stored and decryptable gives the stored keys, not env", async () => {
    findUnique.mockResolvedValue(stored);
    const { getStripeKeys, getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("stripe");
    expect(await getStripeKeys()).toEqual({
      secretKey: "plain-enc-s",
      publishableKey: "plain-enc-p",
      webhookSecret: "plain-enc-w",
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("a database that cannot be read still uses the env keys", async () => {
    findUnique.mockRejectedValue(new Error("connection refused"));
    const { getStripeMode } = await freshStripe();
    expect(await getStripeMode()).toBe("stripe");
  });
});

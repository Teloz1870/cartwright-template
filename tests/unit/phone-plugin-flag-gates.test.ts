import { beforeEach, describe, expect, it, vi } from "vitest";

// PHONE-ADMIN-HONEST (security part): the phone plugin's token route, its
// admin API and its admin page answer only with the plugin's flag
// `phoneWidget` on — the same gate the webhook got in DRØM26-b (#815). The
// admin API keeps its session check, and that check runs before the flag.

const state = vi.hoisted(() => ({
  features: { phoneWidget: true as boolean },
  session: true as boolean,
}));

vi.mock("@/lib/brand", () => ({ getFeatures: async () => state.features }));
vi.mock("@/lib/admin", () => ({
  requireAdminApi: async () =>
    state.session
      ? { user: { id: "admin", role: "admin" } }
      : Response.json({ error: "Unauthorized" }, { status: 401 }),
  requireAdmin: async () => {
    if (!state.session) throw new Error("NEXT_REDIRECT /account/login");
    return { user: { id: "admin", role: "admin" } };
  },
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
}));
// The dashboard is a client component; the page test only needs to know it
// was the thing rendered.
vi.mock("@/plugins/phone-widget/admin/TelefonDashboard", () => ({
  default: function PhoneDashboard() {
    return null;
  },
}));

import { POST as tokenPost } from "@/plugins/phone-widget/api/token";
import { GET as adminGet, POST as adminPost } from "@/plugins/phone-widget/api/admin";
import TelefonAdminPage from "@/plugins/phone-widget/admin/TelefonAdminPage";

function ivrRequest() {
  return new Request("https://shop.example.com/api/admin/phone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ivrText: "Hello" }),
  });
}

beforeEach(() => {
  state.features.phoneWidget = true;
  state.session = true;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("POST /api/phone/token", () => {
  it("answers 404 with the phoneWidget flag off", async () => {
    state.features.phoneWidget = false;
    const res = await tokenPost();
    expect(res.status).toBe(404);
    expect(await res.json()).not.toHaveProperty("token");
  });

  it("answers 200 with a token with the flag on", async () => {
    const res = await tokenPost();
    expect(res.status).toBe(200);
    expect((await res.json()).token).toMatch(/^phone_inc_mock_/);
  });
});

describe("/api/admin/phone", () => {
  it("GET and POST answer 404 with the flag off, for an admin", async () => {
    state.features.phoneWidget = false;
    expect((await adminGet(new Request("https://shop.example.com/api/admin/phone"))).status).toBe(404);
    expect((await adminPost(ivrRequest())).status).toBe(404);
  });

  it("GET and POST answer 200 with the flag on, for an admin", async () => {
    const get = await adminGet(new Request("https://shop.example.com/api/admin/phone"));
    expect(get.status).toBe(200);
    expect((await get.json()).calls[0].time).toBe("10 minutes ago");
    expect((await adminPost(ivrRequest())).status).toBe(200);
  });

  it("answers 401 without a session, with the flag on and with it off", async () => {
    state.session = false;
    for (const on of [true, false]) {
      state.features.phoneWidget = on;
      expect((await adminGet(new Request("https://shop.example.com/api/admin/phone"))).status).toBe(401);
      expect((await adminPost(ivrRequest())).status).toBe(401);
    }
  });
});

describe("/admin/telefon page", () => {
  it("is a 404 with the flag off", async () => {
    state.features.phoneWidget = false;
    await expect(TelefonAdminPage()).rejects.toThrow("404");
  });

  it("renders the dashboard with the flag on", async () => {
    const el = await TelefonAdminPage();
    expect((el.type as { name?: string }).name).toBe("PhoneDashboard");
  });

  it("asks for the admin session before it reads the flag", async () => {
    state.session = false;
    state.features.phoneWidget = false;
    await expect(TelefonAdminPage()).rejects.toThrow("NEXT_REDIRECT");
  });
});

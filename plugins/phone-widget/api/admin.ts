import { NextResponse } from "next/server";
import { requireAdminApi } from "@/lib/admin";
import { getFeatures } from "@/lib/brand";

/**
 * /api/admin/phone — the telephony page's API. Admin-only, and only with the
 * plugin's flag on: with `phoneWidget` off it answers 404, as if it were not
 * mounted (the same gate as the webhook, plugins/phone-widget/api/webhook.ts).
 * The admin check runs first, so a caller without a session learns nothing
 * about the flag.
 */
async function guardPhoneAdmin(): Promise<Response | null> {
  const guard = await requireAdminApi();
  if (guard instanceof Response) return guard;
  if (!(await getFeatures()).phoneWidget) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return null;
}

export async function POST(req: Request) {
  // Admin-only. Mock today, but mounted at /api/admin/phone — guard it for
  // consistency so it can't drift into an unauthenticated route (parity audit #1).
  const denied = await guardPhoneAdmin();
  if (denied) return denied;

  try {
    const { ivrText } = await req.json();

    // Here we would sync with the Phone.inc API using the keys
    // from IntegrationSettings (phoneIncWorkspaceId, phoneIncApiKey).
    // For now we just mock the success response.

    // The length only: the IVR text is the merchant's own copy and can name
    // staff or phone numbers, which do not belong in the server log.
    const length = typeof ivrText === "string" ? ivrText.length : 0;
    console.log(`Mock syncing IVR to Phone.inc (${length} characters)`);

    return NextResponse.json({ ok: true, message: "IVR updated" });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}

export async function GET(_req: Request) {
  // Admin-only — same guard as POST.
  const denied = await guardPhoneAdmin();
  if (denied) return denied;

  try {
    // Mock fetching calls
    return NextResponse.json({
      calls: [
        { id: 1, from: "+45 20 30 40 50", status: "missed", duration: "0:00", time: "10 minutes ago" },
      ]
    });
  } catch (error: unknown) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unknown error" }, { status: 500 });
  }
}

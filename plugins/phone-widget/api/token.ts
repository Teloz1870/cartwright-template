import { NextResponse } from "next/server";
import { getFeatures } from "@/lib/brand";

/**
 * POST /api/phone/token — a placeholder WebRTC client token for the widget.
 *
 *   flag `phoneWidget` off → 404, as if the route were not mounted (the same
 *   gate as the webhook, plugins/phone-widget/api/webhook.ts).
 *
 * Nothing in the engine calls this route yet and the token is a random mock;
 * it stays mounted for the widget's planned WebRTC path.
 */
export async function POST() {
  if (!(await getFeatures()).phoneWidget) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  try {
    // In a real implementation, this would:
    // 1. Authenticate the current session/user.
    // 2. Call the Phone.inc server-side API with Cartwright API keys.
    // 3. Receive a temporary client token (e.g., JWT).
    // 4. Return it securely to the frontend for WebRTC initialization.
    //
    // NOTE: Blocked by Phone.inc documentation which currently only covers REST API 
    // and lacks details on frontend WebRTC token generation.
    const mockToken = `phone_inc_mock_${Math.random().toString(36).substring(7)}`;

    return NextResponse.json({
      success: true,
      token: mockToken,
      expires_in: 3600,
    });
  } catch (error) {
    // The error's name only: a provider error can carry the request it failed on.
    const kind = error instanceof Error ? error.name : typeof error;
    console.error(`Failed to generate Phone.inc token: ${kind}`);
    return NextResponse.json(
      { error: "Failed to generate token" },
      { status: 500 }
    );
  }
}

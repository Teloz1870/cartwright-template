"use server";

import { headers } from "next/headers";
import { getTranslations } from "next-intl/server";
import { forgotPasswordSchema } from "@/lib/validation";
import { schedulePasswordReset } from "@/lib/auth/password-reset";
import {
  passwordResetPerEmailLimiter,
  passwordResetPerIpLimiter,
} from "@/lib/rate-limit";
import { trustedClientIp } from "@/lib/trusted-client-ip";

export type ForgotState = {
  status: "idle" | "sent" | "error";
  message?: string;
};

export async function requestPasswordResetAction(
  _prev: ForgotState,
  formData: FormData,
): Promise<ForgotState> {
  const t = await getTranslations("Account");
  // Uniform svar uanset om kontoen findes (no-enumeration).
  const sentMessage = t("forgotActions_sentMessage");

  const parsed = forgotPasswordSchema.safeParse({
    email: formData.get("email"),
  });
  if (!parsed.success) {
    return {
      status: "error",
      message: parsed.error.issues[0]?.message ?? t("forgotActions_invalidEmail"),
    };
  }
  const email = parsed.data.email.toLowerCase();

  const ip = trustedClientIp(await headers());

  // Rate-limit per IP + per email. A throttled request STILL gets the same
  // uniform answer (reveals nothing) — only the mail is skipped. The IP key is
  // trustedClientIp, so a client cannot pick its own bucket with an
  // x-forwarded-for header. The IP bucket is checked FIRST: a client whose IP
  // bucket is empty must not keep using up other addresses' per-email buckets.
  //
  // AUDIT-0691-RESET-UNKNOWN: an unidentified client ("unknown" — self-hosted
  // without CARTWRIGHT_TRUST_PROXY_IP_HEADERS, every visitor) gets the
  // per-email bucket alone. One shared "unknown" bucket meant that after ten
  // resets an hour from anyone, NO customer got a reset mail while the page
  // still said "sent". Same rule as password login and magic link.
  const allowed =
    (ip === "unknown" || passwordResetPerIpLimiter.check(ip).allowed) &&
    passwordResetPerEmailLimiter.check(email).allowed;

  if (allowed) {
    // After the response (AUTH-FORGOT-TIMING): the lookup, the token and the
    // mail run once the answer is sent, so a known and an unknown address are
    // answered after the same work. Errors are logged there, never shown here.
    // The address goes on as typed, not lowercased: which of several accounts
    // that differ only in case it means depends on the spelling
    // (REG-EMAIL-CASE-b, accountForAddress). The limiter keys above stay
    // lowercased, so one address is one budget whatever its case.
    schedulePasswordReset(parsed.data.email);
  }

  return { status: "sent", message: sentMessage };
}

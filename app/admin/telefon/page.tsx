/**
 * Route mount (cartwright-plugin-v1) — thin page mount for the phone-widget
 * plugin. The implementation lives in the plugin's self-contained module
 * (TelefonAdminPage: admin + flag gate, then the client dashboard); this file
 * only fixes the URL (`/admin/telefon`).
 * Segment config stays literal here for Next's static analysis.
 */
export const dynamic = "force-dynamic";

export { default } from "@/plugins/phone-widget/admin/TelefonAdminPage";

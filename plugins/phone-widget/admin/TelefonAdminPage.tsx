import { notFound } from "next/navigation";

import { requireAdmin } from "@/lib/admin";
import { getFeatures } from "@/lib/brand";
import PhoneDashboard from "./TelefonDashboard";

/**
 * /admin/telefon — server entry for the telephony page. Admin-only, and a 404
 * with the plugin's flag `phoneWidget` off (the flag read the plugin's API
 * routes use), so the page is not reachable by URL once the sidebar hides it.
 * The dashboard itself is the client component next to this file.
 */
export default async function TelefonAdminPage() {
  await requireAdmin();
  if (!(await getFeatures()).phoneWidget) notFound();
  return <PhoneDashboard />;
}

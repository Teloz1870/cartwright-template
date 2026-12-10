import { ARD_CATALOG_ALLOWED_METHODS, ardCatalogResponse } from "@/lib/ard-catalog";
import { getBrand } from "@/lib/brand";
import {
  mcpPublicDisabledResponse,
  mcpPublicOptionsResponse,
} from "@/lib/tools/public-gate";

// /.well-known/ard.json — the store's Agentic Resource Discovery catalog at
// the address ARD v0.91 §5.1 names. Built in lib/ard-catalog.ts, the same
// document /.well-known/ai-catalog.json (the v0.9 predecessor) serves, and
// gated with the rest of the public agent surface.
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const gated = await mcpPublicDisabledResponse("/.well-known/ard.json");
  if (gated) return gated;
  return ardCatalogResponse(await getBrand());
}

export async function OPTIONS(): Promise<Response> {
  const gated = await mcpPublicDisabledResponse("/.well-known/ard.json");
  if (gated) return gated;
  return mcpPublicOptionsResponse(ARD_CATALOG_ALLOWED_METHODS);
}

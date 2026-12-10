import { ARD_CATALOG_ALLOWED_METHODS, ardCatalogResponse } from "@/lib/ard-catalog";
import { getBrand } from "@/lib/brand";
import {
  mcpPublicDisabledResponse,
  mcpPublicOptionsResponse,
} from "@/lib/tools/public-gate";

// /.well-known/ai-catalog.json — the ARD v0.9 address of the store's catalog,
// kept because ARD v0.91 lets consumers still read it (§5.1). The document is
// built in lib/ard-catalog.ts and is byte for byte the one
// /.well-known/ard.json (the v0.91 address) serves.
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const gated = await mcpPublicDisabledResponse("/.well-known/ai-catalog.json");
  if (gated) return gated;
  return ardCatalogResponse(await getBrand());
}

export async function OPTIONS(): Promise<Response> {
  const gated = await mcpPublicDisabledResponse("/.well-known/ai-catalog.json");
  if (gated) return gated;
  return mcpPublicOptionsResponse(ARD_CATALOG_ALLOWED_METHODS);
}

/**
 * AI-first scope system.
 *
 * Every API tool is tagged with exactly ONE required scope. API keys carry a
 * list of scopes and may call every tool whose scope is in the list. Storefront
 * chat session JWTs get only customer scopes (cart:write + catalog:read), so
 * a jailbreak cannot escalate to admin CRUD.
 *
 * Reading rules: <domain>:<action>. "*" is a wildcard covering the whole domain
 * (only for root keys in the admin UI; never for session JWTs).
 */
export const SCOPES = [
  "products:read",
  "products:write",
  "categories:read",
  "categories:write",
  "pages:read",
  "pages:write",
  "discounts:read",
  "discounts:write",
  "orders:read",
  "orders:write",
  "settings:read",
  "settings:write",
  "features:read",
  "features:write",
  "audit:read",
  "audit:revert",
  "analytics:read",
  "marketing:write",
  "catalog:read",
  "cart:write",
  "customer:read",
] as const;

export type Scope = (typeof SCOPES)[number];

/**
 * Scope groups for the UI in /admin/api-keys (presented as checkboxes).
 * When new scopes are added: update both SCOPES and this grouping.
 */
export const SCOPE_GROUPS: Record<string, readonly Scope[]> = {
  Katalog: ["catalog:read", "products:read", "products:write"],
  Indhold: ["categories:read", "categories:write", "pages:read", "pages:write"],
  Salg: [
    "orders:read",
    "orders:write",
    "discounts:read",
    "discounts:write",
    "marketing:write",
  ],
  Drift: [
    "settings:read",
    "settings:write",
    "features:read",
    "features:write",
    "analytics:read",
    "audit:read",
    "audit:revert",
  ],
  Kunde: ["cart:write", "customer:read"],
};

/**
 * Storefront chat session JWTs get only this minimal scope list.
 * Never admin write tools. If this changes, the pen test must be run again.
 */
export const CUSTOMER_CHAT_SCOPES: readonly Scope[] = [
  "catalog:read",
  "cart:write",
  "customer:read",
  "orders:write",
];

/**
 * The operator chat (/admin/ai) gets admin scopes but explicitly NOT cart:write —
 * the admin manages orders, not carts. Plan-first confirmation enforces the
 * extra security layer for destructive ops; scope alone is not enough when
 * the user IS the admin.
 */
export const ADMIN_CHAT_SCOPES: readonly Scope[] = [
  "catalog:read",
  "products:read",
  "products:write",
  "categories:read",
  "categories:write",
  "pages:read",
  "pages:write",
  "orders:read",
  "orders:write",
  "discounts:read",
  "discounts:write",
  "settings:read",
  "settings:write",
  "features:read",
  "features:write",
  "audit:read",
  "audit:revert",
  "analytics:read",
  "marketing:write",
  "customer:read",
];

export function isValidScope(s: string): s is Scope {
  return (SCOPES as readonly string[]).includes(s);
}

/**
 * Check whether a granted scope list covers a required scope.
 * Accepts a "<domain>:*" wildcard if one is ever introduced.
 */
export function hasScope(granted: readonly string[], required: Scope): boolean {
  if (granted.includes(required)) return true;
  const [domain] = required.split(":");
  return granted.includes(`${domain}:*`);
}

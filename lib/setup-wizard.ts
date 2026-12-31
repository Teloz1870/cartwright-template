import "server-only";

import { prisma } from "@/lib/db";
import { brandingCreateDefaults } from "@/lib/branding-defaults";

/**
 * Task D: setup-wizard-gating helper.
 *
 * Wizard skal kun køre på en frisk fork — eksisterende deploys (som solbrillen.dk
 * selv) skal ikke pludselig blive blokeret når denne kode rulles ud. Vi
 * kombinerer derfor flag + data-detect:
 *
 *   shouldShowSetupWizard = !setupComplete AND no products exist
 *
 * Det betyder:
 * - Fresh fork: setupComplete=false + 0 produkter → wizard kicker
 * - Eksisterende deploy: setupComplete=false MEN N produkter → ikke wizard
 *   (admin kan stadig manuelt visit /admin/setup hvis de vil)
 * - Efter wizard-completion: setupComplete=true → wizard skippes for evigt
 *
 * `app/[locale]/layout.tsx` calls this on every storefront page view, so a
 * completed shop paid one `brandingSettings` read per view for an answer that
 * no longer changes. An OBSERVED `setupComplete === true` (read here, or
 * written by `markSetupComplete`) is therefore remembered for
 * SETUP_COMPLETE_TTL_MS. Only true is remembered: the false branch, and the
 * product count after it, read the database on every call exactly as before,
 * so a fresh fork can never skip the wizard on a cached answer. A read that
 * throws remembers nothing and still rejects (callers decide: the storefront
 * layout and first-run catch to false, the admin layout lets it throw). The TTL
 * rather than a process-long latch bounds the one stale case: a database
 * restored to `setupComplete = false` is seen within a minute.
 */
export async function shouldShowSetupWizard(): Promise<boolean> {
  if (setupCompleteRemembered()) return false;
  const settings = await prisma.brandingSettings.findUnique({
    where: { id: 1 },
    select: { setupComplete: true },
  });
  if (settings?.setupComplete) {
    rememberSetupComplete();
    return false;
  }
  const productCount = await prisma.product.count();
  return productCount === 0;
}

export const SETUP_COMPLETE_TTL_MS = 60_000;

// The remembered `true` lives on globalThis under a registered symbol, not in a
// module-level `let`: a production build evaluates this module more than once in
// one process (the SSR, route-handler and server-action chunks each hold a copy —
// see the note in lib/trusted-client-ip.ts), and markSetupComplete runs in the
// server-action copy while the storefront layout reads in another. It is keyed
// by the Prisma client, i.e. by the database that answered: a process that holds
// two clients (a test that swaps the mock, a script with two databases) never
// reads one database's answer for the other. Copies share an answer only when
// they share the client: lib/db.ts keeps its client on globalThis outside
// production only, so in a production build a copy with its own client keeps its
// own answer — one extra read per copy per minute, never a wrong one. Built lazily on first use — no
// module-scope construction (AGENTS.md).
const SETUP_COMPLETE_SEEN = Symbol.for("cartwright.setupCompleteSeen");

function seenStore(): WeakMap<object, number> {
  const g = globalThis as unknown as Record<symbol, WeakMap<object, number> | undefined>;
  let store = g[SETUP_COMPLETE_SEEN];
  if (!store) {
    store = new WeakMap();
    g[SETUP_COMPLETE_SEEN] = store;
  }
  return store;
}

// Age is measured on the monotonic clock (performance.now), not the wall clock:
// an NTP step backwards would otherwise stretch the TTL past 60 s of real time,
// and an answer that had expired would come back once the wall clock caught up
// with it, after the database had already been read as false.
function setupCompleteRemembered(): boolean {
  const seenAt = seenStore().get(prisma);
  if (seenAt === undefined) return false;
  return performance.now() - seenAt < SETUP_COMPLETE_TTL_MS;
}

function rememberSetupComplete(): void {
  seenStore().set(prisma, performance.now());
}

/**
 * Drop the remembered `setupComplete === true` for this database, so the next
 * shouldShowSetupWizard() reads it again. For anything that sets the column
 * back to false in-process, and for tests that reuse one Prisma mock.
 */
export function forgetSetupComplete(): void {
  seenStore().delete(prisma);
}

/**
 * Whitelist af paths der ALDRIG redirectes til /admin/setup, selv hvis wizard
 * skal vises. /admin/integrations er kritisk: en power-user (især under setup)
 * skal kunne nå keys-siden direkte uden at wizard fanger dem. /admin/setup
 * + setup-actions er selvsagt undtaget for ikke at lave evig redirect.
 *
 * /admin/konto MÅ også whitelistes her: på en frisk fork er BÅDE
 * mustChangePassword OG shouldShowSetupWizard sande. Password-gaten i
 * app/admin/layout.tsx tvinger /admin/konto, men setup-gaten kører FØRST og
 * ville ellers bounce konto → /admin/setup → (password-gate) → konto → evig
 * loop (ERR_TOO_MANY_REDIRECTS på første login). Whitelisting her bryder
 * loopen så ejeren kan nå password-skiftet. Se setup-wizard.test.ts.
 *
 * /admin/indstillinger + /admin/designs: first-run-canvas'ets "Browse all
 * designs"-CTA peger på /admin/designs, som server-redirecter til
 * /admin/indstillinger?tab=designs (Udseende-hub). Begge SKAL whitelistes —
 * ellers fanger setup-gaten /admin/designs (og bagefter /admin/indstillinger)
 * og bouncer ejeren til /admin/setup i stedet for designs-galleriet. At udforske
 * designs er en legitim del af setup, så hub'en er reachable her.
 */
const SETUP_PATH_WHITELIST = [
  "/admin/setup",
  "/admin/integrations",
  "/admin/konto",
  "/admin/indstillinger",
  "/admin/designs",
];

export function isSetupWhitelistedPath(pathname: string): boolean {
  return SETUP_PATH_WHITELIST.some(
    (allowed) => pathname === allowed || pathname.startsWith(`${allowed}/`),
  );
}

/**
 * The page a forced password change sends the admin to, which must therefore
 * not be forced itself — or the redirect loops. Both `/admin/konto` and
 * `/admin/konto/`: with `brand.urls.trailingSlash` on, Next routes both forms to
 * the page and the proxy never slash-redirects `/admin` (URL2), so the admin can
 * arrive at either, and an exact match on the bare path would force the change
 * on the very page that makes it — a redirect to itself, forever.
 */
export function isPasswordChangePath(pathname: string): boolean {
  return pathname === "/admin/konto" || pathname === "/admin/konto/";
}

export async function markSetupComplete(): Promise<void> {
  await prisma.brandingSettings.upsert({
    where: { id: 1 },
    update: { setupComplete: true },
    create: {
      ...brandingCreateDefaults(),
      setupComplete: true,
    },
  });
  // Only after the write succeeded: a failed upsert leaves nothing remembered.
  rememberSetupComplete();
}

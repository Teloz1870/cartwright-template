import { PrismaClient } from "@/app/generated/prisma/client";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaPg } from "@prisma/adapter-pg";
import { assertEnv } from "@/lib/env-preflight";

/**
 * Prisma client with the Turso (libSQL) adapter for production.
 *
 * Fallback strategy:
 * - TURSO_DATABASE_URL set → use Turso (production + dev if you want to test)
 * - Otherwise → fall back to a local SQLite file via DATABASE_URL (usual dev)
 *
 * This enables:
 * - Vercel deploys without filesystem issues (SQLite does not work in serverless)
 * - Local development with a snappy SQLite file (no network round trip)
 * - Local testing against Turso by setting TURSO_* in .env.local
 *
 * Production guard: in runtime production WITHOUT the Turso vars we would rather throw than
 * boot silently on an ephemeral local SQLite file (data is lost on every deploy
 * on serverless). The build phase is exempt, and a deliberate self-host can set
 * ALLOW_SQLITE_IN_PRODUCTION=1. See DEPLOY.md §2.
 *
 * Prisma 7: the driver adapter is now REQUIRED for every connection (the Rust-free
 * query compiler has no built-in connection). The generator (`prisma-client`)
 * outputs to app/generated/prisma; the CLI connection lives in prisma.config.ts.
 */

/**
 * Aggressively clean env values of invisible chars that make HTTP headers
 * invalid. The Vercel UI has turned out to allow zero-width spaces, zero-width
 * joiners etc. via the clipboard. Headers.set throws a TypeError if any get
 * through. Strip everything that is not printable ASCII (0x20-0x7E) + surrounding
 * quotes (".env"-format parsers sometimes preserve them).
 */
function cleanEnv(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const stripped = raw
    .replace(/[^\x20-\x7E]/g, "") // printable ASCII only
    .trim();
  // Strip surrounding quotes if present (sometimes from .env-parser)
  const unquoted = stripped.replace(/^["']|["']$/g, "");
  return unquoted || undefined;
}

/**
 * Opt-in Postgres/Supabase branch (Hul A-2). An explicit env gate rather than URL
 * sniffing: the local SQLite fallback ALSO has a `DATABASE_URL`, so a
 * `postgres://` URL alone must not redirect the driver. `DATABASE_DRIVER=postgres`
 * is unambiguous and keeps the Turso/SQLite path completely untouched by default.
 * Read as a function (not a module constant) so it is correct regardless of load timing.
 */
export function isPostgresDriver(): boolean {
  return cleanEnv(process.env.DATABASE_DRIVER) === "postgres";
}

function makePrismaClient(): PrismaClient {
  const tursoUrl = cleanEnv(process.env.TURSO_DATABASE_URL);
  const tursoToken = cleanEnv(process.env.TURSO_AUTH_TOKEN);

  if (tursoUrl && tursoToken) {
    // PrismaLibSql accepterer libsql Config direkte (url + authToken).
    const adapter = new PrismaLibSql({ url: tursoUrl, authToken: tursoToken });
    return new PrismaClient({ adapter });
  }

  // Opt-in Postgres/pgvector (DATABASE_DRIVER=postgres). A deliberate self-host on a
  // real persistent DB → NOT subject to the SQLite production guard below.
  // The app runtime should point DATABASE_URL at the Supavisor pooler (6543, txn mode);
  // db push/migrations use the direct connection (5432).
  //
  // IMPORTANT: Prisma rejects a pg adapter against a sqlite-generated schema
  // ("Driver Adapter … is not compatible with the provider `sqlite`"). The Postgres
  // path therefore requires the operator to set datasource.provider = "postgresql"
  // in prisma/schema.prisma and run `prisma generate` (a generate-time fork —
  // the committed default is sqlite/Turso). See docs/supabase-postgres.md +
  // docs/HUL-A2-PGVECTOR.md.
  if (isPostgresDriver()) {
    const url = cleanEnv(process.env.DATABASE_URL);
    if (!url) {
      throw new Error(
        "[Cartwright] DATABASE_DRIVER=postgres but DATABASE_URL is missing. " +
          "Set DATABASE_URL to your Postgres/Supabase connection string.",
      );
    }
    const adapter = new PrismaPg({ connectionString: url });
    return new PrismaClient({ adapter });
  }

  // Production guard: refuse to boot on an ephemeral local SQLite file. On
  // Vercel/serverless the filesystem is read-only/volatile — data is lost on every
  // deploy and is not shared across instances. We catch it HARD here, so a
  // fork does not end up sending real customers to a file DB.
  const isProd = process.env.NODE_ENV === "production";
  // Next sets NEXT_PHASE during `next build` — the client is instantiated at
  // module load from routes, so the build must be exempted explicitly (otherwise a
  // local `pnpm build` without the Turso vars fails).
  const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";

  if (!isBuildPhase) {
    assertEnv();
  }

  if (isProd && !isBuildPhase) {
    const msg =
      "[Cartwright] Production uden TURSO_DATABASE_URL/TURSO_AUTH_TOKEN. " +
      "The app refuses to start on an ephemeral local SQLite file — data is lost on " +
      "every deploy and it cannot scale. Set the Turso vars (see DEPLOY.md §2). " +
      "If you are deliberately self-hosting on a persistent volume, set ALLOW_SQLITE_IN_PRODUCTION=1.";
    if (process.env.ALLOW_SQLITE_IN_PRODUCTION !== "1") {
      throw new Error(msg);
    }
    console.warn(
      msg + " (ALLOW_SQLITE_IN_PRODUCTION=1 is set — continuing on local SQLite.)"
    );
  }

  // Local SQLite file (dev-only fallback). Prisma 7's Rust-free client requires
  // a driver adapter for EVERY connection — locally too — so we can no
  // longer do a bare `new PrismaClient()`. The libSQL adapter connects to a
  // local file via a `file:` URL (the same @libsql/client Turso uses).
  const fileUrl = cleanEnv(process.env.DATABASE_URL) ?? "file:./dev.db";
  const adapter = new PrismaLibSql({ url: fileUrl });
  return new PrismaClient({ adapter });
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? makePrismaClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

import { config as loadEnv } from "dotenv";
import { defineConfig } from "prisma/config";

// IMPORTANT: As soon as a `prisma.config.ts` exists, Prisma STOPS auto-loading
// `.env`. If we don't load it ourselves, `env("DATABASE_URL")` in
// schema.prisma resolves to undefined and every `prisma migrate` / `prisma db
// seed` / `prisma generate` breaks. So we load env files explicitly here.
//
// Order mirrors Next.js precedence: `.env` is the committed baseline, then
// `.env.local` overrides it for machine-/developer-specific values. dotenv does
// not override already-set vars by default, so the second call passes
// `override: true` to let `.env.local` win. Paths resolve relative to
// `process.cwd()`, which is the project root the Prisma CLI runs from — this
// holds both in this engine repo and in scaffolded customer projects, where
// DATABASE_URL has historically lived in `.env` and/or `.env.local`.
loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });

export default defineConfig({
  // Path to the Prisma schema (was implicit; now declared explicitly).
  schema: "prisma/schema.prisma",
  // Prisma 7 removed `url` from schema.prisma's datasource: the CLI commands
  // (db push / migrate / studio) read the connection from here instead, while
  // runtime queries go through the driver adapter in lib/db.ts, not this url.
  // Locally DATABASE_URL is file:./dev.db.
  // `prisma db push` cannot open a libsql:// URL (P1013): on Turso, run the release's Upgrading SQL (CHANGELOG.md) with `turso db shell`.
  datasource: {
    url: process.env.DATABASE_URL,
  },
  migrations: {
    // Moved out of `package.json#prisma.seed` (deprecated, removed in Prisma 7).
    // tsx, NOT ts-node: Prisma 7's Rust-free client is generated as ESM TypeScript
    // source (app/generated/prisma), which ts-node in CommonJS mode cannot require
    // ("exports is not defined in ES module scope"). tsx handles ESM TypeScript natively.
    seed: "tsx prisma/seed.ts",
  },
});

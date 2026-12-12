---
name: drizzle-pglite-supabase-dual-db
description: >-
  Zero-Docker dual-driver PostgreSQL architecture using Drizzle ORM with embedded
  @electric-sql/pglite for local development/CI and Supabase Transaction Pooler (:6543)
  via postgres.js for serverless production (Vercel). Covers Supavisor pooler deadlock
  prevention (prepare: false, max_pipeline: 1), Next.js HMR singleton guards, dual-driver
  SQL migrations, Supabase-only SQL isolation, and cross-driver PostgreSQL 23505 unique-violation
  detection.
compatibility: Node.js 20+ / TypeScript / Drizzle ORM / @electric-sql/pglite / postgres.js / Supabase / Vercel
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Drizzle + PGlite + Supabase Dual-DB Architecture (`drizzle-pglite-supabase-dual-db`)

A production-tested architecture for running a single **Drizzle ORM** PostgreSQL codebase across two drivers with zero Docker overhead:

- **Local Development & Automated Tests**: Embedded in-process PostgreSQL via **`@electric-sql/pglite`** persisted to `./pgdata`.
- **Staging & Serverless Production (Vercel)**: Hosted **Supabase PostgreSQL** via **`postgres.js`** through the IPv4 **Transaction Pooler (`:6543`)**.

---

## When to Use This Skill

- Bootstrapping a Next.js, Node.js, or TypeScript backend that needs real PostgreSQL locally without requiring Docker, PostgreSQL binaries, or remote staging databases.
- Connecting a Vercel serverless backend to Supabase PostgreSQL without hitting IPv6 `ENETUNREACH` failures or Supavisor connection deadlocks.
- Fixing hung queries, prepared-statement errors, or pipelining deadlocks on Supabase Transaction Pooler (`:6543`).
- Implementing SQL migrations that execute identically against both `@electric-sql/pglite` and `postgres.js`.
- Isolating Supabase-specific DDL/RLS (`realtime.messages`, `auth.jwt()`, `auth.uid()`) so local PGlite tests never fail on missing Supabase schemas.
- Handling PostgreSQL unique-constraint violations (`23505`) reliably across Drizzle ORM, PGlite, and `postgres.js`.

---

## Core Invariants & Non-Negotiable Gotchas

1. **Pooler Deadlock Prevention (`prepare: false` + `max_pipeline: 1`)**: Supabase Transaction Pooler (`:6543`) recycles backend sessions per transaction and drops/hangs pipelined extended-protocol queries. Always set `prepare: false`, `max_pipeline: 1`, `max: 5`, `ssl: "require"`, and explicit timeouts on `postgres()`.
2. **Vercel IPv4 Egress vs. Supabase `:5432` IPv6**: Vercel serverless functions use IPv4 egress, while Supabase direct connections (`db.<ref>.supabase.co:5432`) resolve to IPv6 only on standard projects (`ENETUNREACH`). Always deploy with the IPv4 Transaction Pooler URI (`aws-0-<region>.pooler.supabase.com:6543`).
3. **`USE_PGLITE=true` Override Precedence**: Test suites must be able to force local PGlite even when `.env` contains a live `DATABASE_URL`. Gate both `.env` auto-loading and remote client creation on `process.env.USE_PGLITE !== "true"`.
4. **Global Singleton for HMR Safety**: Cache the `{ db, pglite }` instance on `global.__drizzleDb` so Next.js hot reloads never open concurrent locks against `./pgdata`.
5. **Never Run `drizzle-kit push` Against Supabase**: Schema introspection in `drizzle-kit push` triggers known `checkValue.replace` crashes on managed Postgres system catalogs. Always run `npx drizzle-kit generate` and apply SQL via the dual-driver migrator or Supabase SQL Editor.
6. **Isolate Supabase-Only SQL Out of `db/migrations/`**: Place `realtime.*`, `auth.*`, and `storage.*` RLS policies in `db/supabase/*.sql`. Local PGlite has no `realtime` or `auth` schemas and will crash if those files sit in `db/migrations/`.
7. **Depth-4 `.cause`-Chain Error Walking**: Drizzle wraps driver errors, `postgres.js` populates `constraint_name`, and PGlite populates `constraint`. Never check only top-level `err.code === "23505"`.

---

## Progressive Disclosure Reference Architecture

Deep implementation templates, tuning rationale, and deployment checklists live in modular references:

- [01-dual-driver-client-and-pooler.md](./references/01-dual-driver-client-and-pooler.md): `db/index.ts` singleton, `.env` auto-loader, lazy `postgres.js` loading, Supavisor `:6543` pooler tuning, and `drizzle.config.ts`.
- [02-migrations-reset-and-supabase-sql-isolation.md](./references/02-migrations-reset-and-supabase-sql-isolation.md): Dual-driver `--> statement-breakpoint` migrator (`db/migrate.ts`), safe reset/seed scripts (`db/reset.ts`), why to avoid `drizzle-kit push`, and isolating `db/supabase/*.sql`.
- [03-error-handling-and-vercel-deployment.md](./references/03-error-handling-and-vercel-deployment.md): Depth-4 `.cause`-chain `isUniqueViolation()` helper (`db-errors.ts`), Vercel IPv4/IPv6 deployment steps, verification checklist, and troubleshooting matrix.

---

## Procedural Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Dependencies & drizzle.config.ts"] --> P2["Phase 2: Dual-Driver Singleton (db/index.ts)"]
    P2 --> P3["Phase 3: Dual-Driver Migrations & Supabase SQL Isolation"]
    P3 --> P4["Phase 4: Cross-Driver Error Helper & PGlite CI Tests"]
    P4 --> P5["Phase 5: Supabase (:6543) & Vercel Production Deploy"]
```

### Phase 1: Dependencies & Drizzle CLI Configuration
1. Install runtime drivers (`drizzle-orm`, `@electric-sql/pglite`, `postgres`) and dev tooling (`drizzle-kit`, `tsx`).
2. Create `drizzle.config.ts` with `schemaFilter: ["public"]`, optional `process.loadEnvFile()`, and dual `dbCredentials` (`DATABASE_URL` or `./pgdata`).
3. Add `pgdata/` and `.env` to `.gitignore`.

### Phase 2: Dual-Driver Client Singleton (`db/index.ts`)
1. Implement the `USE_PGLITE !== "true"` guarded `.env` auto-loader so CLI scripts (`tsx`) and Next.js both resolve `DATABASE_URL`.
2. Lazily `require("postgres")` and `require("drizzle-orm/postgres-js")` when `DATABASE_URL` is set, passing `{ prepare: false, max: 5, max_pipeline: 1, ssl: "require", connect_timeout: 10, idle_timeout: 20, queue_timeout: 10, query_timeout: 15 }`.
3. Fall back to `new PGlite(path.resolve(process.cwd(), "pgdata"))` and cache `{ db, pglite }` on `global.__drizzleDb`.
4. See [01-dual-driver-client-and-pooler.md](./references/01-dual-driver-client-and-pooler.md) for the complete drop-in file.

### Phase 3: Dual-Driver Migrations & Supabase-Only SQL Isolation
1. Generate migrations with `npx drizzle-kit generate` after updating `db/schema.ts`.
2. Implement `db/migrate.ts` to read `db/migrations/*.sql` in lexicographical order, split on `--> statement-breakpoint`, and dispatch to `pglite.exec(stmt)` or `db.execute(sql.raw(stmt))`.
3. Implement `db/reset.ts` and idempotent `db/seed.ts` for fast 2-second local resets.
4. Store any `realtime.*`, `auth.*`, or Supabase RLS SQL strictly under `db/supabase/*.sql`.
5. See [02-migrations-reset-and-supabase-sql-isolation.md](./references/02-migrations-reset-and-supabase-sql-isolation.md).

### Phase 4: Cross-Driver Error Handling & Local PGlite Testing
1. Add `isUniqueViolation(err, constraintName?)` in your shared lib to walk `.cause` up to depth 4 and inspect `code === "23505"`, `constraint`, `constraint_name`, and `message`.
2. Run automated integration suites with `USE_PGLITE=true` so tests execute deterministically against embedded Postgres without touching staging/production.

### Phase 5: Supabase (:6543) & Vercel Production Deployment
1. Apply ordered `db/migrations/*.sql` (and separately `db/supabase/*.sql`) in Supabase SQL Editor or via `npx drizzle-kit migrate`—never `drizzle-kit push`.
2. Copy the **Transaction pooler** URI (`:6543`, username `postgres.<project-ref>`) into Vercel's `DATABASE_URL` environment variable.
3. Deploy and verify live database connectivity and error paths using [03-error-handling-and-vercel-deployment.md](./references/03-error-handling-and-vercel-deployment.md).

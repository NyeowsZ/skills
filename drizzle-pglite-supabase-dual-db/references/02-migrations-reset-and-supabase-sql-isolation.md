# 02 — Dual-Driver Migrations, Reset, & Supabase-Only SQL Isolation

This reference covers generating and executing SQL migrations across both `@electric-sql/pglite` and `postgres.js`, avoiding `drizzle-kit push` failures on Supabase, resetting/seeding local environments in seconds, and isolating Supabase-specific SQL out of `db/migrations/`.

---

## 1. Never Use `drizzle-kit push` Against Supabase

Do **not** run `npx drizzle-kit push` directly against a hosted Supabase PostgreSQL instance:

- `drizzle-kit push` introspects live Postgres system catalogs (`pg_constraint`, `pg_class`, check constraints, etc.) to diff against your TypeScript schema.
- Against managed Supabase catalogs, this triggers known `drizzle-kit` introspection bugs (e.g. `checkValue.replace is not a function`), aborting schema sync or producing broken diffs.

**Required Workflow Instead:**
1. Edit `db/schema.ts`.
2. Generate versioned SQL with `npx drizzle-kit generate` (writes `db/migrations/000X_<name>.sql` + `meta/_journal.json`).
3. Review the generated SQL (and add custom data backfills or partial indexes if needed, delimited by `--> statement-breakpoint`).
4. Apply migrations using either:
   - Your dual-driver `db/migrate.ts` runner (local PGlite, CI, fresh staging environments), or
   - Ordered execution in Supabase Dashboard SQL Editor / `npx drizzle-kit migrate` (existing persistent staging/production databases).

---

## 2. Production Pattern: Dual-Driver Migrator (`db/migrate.ts`)

Drizzle Kit separates individual DDL statements in generated `.sql` files with the marker `--> statement-breakpoint`. Splitting on this marker lets a single runner execute every statement cleanly on both drivers:

```ts
import fs from "fs";
import path from "path";
import { sql } from "drizzle-orm";
import { db, pglite } from "./index";

export async function runMigrations() {
  const migrationsFolder = path.resolve(__dirname, "migrations");
  const sqlFiles = fs
    .readdirSync(migrationsFolder)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of sqlFiles) {
    const filePath = path.join(migrationsFolder, file);
    const sqlContent = fs.readFileSync(filePath, "utf-8");

    // Drizzle migration files delimit statements with '--> statement-breakpoint'
    const statements = sqlContent
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    for (const stmt of statements) {
      if (pglite) {
        await pglite.exec(stmt);
      } else {
        await db.execute(sql.raw(stmt));
      }
    }
  }

  // Optional idempotent index/post-migration guards
  const indexSql = `CREATE INDEX IF NOT EXISTS "device_tokens_user_id_idx" ON "device_tokens" ("user_id");`;
  if (pglite) {
    await pglite.exec(indexSql);
  } else {
    await db.execute(sql.raw(indexSql));
  }
}
```

### Important Operational Notes on `runMigrations()`
- **Why `pglite.exec(stmt)` vs. `db.execute(sql.raw(stmt))`**: `pglite.exec()` executes raw multi-command or DDL SQL directly through PGlite's simple query protocol without parameter binding overhead; `db.execute(sql.raw(stmt))` sends raw DDL over `postgres.js` (respecting `prepare: false` and `max_pipeline: 1`).
- **Lexicographical Ordering**: `.sort()` relies on Drizzle's zero-padded prefixes (`0000_...`, `0001_...`, `0002_...`). Never break the four-digit numeric prefix when authoring manual migration files.
- **Persistent Production Databases**: `runMigrations()` replays every file in `db/migrations/` (ideal for fresh PGlite DBs, `db:reset`, and ephemeral CI tests). When applying incremental migrations to an already-populated production Supabase database, apply only the new `000X_*.sql` file(s) via Supabase SQL Editor (or `npx drizzle-kit migrate` which tracks applied hashes in `drizzle.__drizzle_migrations`).

---

## 3. Dual-Driver Reset & Seed (`db/reset.ts` & `package.json`)

```ts
import fs from "fs";
import path from "path";
import { sql } from "drizzle-orm";
import { db, pglite } from "./index";
import { seedDatabase } from "./seed";

async function resetDatabase() {
  console.log("Resetting database...");

  if (!pglite) {
    console.log("Wiping and resetting public schema on hosted PostgreSQL...");
    await db.execute(
      sql.raw(`
        DROP SCHEMA public CASCADE;
        CREATE SCHEMA public;
        GRANT ALL ON SCHEMA public TO postgres;
        GRANT ALL ON SCHEMA public TO public;
      `)
    );
    console.log("Recreated public schema.");
  } else {
    const pgdataPath = path.resolve(process.cwd(), "pgdata");
    if (fs.existsSync(pgdataPath)) {
      fs.rmSync(pgdataPath, { recursive: true, force: true });
      console.log("Deleted ./pgdata directory.");
    }
  }

  // Re-run migrations and seed fresh fixture state
  await seedDatabase();
  console.log("Database reset & re-seeded successfully!");
}

resetDatabase()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Reset failed:", err);
    process.exit(1);
  });
```

> **Safety Warning**: Never run `db:reset` with a production `DATABASE_URL` exported in your shell. In `db/seed.ts`, always call `await runMigrations()` first and use `.onConflictDoNothing()` on fixture inserts so `db:seed` remains safely re-runnable.

Recommended `package.json` scripts:

```json
{
  "scripts": {
    "db:generate": "drizzle-kit generate",
    "db:migrate": "tsx -e \"import { runMigrations } from './db/migrate'; runMigrations().then(() => process.exit(0));\"",
    "db:seed": "tsx db/seed.ts",
    "db:reset": "tsx db/reset.ts"
  }
}
```

---

## 4. Supabase-Only SQL Isolation (`db/supabase/*.sql`)

### The Problem
Local development and CI run `db/migrations/*.sql` against `@electric-sql/pglite`. PGlite is standard PostgreSQL and does **not** ship with Supabase's managed internal schemas or functions:
- `realtime.messages` and `realtime.topic()`
- `auth.users`, `auth.uid()`, `auth.jwt()`, `auth.role()`
- `storage.objects`, `storage.buckets`
- Supabase roles like `authenticated` / `anon` / `service_role`

If you place an RLS policy referencing `realtime.messages` or `auth.jwt()` inside `db/migrations/*.sql`, local PGlite migrations crash immediately with `ERROR: schema "realtime" does not exist`.

### The Isolation Pattern
Keep all Supabase-managed schema SQL in a dedicated, versioned directory:

```text
db/
  index.ts
  migrate.ts
  reset.ts
  seed.ts
  schema.ts
  migrations/
    0000_initial_schema.sql          # Pure PostgreSQL (runs on PGlite AND Supabase)
    0001_partial_unique_indexes.sql  # Pure PostgreSQL (runs on PGlite AND Supabase)
  supabase/
    realtime_messages_rls.sql        # Supabase-only (NEVER auto-run on PGlite)
```

Example `db/supabase/realtime_messages_rls.sql`:

```sql
-- Versioned Supabase Realtime Private Channel RLS Policy
-- Apply manually in Supabase Dashboard SQL Editor (or Supabase CLI migrations)
-- for staging and production environments.
--
-- IMPORTANT: Keep this file out of db/migrations/*.sql because local dev
-- and CI tests run Drizzle migrations against @electric-sql/pglite, where the
-- Supabase `realtime` schema does not exist.

ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "staff_can_listen_orders" ON realtime.messages;
CREATE POLICY "staff_can_listen_orders"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    (SELECT auth.jwt() ->> 'user_role') = 'STAFF'
    AND (SELECT realtime.topic()) = 'staff:orders'
  );

DROP POLICY IF EXISTS "customer_can_listen_own_orders" ON realtime.messages;
CREATE POLICY "customer_can_listen_own_orders"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    (SELECT auth.jwt() ->> 'user_role') = 'CUSTOMER'
    AND (SELECT realtime.topic()) = ('customer:' || (SELECT auth.uid()::text))
  );
```

Notice two defensive practices in this SQL:
1. **`DROP POLICY IF EXISTS` before `CREATE POLICY`**: Makes the script safely idempotent when re-applied in the Supabase SQL Editor.
2. **Scalar subquery wrapping (`(SELECT auth.jwt() ...)`, `(SELECT auth.uid()::text)`)**: Allows PostgreSQL to evaluate the auth claims once per statement via an InitPlan instead of per-row.

---

## 5. Portable Partial Unique Indexes & Normalization Migrations

Standard PostgreSQL partial unique indexes work identically on both PGlite and Supabase, making them ideal for enforcing business invariants at the database layer:

```sql
-- Normalize existing values before adding/rebuilding a unique index.
-- Before running against an existing DB, verify zero case/whitespace duplicates exist.
UPDATE "orders"
SET "tracking_id" = upper(regexp_replace("tracking_id", '[[:space:]]+', '', 'g'))
WHERE "tracking_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS "orders_active_tracking_id_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "orders_active_tracking_id_unique"
  ON "orders" USING btree ("tracking_id")
  WHERE "orders"."tracking_id" IS NOT NULL
    AND "orders"."status" IN ('AWAITING_PARCEL', 'READY_TO_CLAIM');
```

Always delimit each SQL statement in manual migrations with `--> statement-breakpoint` so `db/migrate.ts` splits and executes them cleanly across both PGlite and `postgres.js`.

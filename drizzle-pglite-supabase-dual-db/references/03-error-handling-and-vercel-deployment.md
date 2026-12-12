# 03 — Cross-Driver Error Handling & Vercel Deployment Checklist

This reference provides the cross-driver PostgreSQL unique-violation detector (`db-errors.ts`), explains the Vercel IPv4 vs. Supabase IPv6 networking constraint, and supplies a complete deployment verification checklist and troubleshooting matrix.

---

## 1. Cross-Driver Unique-Violation Detection (`db-errors.ts`)

### Why Naive `err.code === "23505"` Fails
When an `INSERT` or `UPDATE` violates a `UNIQUE` constraint or partial unique index (`SQLSTATE 23505`), the error object shape differs across Drizzle ORM, `@electric-sql/pglite`, and `postgres.js`:

1. **Nested `.cause` Chains**: Drizzle ORM wraps low-level driver exceptions inside `DrizzleQueryError` (with the driver error on `err.cause`). Inside transactions or custom helpers, the Postgres error can sit 1–4 `.cause` levels deep.
2. **Driver Field Name Divergence**:
   - `postgres.js` sets `code: "23505"` and **`constraint_name`** (snake_case).
   - `@electric-sql/pglite` sets `code: "23505"` and **`constraint`** (short property).
   - Some wrapper paths expose the index or constraint name only inside `message`.

### Production Pattern: `lib/db-errors.ts`

Walk the `.cause` chain up to depth 4 and inspect every driver property:

```ts
/**
 * Database error inspection helpers for PostgreSQL / PGlite drivers wrapped by Drizzle ORM.
 */

interface PostgresErrorLike {
  code?: unknown;
  constraint?: unknown;
  constraint_name?: unknown;
  message?: unknown;
  cause?: unknown;
}

/**
 * Checks whether an error (or its `.cause` chain up to depth 4) represents a
 * PostgreSQL unique-constraint violation (`23505`), optionally matching a
 * specific constraint/index name.
 */
export function isUniqueViolation(
  err: unknown,
  constraintName?: string
): boolean {
  let current: unknown = err;

  for (let depth = 0; depth <= 4 && current && typeof current === "object"; depth++) {
    const record = current as PostgresErrorLike;

    if (record.code === "23505") {
      if (!constraintName) {
        return true;
      }

      if (
        record.constraint === constraintName ||
        record.constraint_name === constraintName ||
        (typeof record.message === "string" &&
          record.message.includes(constraintName))
      ) {
        return true;
      }
    }

    current = record.cause;
  }

  return false;
}
```

### Usage in API Route Handlers

```ts
import { isUniqueViolation } from "@/lib/db-errors";

// 1. Generic unique conflict (e.g., duplicate email or username on registration)
try {
  await db.insert(users).values({ id, email, passwordHash });
} catch (err: unknown) {
  if (isUniqueViolation(err)) {
    return Response.json(
      { error: "Conflict", message: "An account with this email already exists." },
      { status: 409 }
    );
  }
  throw err;
}

// 2. Targeted partial unique index conflict (avoids swallowing unrelated 23505 errors)
try {
  await db.transaction(async (tx) => {
    // Activate order and assert tracking_id uniqueness across active statuses
    // ...
  });
} catch (err: unknown) {
  if (isUniqueViolation(err, "orders_active_tracking_id_unique")) {
    return Response.json(
      { error: "Conflict", message: "Tracking ID is already active on another order." },
      { status: 409 }
    );
  }
  throw err;
}
```

---

## 2. Running Automated Tests Safely Against Local PGlite

Force PGlite explicitly in test scripts and CI jobs so a developer's `.env` `DATABASE_URL` is never touched:

```powershell
# PowerShell (Windows)
$env:USE_PGLITE="true"
npm run test:api
```

```bash
# Bash / Linux / macOS / GitHub Actions
USE_PGLITE=true npm run test:api
```

Because PGlite runs real PostgreSQL in WebAssembly, constraints, `JSONB`, partial unique indexes, `ON DELETE CASCADE`, `regexp_replace`, and `SQLSTATE 23505` errors behave identically to Supabase without spinning up Docker containers.

---

## 3. Vercel + Supabase Deployment Guide

### Why Port `6543` (Transaction Pooler) Is Mandatory on Vercel
- **Vercel Serverless Functions use IPv4 egress.**
- Supabase's **Direct connection** (`postgresql://postgres:<password>@db.<project-ref>.supabase.co:5432/postgres`) resolves **only to IPv6** on standard Supabase projects. Calling port `5432` from Vercel fails with `ENETUNREACH` or connect timeouts unless you purchase a dedicated IPv4 add-on.
- Supabase's **Transaction Pooler** (`postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres`) resolves to **IPv4** out of the box on all tiers.
- Note the username format: Transaction Pooler requires `postgres.<project-ref>` (not bare `postgres`).

### Step-by-Step Deployment Checklist

1. **Apply Application Migrations on Supabase**:
   - Open Supabase Dashboard -> **SQL Editor** -> run every `db/migrations/000X_*.sql` file in strict numeric order (or run `npx drizzle-kit migrate` locally with `DATABASE_URL` set).
   - Verify any data-cleaning preconditions (e.g., zero duplicate values before creating a new unique index).
   - **Do not** run `npx drizzle-kit push`.
2. **Apply Supabase-Only SQL (If Used)**:
   - Run scripts in `db/supabase/*.sql` (e.g., `realtime_messages_rls.sql`) in the Supabase SQL Editor for each staging/production project.
3. **Copy Transaction Pooler URI**:
   - Supabase Dashboard -> **Project Settings** -> **Database** -> **Connection string** -> **URI** -> select **Transaction pooler** (`:6543`).
   - Confirm the URI looks like:
     ```text
     postgresql://postgres.<project-ref>:<url-encoded-password>@aws-0-<region>.pooler.supabase.com:6543/postgres
     ```
4. **Configure Vercel Environment Variables**:
   - Set **Root Directory** to your backend folder (if monorepo, e.g., `backend`).
   - Configure required environment variables:
     | Variable | Required Value |
     | :--- | :--- |
     | `DATABASE_URL` | Supabase Transaction Pooler URI (`:6543`) |
     | `USE_PGLITE` | Leave **unset** (or `"false"`) in production |
     | `JWT_SECRET` | 32+ char random secret (`openssl rand -hex 32`) |
5. **Deploy & Smoke-Test Live DB Connectivity**:
   - Hit a route that queries PostgreSQL (e.g., login with an invalid credential expecting `401`, or a `/api/health` endpoint that executes `SELECT 1`):
     ```bash
     curl -X POST https://your-app.vercel.app/api/v1/auth/login \
       -H "Content-Type: application/json" \
       -d '{"email":"smoke-test@example.com","password":"invalid"}'
     ```
   - Receiving `401` (not `500` / timeout) confirms Vercel -> Supavisor `:6543` -> Supabase PostgreSQL is operational.

---

## 4. Troubleshooting Matrix

| Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| `ENETUNREACH` or connect timeout on Vercel | Using Supabase Direct URI (`db.<ref>.supabase.co:5432`, IPv6-only) | Switch `DATABASE_URL` to Supabase Transaction Pooler (`aws-0-<region>.pooler.supabase.com:6543`) with username `postgres.<project-ref>`. |
| Queries hang until timeout on `:6543` | `postgres.js` query pipelining deadlocking Supavisor Transaction mode | Add `max_pipeline: 1` and `prepare: false` to `postgres(DATABASE_URL, { ... })`. |
| `prepared statement "..." does not exist` / `already exists` | Session-scoped prepared statements sent through Transaction Pooler | Set `prepare: false` on `postgres()`. |
| `TypeError: checkValue.replace is not a function` | Running `drizzle-kit push` against Supabase catalogs | Stop using `push`; run `npx drizzle-kit generate` and apply SQL via `db/migrate.ts`, `drizzle-kit migrate`, or Supabase SQL Editor. |
| `schema "realtime" does not exist` in local dev/CI | Supabase RLS SQL placed inside `db/migrations/` | Move Supabase-only SQL into `db/supabase/*.sql` and apply manually per environment. |
| `isUniqueViolation()` returns `false` on duplicate insert | Only checked `err.code` at top level or only checked one of `constraint` / `constraint_name` | Use the depth-4 `.cause`-chain walker checking `code === "23505"`, `constraint`, `constraint_name`, and `message`. |
| PGlite lock errors during Next.js hot reload | Re-creating `new PGlite("./pgdata")` on every module reload | Cache `{ db, pglite }` on `global.__drizzleDb`. |
| Local tests mutate remote staging database | `.env` has `DATABASE_URL` and tests did not force PGlite | Set `USE_PGLITE=true` and gate both `.env` auto-loading and remote driver init on `process.env.USE_PGLITE !== "true"`. |

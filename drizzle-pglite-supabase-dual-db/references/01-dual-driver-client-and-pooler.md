# 01 — Dual-Driver Client & Supabase Transaction Pooler Tuning

This reference provides the exact dual-driver client implementation (`db/index.ts`), `drizzle.config.ts` setup, driver selection precedence, and Supabase Transaction Pooler (`:6543`) tuning required to eliminate connection deadlocks in serverless environments.

---

## 1. Required Packages

Install both drivers alongside Drizzle ORM so a single codebase switches seamlessly between embedded local PGlite and remote Supabase PostgreSQL:

```bash
npm install drizzle-orm @electric-sql/pglite postgres
npm install -D drizzle-kit tsx
```

Add local artifacts to `.gitignore`:

```gitignore
.env
.env.local
pgdata/
```

---

## 2. Driver Selection Precedence

The client resolves its target database in strict priority order:

| Priority | Condition | Active Driver | Storage / Endpoint |
| :--- | :--- | :--- | :--- |
| 1 | `USE_PGLITE === "true"` | `@electric-sql/pglite` | `./pgdata` (ignores `.env` & `DATABASE_URL`) |
| 2 | `DATABASE_URL` is set (env or `.env`) | `postgres.js` (lazy `require`) | Remote PostgreSQL / Supabase `:6543` |
| 3 | Neither set | `@electric-sql/pglite` | `./pgdata` |

Why `USE_PGLITE=true` takes top priority: developers often keep a staging `DATABASE_URL` in `.env`. Without an explicit override that also suppresses `.env` auto-loading, running local tests would accidentally mutate the remote database.

---

## 3. Production Pattern: `db/index.ts`

```ts
import fs from "fs";
import path from "path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import * as schema from "./schema";

// Auto-load .env into process.env so DATABASE_URL is available for CLI scripts and Next.js
if (process.env.USE_PGLITE !== "true" && !process.env.DATABASE_URL) {
  const envPath = path.resolve(__dirname, "../.env");
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, "utf-8");
    for (const line of envContent.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const [k, ...vParts] = trimmed.split("=");
      if (k && vParts.length > 0 && !process.env[k.trim()]) {
        let val = vParts.join("=").trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        process.env[k.trim()] = val;
      }
    }
  }
}

// Global singleton prevents multiple PGlite instances/locks during Next.js hot-reloads
declare global {
  var __drizzleDb: ReturnType<typeof createDatabaseClient> | undefined;
}

function createDatabaseClient() {
  if (process.env.USE_PGLITE !== "true" && process.env.DATABASE_URL) {
    // Lazily require postgres.js only when connecting to remote Postgres
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const postgresMod = require("postgres");
    const postgres = postgresMod.default || postgresMod;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { drizzle } = require("drizzle-orm/postgres-js");

    const client = postgres(process.env.DATABASE_URL, {
      prepare: false,
      max: 5,
      // Disable query pipelining: Supabase Transaction Pooler (:6543) drops/hangs
      // pipelined extended-protocol queries, deadlocking pooled connections.
      max_pipeline: 1,
      ssl: "require",
      connect_timeout: 10,
      idle_timeout: 20,
      queue_timeout: 10,
      query_timeout: 15,
    });

    return { db: drizzle(client, { schema }), pglite: undefined };
  }

  // Local development & CI: embedded PGlite persisted in ./pgdata
  const dbPath = path.resolve(process.cwd(), "pgdata");
  const client = new PGlite(dbPath);
  return { db: drizzlePglite(client, { schema }), pglite: client };
}

const instance = global.__drizzleDb ?? createDatabaseClient();
global.__drizzleDb = instance;

export const db = instance.db;
export const pglite = instance.pglite;
```

### Why Each Architectural Detail Matters

1. **Zero-dependency `.env` Auto-Loader**:
   - Next.js loads `.env` automatically during `next dev` / `next start`, but standalone scripts (`tsx db/migrate.ts`, `tsx db/seed.ts`, test runners) do not unless you add a loader.
   - Checking `!process.env[k.trim()]` ensures explicit shell environment variables always win over `.env`.
   - Joining `vParts.join("=")` preserves `=` characters inside base64 secrets or URL query strings (e.g., `?sslmode=require`).
2. **Global Singleton (`global.__drizzleDb`)**:
   - PGlite uses an exclusive filesystem lock inside `./pgdata`. During Next.js dev mode HMR, re-evaluating `db/index.ts` without caching on `global` spawns a second `PGlite(dbPath)` handle and crashes with lock contention or corrupted state.
3. **Lazy `require("postgres")` + Interop (`postgresMod.default || postgresMod`)**:
   - Handles both CJS and ESM-transpiled builds cleanly (`tsx`, Next.js Turbopack/Webpack, Vercel Node runtime) without pulling remote socket pools into local PGlite runs.
4. **Exporting Both `db` and `pglite`**:
   - Application routes import only `{ db }` and remain 100% driver-agnostic.
   - Infrastructure scripts (`db/migrate.ts`, `db/reset.ts`) import `{ db, pglite }` and branch cleanly on `if (pglite)`.

---

## 4. Supabase Transaction Pooler (`:6543`) Option Reference

Every option passed to `postgres(process.env.DATABASE_URL, { ... })` mitigates a specific serverless/Supavisor failure mode:

| Option | Value | Why It Is Mandatory on Supabase `:6543` + Vercel |
| :--- | :--- | :--- |
| `prepare` | `false` | Supavisor Transaction mode assigns a backend PG connection only for the duration of a single transaction. Named prepared statements are session-scoped and fail on subsequent queries with `prepared statement "..." does not exist` or `already exists`. |
| `max_pipeline` | `1` | **Critical deadlock fix.** `postgres.js` pipelines multiple extended-protocol queries over a single socket by default. Supabase Transaction Pooler (`:6543`) can drop or stall pipelined extended-protocol frames, permanently deadlocking pooled connections until function timeout. Setting `max_pipeline: 1` serializes in-flight queries per socket and prevents pooler deadlocks. |
| `max` | `5` | Caps sockets per serverless container. Because Vercel scales horizontally across many concurrent lambda instances, high per-instance pool sizes quickly exhaust Supabase's pooler client limit. |
| `ssl` | `"require"` | Enforces TLS encryption for Supabase hosted PostgreSQL connections. |
| `connect_timeout` | `10` | Seconds before aborting a stalled TCP/TLS handshake instead of hanging until Vercel's route timeout. |
| `idle_timeout` | `20` | Seconds before releasing idle sockets back to Supavisor so warm serverless containers do not hoard connections. |
| `queue_timeout` | `10` | Seconds a query waits for a free pool slot before failing fast rather than stalling all callers. |
| `query_timeout` | `15` | Seconds before cancelling a runaway SQL statement so a single slow query cannot wedge a serverless invocation. |

---

## 5. `drizzle.config.ts`

Configure Drizzle Kit to target only the `public` schema (avoiding Supabase internal schemas) and automatically load `.env` on Node.js 20.12+:

```ts
import { defineConfig } from "drizzle-kit";

// Auto-load .env so CLI commands (e.g. drizzle-kit generate/migrate) pick up DATABASE_URL
if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile();
  } catch {
    // .env may not exist in CI or Vercel; continue gracefully
  }
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./db/schema.ts",
  out: "./db/migrations",
  schemaFilter: ["public"],
  dbCredentials: process.env.DATABASE_URL
    ? { url: process.env.DATABASE_URL }
    : { url: "./pgdata" },
});
```

Key detail: **`schemaFilter: ["public"]`** keeps Drizzle focused strictly on application tables and away from Supabase's `auth`, `storage`, `realtime`, and `extensions` schemas.

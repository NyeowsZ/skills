# Runtime DB Config, Rate Limiting & Cost Telemetry

This reference covers the PostgreSQL data model, 30-second TTL cached runtime configuration, serverless-safe per-minute rate limiting via the logs table, non-fatal cost/latency telemetry, admin control-plane routes, and end-to-end request orchestration.

---

## 1. Database Schema (PostgreSQL + Drizzle ORM)

Three tables power the entire operational lifecycle without needing Redis or external feature-flag services:

1. **`app_config`**: Generic `key -> jsonb` runtime configuration store (holds `"aiConfig"`).
2. **`ai_verification_logs`**: Append-only telemetry + rolling-window rate-limit table.
3. **Verification artifact table** (e.g., `document_uploads` / `order_screenshots`): Stores the accepted image alongside `is_verified`, structured `checks` JSONB, and `model`.

### SQL DDL & Indexes

```sql
CREATE TABLE IF NOT EXISTS "app_config" (
  "key" text PRIMARY KEY NOT NULL,
  "value" jsonb NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "ai_verification_logs" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
  "entity_id" text REFERENCES "public"."submissions"("id") ON DELETE set null,
  "outcome" text NOT NULL,
  "validation_mode" text NOT NULL,
  "source_category" text DEFAULT 'unknown' NOT NULL,
  "model" text,
  "provider" text,
  "input_tokens" integer,
  "output_tokens" integer,
  "total_tokens" integer,
  "cost_usd" double precision,
  "latency_ms" integer NOT NULL,
  "error_reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

-- Required for O(log N) rolling 60s per-user rate limit checks
CREATE INDEX IF NOT EXISTS "ai_logs_user_created_idx"
  ON "ai_verification_logs" USING btree ("user_id", "created_at" DESC NULLS LAST);

-- Required for fast reverse-chronological admin log pagination
CREATE INDEX IF NOT EXISTS "ai_logs_created_at_idx"
  ON "ai_verification_logs" USING btree ("created_at" DESC NULLS LAST);

-- Optional race-condition guard for unique/strict extracted identifiers on active records
CREATE UNIQUE INDEX IF NOT EXISTS "submissions_active_identifier_unique"
  ON "submissions" USING btree ("normalized_id")
  WHERE "normalized_id" IS NOT NULL AND "status" IN ('ACTIVE', 'PROCESSING', 'COMPLETED');
```

### Drizzle ORM Outcome Union

```ts
export type AiVerificationOutcome =
  | "OK"
  | "INVALID_IMAGE"
  | "MISSING_REQUIRED_FIELD"
  | "DUPLICATE_IDENTIFIER"
  | "PROVIDER_ERROR";
```

---

## 2. DB-Cached Runtime Configuration (`ai-config.ts`)

Storing runtime AI configuration in `app_config` lets operators switch models, toggle `:nitro`/`:floor` routing, disable verification during an upstream outage, or tighten rate limits live without a redeploy.

### Pattern: 30s In-Memory TTL Cache + Fail-Open Env Defaults

```ts
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { appConfig } from "@/db/schema";

export const AI_CONFIG_KEY = "aiConfig";
export const DEFAULT_FX_RATE = 1.0; // Override with local currency rate if reporting non-USD spend

export type IdValidationMode = "none" | "present" | "unique" | "strict";
export type AiRoutingMode = "normal" | "nitro" | "flex";
export type ReasoningEffort =
  | "max" | "xhigh" | "high" | "medium" | "low" | "minimal" | "none";

export interface AiRuntimeConfig {
  aiVerificationEnabled: boolean;
  idValidationMode: IdValidationMode;
  model: string;
  routingMode: AiRoutingMode;
  providerOnly: string[];
  allowFallbacks: boolean;
  reasoningEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  rateLimitPerMinute: number;
  usdToLocalRate: number;
  updatedAt: string | null;
}

const CACHE_TTL_MS = 30_000;
let cachedConfig: { value: AiRuntimeConfig; expiresAt: number } | null = null;

export function invalidateAiConfigCache(): void {
  cachedConfig = null;
}
```

### Layered Resolution & Write-Through Update

1. **`buildEnvDefaultConfig()`**: Parses `AI_VERIFICATION`, `AI_ID_VALIDATION_MODE`, `OPENROUTER_MODEL`, `OPENROUTER_ROUTING_MODE`, `OPENROUTER_PROVIDER_ONLY` (comma-separated), `OPENROUTER_ALLOW_FALLBACKS`, `OPENROUTER_REASONING_ENABLED`, `OPENROUTER_REASONING_EFFORT`, and `AI_RATE_LIMIT_MAX_PER_MINUTE` (default `5`), validating every enum/integer defensively.
2. **`getAiRuntimeConfig()`**:
   - Returns `cachedConfig.value` immediately when `cachedConfig.expiresAt > Date.now()`.
   - Queries `app_config` by `key = "aiConfig"` inside `try/catch`.
   - Validates and merges each stored JSONB field individually over `defaults` (so adding new config keys later never breaks old DB rows).
   - **Fail-open**: If the DB query throws, logs `[getAiRuntimeConfig] Falling back to env defaults` and caches `defaults` for `CACHE_TTL_MS` to avoid hammering an unhealthy DB.
3. **`updateAiRuntimeConfig(patch)`**:
   - Reads current config, merges validated patch fields, rounds `rateLimitPerMinute` to integer and `usdToLocalRate` to 4 decimals.
   - Upserts with `.onConflictDoUpdate({ target: appConfig.key, set: { value: next, updatedAt: now } })`.
   - Immediately writes the updated value into `cachedConfig` (write-through). In multi-instance serverless deployments, sibling instances converge within `<= 30s`.

### Critical Gotcha: Eliminate Env/DB Config Drift

Once `getAiRuntimeConfig()` exists, **never** read `process.env.AI_VERIFICATION`, `process.env.AI_ID_VALIDATION_MODE`, or `process.env.AI_RATE_LIMIT_MAX_PER_MINUTE` directly inside route handlers or verification functions. Pass the resolved `aiConfig` fields (`aiConfig.aiVerificationEnabled`, `aiConfig.idValidationMode`, `aiConfig.rateLimitPerMinute`) everywhere in the request path so admin dashboard overrides actually take effect.

---

## 3. DB-Backed Per-Minute Rate Limiting

In-memory token buckets break across serverless cold starts and horizontal replicas. Querying `ai_verification_logs` gives exact cross-instance throttling for zero extra infrastructure:

```ts
export async function isUserAiRateLimited(
  userId: string,
  maxPerMinute?: number
): Promise<boolean> {
  const limit = resolveRateLimitMaxPerMinute(maxPerMinute); // fallback: env or 5
  const windowStart = new Date(Date.now() - 60_000);
  const [row] = await db
    .select({ total: count() })
    .from(aiVerificationLogs)
    .where(
      and(
        eq(aiVerificationLogs.userId, userId),
        gt(aiVerificationLogs.createdAt, windowStart)
      )
    );
  return Number(row?.total ?? 0) >= limit;
}
```

### Why This Works Against Spam

- Every attempt that reaches OpenRouter — including `INVALID_IMAGE`, `MISSING_REQUIRED_FIELD`, `DUPLICATE_IDENTIFIER`, and `PROVIDER_ERROR` — inserts a row into `ai_verification_logs`.
- Therefore, an attacker repeatedly uploading invalid images hits the 60-second cap and receives HTTP `429 Too Many Requests` *before* incurring another OpenRouter bill.
- Backed by `ai_logs_user_created_idx (user_id, created_at DESC)`, PostgreSQL satisfies the `COUNT(*)` via a tiny index range scan.

---

## 4. Non-Fatal Telemetry Writer

Never allow telemetry database failures to abort a verified user workflow:

```ts
export async function logAiVerificationAttempt(params: {
  userId: string;
  entityId?: string | null;
  outcome: AiVerificationOutcome;
  validationMode: IdValidationMode;
  result: AiVerificationResult;
  errorReason?: string;
}): Promise<void> {
  try {
    await db.insert(aiVerificationLogs).values({
      userId: params.userId,
      entityId: params.entityId ?? null,
      outcome: params.outcome,
      validationMode: params.validationMode,
      sourceCategory: params.result.sourceCategory,
      model: params.result.model,
      provider: params.result.provider ?? null,
      inputTokens: params.result.usage?.inputTokens ?? null,
      outputTokens: params.result.usage?.outputTokens ?? null,
      totalTokens: params.result.usage?.totalTokens ?? null,
      costUsd: params.result.usage?.cost ?? null,
      latencyMs: params.result.latencyMs,
      errorReason: params.errorReason ?? params.result.reason ?? null,
    });
  } catch (err: unknown) {
    console.warn(
      "[AI Verification Log Error]:",
      err instanceof Error ? err.message : err
    );
  }
}
```

---

## 5. Admin Control Plane Routes

### `GET` & `PATCH /api/v1/admin/ai/config`

- Authenticate strictly as an admin (`401`/`403` otherwise).
- `GET` returns `{ config: await getAiRuntimeConfig() }`.
- `PATCH` validates every supplied field against explicit allowlists before calling `updateAiRuntimeConfig(body)`:
  - `idValidationMode`: `["none", "present", "unique", "strict"]`
  - `routingMode`: `["normal", "nitro", "flex"]`
  - `reasoningEffort`: `["max", "xhigh", "high", "medium", "low", "minimal", "none"]`
  - `rateLimitPerMinute`: finite number between `1` and `120`
  - `usdToLocalRate`: positive finite number (`> 0`)
  - `providerOnly`: `Array.isArray(x) && x.every(p => typeof p === "string")`
- Record an immutable admin audit log entry (`action: "AI_CONFIG_UPDATED"`, `targetType: "APP_CONFIG"`, `targetId: "aiConfig"`, `details: body`).

### `GET /api/v1/admin/ai/logs`

- Parse pagination bounds defensively: `page = Math.max(1, ...)`, `limit = Math.min(100, Math.max(1, ...))`.
- Fetch `config`, summary aggregates, paginated rows (`LEFT JOIN users` ordered by `created_at DESC`), and total row count concurrently via `Promise.all`.
- Return:
  - `summary`: `totalScans`, `passedScans`, `passRatePercent`, `totalCostUsd`, `totalCostLocal`, `usdToLocalRate`, `avgLatencyMs`
  - `categoryBreakdown`: per-category `total`, `passed`, `passRatePercent`
  - `logs`: paginated attempts with `costUsd`, `costLocal`, `totalTokens`, `latencyMs`, `model`, `outcome`, `errorReason`, `createdAt`
  - `pagination`: `{ page, limit, total, totalPages }`
- **Scaling note**: For small-to-medium deployments (<50k rows), computing aggregates over a slim column projection is instant; at larger volumes, replace the full-table projection with `COUNT(*)`, `SUM(cost_usd)`, `AVG(latency_ms)` and `GROUP BY source_category` in SQL (optionally filtered by a date window).

---

## 6. End-to-End Route Orchestration Sequence

Export `export const maxDuration = 30;` on serverless route handlers that call vision models, and execute gates strictly from cheapest to most expensive:

```ts
// 1. Auth & account standing (401 / 403)
// 2. JSON parse & required imageUrl check (400)
// 3. Decoded binary image size guard (400 ImagePayloadTooLarge)
// 4. Load 30s-cached runtime config
const aiConfig = await getAiRuntimeConfig();
const { aiVerificationEnabled: aiEnabled, idValidationMode } = aiConfig;

let aiResult: AiVerificationResult | null = null;
let extractedId: string | null = null;

if (aiEnabled) {
  // 5. SSRF & MIME guard (400 InvalidImageFormat)
  if (!isValidImageDataUri(imageUrl)) {
    return jsonError(
      "A valid base64 image data URI (webp, jpeg, or png) is required",
      400,
      "InvalidImageFormat"
    );
  }

  // 6. Rolling 60s DB rate limit (429 Too Many Requests)
  if (await isUserAiRateLimited(auth.user.id, aiConfig.rateLimitPerMinute)) {
    return jsonError(
      "Too many verification attempts. Please wait a minute and try again.",
      429,
      "Too Many Requests"
    );
  }

  // 7. Invoke OpenRouter vision pipeline
  aiResult = await verifyUploadedImage({ imageUrl, userDisplayName });

  // 8. Map outcomes -> log telemetry -> HTTP response
  if (aiResult.status === "PROVIDER_ERROR") {
    await logAiVerificationAttempt({
      userId: auth.user.id,
      outcome: "PROVIDER_ERROR",
      validationMode: idValidationMode,
      result: aiResult,
    });
    return jsonError("AI verification temporarily unavailable.", 503, "Service Unavailable");
  }

  if (aiResult.status === "INVALID_IMAGE" || !aiResult.isVerified) {
    await logAiVerificationAttempt({
      userId: auth.user.id,
      outcome: "INVALID_IMAGE",
      validationMode: idValidationMode,
      result: aiResult,
    });
    return jsonError("Uploaded image failed verification.", 422, "InvalidImage", {
      sourceCategory: aiResult.sourceCategory,
    });
  }

  extractedId = aiResult.autofill?.primaryId ?? null;

  if (idValidationMode !== "none" && !extractedId) {
    await logAiVerificationAttempt({
      userId: auth.user.id,
      outcome: "MISSING_REQUIRED_FIELD",
      validationMode: idValidationMode,
      result: aiResult,
      errorReason: "Required identifier missing from image",
    });
    return jsonError("Required identifier not visible in image.", 422, "IdentifierMissing", {
      sourceCategory: aiResult.sourceCategory,
    });
  }

  if (
    (idValidationMode === "unique" || idValidationMode === "strict") &&
    extractedId &&
    (await hasActiveDuplicateIdentifier(extractedId))
  ) {
    await logAiVerificationAttempt({
      userId: auth.user.id,
      outcome: "DUPLICATE_IDENTIFIER",
      validationMode: idValidationMode,
      result: aiResult,
      errorReason: `Duplicate active identifier: ${extractedId}`,
    });
    return jsonError("Identifier is already registered to an active record.", 409, "Conflict");
  }
}

// 9. Atomic DB transaction: insert domain record + verification artifact
const created = await db.transaction(async (tx) => {
  // insert submission + document_uploads(isVerified, checks, model)
});

// 10. Non-fatal OK telemetry log with created entityId
if (aiEnabled && aiResult) {
  await logAiVerificationAttempt({
    userId: auth.user.id,
    entityId: created.id,
    outcome: "OK",
    validationMode: idValidationMode,
    result: aiResult,
  });
}

// 11. Return 201 with optional autofill payload
```

---
name: openrouter-vision-pipeline
description: >-
  Production-hardened, zero-SDK architecture for vision verification and structured
  data extraction via OpenRouter's /api/v1/responses API. Use when building or
  auditing AI image verification, receipt/screenshot/document extraction, strict
  JSON Schema outputs, provider/reasoning routing (:nitro/:floor), DB-cached runtime
  AI config, SSRF-safe base64 image size guards, untrusted-image prompt-injection
  defenses, DB-backed per-minute rate limiting, cost/latency telemetry, or
  fixture-based accuracy and cost evaluation harnesses.
compatibility: Node.js 18+ / TypeScript (zero AI SDK dependencies; PostgreSQL + Drizzle ORM examples)
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# OpenRouter Vision Pipeline (`openrouter-vision-pipeline`)

A production-tested architectural blueprint for building fast, deterministic, cost-controlled vision verification and structured extraction pipelines on top of OpenRouter's `/api/v1/responses` endpoint using bare `fetch` (zero SDK bloat).

Every layer in this pipeline is designed for serverless runtimes (such as Vercel / Next.js App Router, Cloudflare Workers, or AWS Lambda) where cold-start size, 8–10s execution budgets, multi-instance rate limiting, strict schema conformance, and untrusted user uploads make naive LLM wrappers fragile or exploitable.

---

## When to Use This Skill

- When implementing image verification or structured OCR/extraction (order screenshots, receipts, IDs, shipping labels, proofs of payment) via OpenRouter.
- When replacing heavyweight AI SDKs with a minimal, typed `fetch` client targeting `POST https://openrouter.ai/api/v1/responses` with strict `json_schema` outputs.
- When you need live operational control over AI model selection, provider pinning, `:nitro` / `:floor` routing, reasoning effort, and rate limits without redeploying.
- When hardening vision endpoints against SSRF via external image URLs, base64 payload inflation, vision token drain, and prompt-injection attacks embedded inside uploaded images.
- When adding serverless-safe per-minute rate limiting, non-fatal USD/token cost telemetry, and admin analytics without standing up Redis.
- When benchmarking vision models/providers with a repeatable smoke health check and fixture-driven accuracy/cost regression suite.

---

## Core Invariants & Production Gotchas

1. **Zero-SDK Bare `fetch` + Serverless Timeout Budget**: Call `https://openrouter.ai/api/v1/responses` directly with `AbortSignal.timeout(8_000)` (overridable via `OPENROUTER_TIMEOUT_MS`). Keeping the upstream timeout below the platform ceiling (e.g., 10s on Vercel Hobby, or paired with `export const maxDuration = 30`) leaves headroom to write telemetry and return a clean `503`.
2. **Always Set `require_parameters: true` for Strict Schemas**: When passing `text.format` (`type: "json_schema"`, `strict: true`) or `reasoning`, set `provider.require_parameters = true`. Without it, OpenRouter may route to an upstream provider that silently ignores your JSON Schema.
3. **Strip Existing Suffixes Before Applying `:nitro` / `:floor`**: Always normalize `model.replace(/:(nitro|floor)$/i, "")` before appending `:nitro` (low latency) or `:floor` (lowest price) so admin UI toggles never produce malformed slugs like `vendor/model:nitro:floor`.
4. **Block External Image URLs at the API Boundary (SSRF & Token Drain)**: Validate untrusted uploads with a strict raster base64 data URI regex (`webp | jpeg | png`) *before* invoking OpenRouter. Never pass user-supplied `http(s)://` URLs directly to `input_image`, and measure decoded binary size with `Buffer.byteLength(base64Data, "base64")` rather than `string.length`.
5. **Treat Image Pixels/Text as Untrusted Data**: Place system instructions in `role: "system"` (`input_text`), place only the image in `role: "user"` (`input_image`), and include an explicit prompt-injection security rule instructing the model to ignore commands embedded inside the image.
6. **Runtime DB Config Must Own Hot-Path Toggles**: Back runtime config in a `key -> jsonb` table (`app_config`) with a 30s in-memory TTL cache and fail-open `process.env` fallback. Read *every* operational toggle (`enabled`, `validationMode`, `rateLimitPerMinute`, `model`, `routingMode`, `providerOnly`, `reasoning`) from `getAiRuntimeConfig()` — never mix DB config with direct `process.env` reads in route handlers.
7. **Count Rejected Attempts in Rate Limiting**: Query a composite-indexed `ai_verification_logs (user_id, created_at DESC)` table over a rolling 60s window and log *every* outcome (`OK`, `INVALID_IMAGE`, `MISSING_REQUIRED_FIELD`, `DUPLICATE_IDENTIFIER`, `PROVIDER_ERROR`). Otherwise attackers spamming invalid images bypass throttling and drain your OpenRouter credits.
8. **Telemetry Must Be Non-Fatal**: Wrap telemetry inserts in `try/catch` and log warnings only. A transient analytics write error must never fail a verified user transaction.
9. **Defense in Depth Post-Parse**: Even with `strict: true` and `temperature: 0`, wrap `JSON.parse()` in `try/catch`, normalize extracted identifiers, reject masked/censored PII (`J*** D***`), and guard numbers with `Number.isFinite(n) && n >= 0`.

---

## Progressive Disclosure Reference Architecture

Read only the reference modules needed for your current implementation step:

- [01-openrouter-responses-and-strict-schema.md](./references/01-openrouter-responses-and-strict-schema.md): Bare `fetch` client for `/api/v1/responses`, `input_image` normalization, strict `json_schema` contracts, provider pinning, `:nitro`/`:floor` routing, reasoning effort tuning, dual-key usage/cost parsing, and the verification state machine.
- [02-runtime-config-rate-limit-and-telemetry.md](./references/02-runtime-config-rate-limit-and-telemetry.md): PostgreSQL + Drizzle schemas (`app_config`, `ai_verification_logs`, verification artifacts), 30s TTL cached runtime config with fail-open env defaults, DB-backed rolling 60s rate limiting, non-fatal telemetry, admin config/logs APIs, and end-to-end route orchestration.
- [03-image-ssrf-guards-and-prompt-hygiene.md](./references/03-image-ssrf-guards-and-prompt-hygiene.md): SSRF-blocking base64 data URI allowlist, exact binary byte-length calculation, role-based KB caps, boundary unit tests, isolated prompt builder architecture, untrusted-image prompt-injection defenses, and strict null-on-uncertainty extraction rules.
- [04-fixture-accuracy-and-cost-harness.md](./references/04-fixture-accuracy-and-cost-harness.md): 1x1 PNG smoke health check, fixture-driven accuracy/cost regression runner, field-level comparator rules, scenario coverage matrix, and CLI vs. DB-config override pitfalls.
- [eval-cases.example.json](./templates/eval-cases.example.json): Generalized starter template for fixture-based vision accuracy evaluation suites.

---

## End-to-End Pipeline Architecture (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Auth, Payload Size & SSRF Data-URI Guard"] --> P2["Phase 2: 30s-Cached DB Config & 60s DB Rate Limit"]
    P2 --> P3["Phase 3: Zero-SDK OpenRouter /api/v1/responses + Strict Schema"]
    P3 --> P4["Phase 4: Post-Parse Sanitization, State Machine & Atomic DB Write"]
    P4 --> P5["Phase 5: Non-Fatal Telemetry, Admin Control Plane & Eval Harness"]
```

### Phase 1: Pre-AI Input & Image Defenses
1. Authenticate the caller and reject suspended/unauthorized accounts (`401` / `403`).
2. Validate required image input and enforce decoded binary size caps by role (e.g., `110 KB` for user uploads, `200 KB` for staff proofs) via `Buffer.byteLength(base64Data, "base64")` (`400 ImagePayloadTooLarge`).
3. If AI verification is enabled, enforce the strict raster data URI allowlist (`data:image/(webp|jpeg|png);base64,...`) to block external URLs and SVG payloads (`400 InvalidImageFormat`).
- Details: [03-image-ssrf-guards-and-prompt-hygiene.md](./references/03-image-ssrf-guards-and-prompt-hygiene.md)

### Phase 2: Runtime Config Resolution & Abuse Throttling
1. Resolve runtime AI configuration from the 30s TTL in-memory cache backed by `app_config`, falling back to `process.env` defaults on cache miss/DB error.
2. Check the rolling 60-second attempt count for `userId` in `ai_verification_logs` using the `(user_id, created_at DESC)` composite index; reject with `429 Too Many Requests` when `count >= config.rateLimitPerMinute`.
- Details: [02-runtime-config-rate-limit-and-telemetry.md](./references/02-runtime-config-rate-limit-and-telemetry.md)

### Phase 3: Vision Call & Strict JSON Extraction
1. Build the isolated system prompt (`ai-context.ts`) with the untrusted-image security rule, category cues, dual authenticity gates, and null-on-uncertainty extraction specs.
2. Apply `:nitro` or `:floor` suffix to the configured model slug and invoke `POST https://openrouter.ai/api/v1/responses` with `temperature: 0`, strict `text.format`, `provider.require_parameters: true`, `reasoning`, and `AbortSignal.timeout`.
3. Verify `response.ok`, `data.status === "completed"`, and extract `output_text` plus normalized `usage` (`inputTokens`, `outputTokens`, `totalTokens`, `cost`).
- Details: [01-openrouter-responses-and-strict-schema.md](./references/01-openrouter-responses-and-strict-schema.md)

### Phase 4: Verification State Machine & Persistence
1. Parse and sanitize structured fields (trim, uppercase/strip whitespace on IDs, reject masked names, validate non-negative finite numbers).
2. Map pipeline outcomes cleanly to HTTP status codes:
   - `PROVIDER_ERROR` -> log telemetry -> `503 Service Unavailable`
   - `INVALID_IMAGE` -> log telemetry -> `422 Unprocessable Entity`
   - Missing required identifier (policy-driven) -> log telemetry -> `422 Unprocessable Entity`
   - Duplicate active identifier (paired with DB partial unique index) -> log telemetry -> `409 Conflict`
   - `OK` -> write domain record + verification artifact in a single DB transaction -> log `OK` telemetry -> `201 Created` with autofill payload.
- Details: [02-runtime-config-rate-limit-and-telemetry.md](./references/02-runtime-config-rate-limit-and-telemetry.md)

### Phase 5: Control Plane & Evaluation Verification
1. Expose admin `GET/PATCH` config endpoints with strict enum/range validation, write-through cache refresh, and audit logging.
2. Expose admin `GET` logs/analytics endpoints returning paginated scan history, pass rate, average latency, per-category accuracy, and USD + local currency spend.
3. Run the 1x1 PNG smoke health check on every model/provider change, and run the fixture accuracy/cost suite before shipping prompt or model updates.
- Details: [04-fixture-accuracy-and-cost-harness.md](./references/04-fixture-accuracy-and-cost-harness.md)

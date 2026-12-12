# OpenRouter Responses API & Strict Schema Client

This reference codifies the zero-SDK HTTP client for `POST https://openrouter.ai/api/v1/responses`, structured output schema rules, provider/reasoning controls, routing suffixes, usage/cost extraction, and the downstream verification state machine.

---

## 1. Zero-SDK Client Design (`openrouter.ts`)

Using native Node.js 18+ `fetch` and `AbortSignal.timeout` eliminates SDK bundle weight, version churn, and hidden retries that exceed serverless execution budgets.

### Core Types

```ts
export type OpenRouterJsonSchemaFormat = {
  readonly type: "json_schema";
  readonly name: string;
  readonly strict: boolean;
  readonly schema: Record<string, unknown>;
};

export type OpenRouterProviderConfig = {
  readonly only?: readonly string[];
  readonly allow_fallbacks?: boolean;
  readonly require_parameters?: boolean;
};

export type OpenRouterReasoningEffort =
  | "max"
  | "xhigh"
  | "high"
  | "medium"
  | "low"
  | "minimal"
  | "none";

export type OpenRouterReasoningConfig = {
  readonly enabled?: boolean;
  readonly effort?: OpenRouterReasoningEffort;
};

export type OpenRouterImageRequest = {
  readonly model: string;
  readonly prompt: string;
  readonly imageUrl: string;
  readonly detail?: "auto" | "low" | "high";
  readonly format?: OpenRouterJsonSchemaFormat;
  readonly provider?: OpenRouterProviderConfig;
  readonly reasoning?: OpenRouterReasoningConfig;
  readonly temperature?: number;
  readonly timeoutMs?: number;
};

export type OpenRouterUsage = {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly cost?: number | null;
};

export type OpenRouterCallResult =
  | {
      readonly ok: true;
      readonly model: string;
      readonly provider?: string;
      readonly usage?: OpenRouterUsage;
      readonly text: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly status?: number;
    };
```

### Complete Client Implementation

```ts
const OPENROUTER_RESPONSES_URL = "https://openrouter.ai/api/v1/responses";
const DEFAULT_TIMEOUT_MS = 8_000; // Fits within a 10s serverless budget; override via OPENROUTER_TIMEOUT_MS

function resolveTimeoutMs(explicitTimeoutMs?: number): number {
  if (typeof explicitTimeoutMs === "number" && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  const envVal = process.env.OPENROUTER_TIMEOUT_MS?.trim();
  const parsed = envVal ? parseInt(envVal, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

type OpenRouterResponsePayload = {
  model?: string;
  provider?: string;
  status?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
  } | null;
  error?: { message?: string } | null;
  output?: Array<{
    type?: string;
    content?: Array<{
      type?: string;
      text?: string;
    }>;
  }>;
};

/**
 * Transport-layer normalizer: ensures raw base64 becomes a JPEG data URI.
 * NOTE: Untrusted caller inputs must still pass isValidImageDataUri() BEFORE calling this client.
 */
function normalizeImageInput(imageUrl: string): string {
  const trimmed = imageUrl.trim();
  if (/^(https?:\/\/|data:image\/)/i.test(trimmed)) {
    return trimmed;
  }
  return `data:image/jpeg;base64,${trimmed.replace(/\s+/g, "")}`;
}

export async function callOpenRouterWithImage(
  req: OpenRouterImageRequest
): Promise<OpenRouterCallResult> {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    return { ok: false, error: "OPENROUTER_API_KEY is not configured" };
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  if (process.env.OPENROUTER_SITE_URL) {
    headers["HTTP-Referer"] = process.env.OPENROUTER_SITE_URL;
  }
  if (process.env.OPENROUTER_SITE_NAME) {
    headers["X-OpenRouter-Title"] = process.env.OPENROUTER_SITE_NAME;
  }

  const body: Record<string, unknown> = {
    model: req.model,
    input: [
      {
        role: "system",
        content: [{ type: "input_text", text: req.prompt }],
      },
      {
        role: "user",
        content: [
          {
            type: "input_image",
            image_url: normalizeImageInput(req.imageUrl),
            detail: req.detail ?? "auto",
          },
        ],
      },
    ],
  };

  if (req.format) body.text = { format: req.format };
  if (req.provider) body.provider = req.provider;
  if (req.reasoning) body.reasoning = req.reasoning;
  if (typeof req.temperature === "number") body.temperature = req.temperature;

  let response: Response;
  try {
    response = await fetch(OPENROUTER_RESPONSES_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(resolveTimeoutMs(req.timeoutMs)),
    });
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "OpenRouter request failed",
    };
  }

  let data: OpenRouterResponsePayload;
  try {
    data = (await response.json()) as OpenRouterResponsePayload;
  } catch {
    return {
      ok: false,
      status: response.status,
      error: `Invalid JSON response from OpenRouter (HTTP ${response.status})`,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      error: data.error?.message ?? `OpenRouter returned HTTP ${response.status}`,
    };
  }

  if (data.status !== "completed") {
    return {
      ok: false,
      status: response.status,
      error:
        data.error?.message ??
        `OpenRouter response ended with status: ${data.status ?? "unknown"}`,
    };
  }

  const message = data.output?.find((item) => item.type === "message");
  const outputText = message?.content?.find(
    (part) => part.type === "output_text"
  )?.text;

  if (!outputText) {
    return {
      ok: false,
      status: response.status,
      error: "OpenRouter response did not contain output_text",
    };
  }

  const inputTokens =
    data.usage?.input_tokens ?? data.usage?.prompt_tokens ?? null;
  const outputTokens =
    data.usage?.output_tokens ?? data.usage?.completion_tokens ?? null;
  const totalTokens =
    data.usage?.total_tokens ??
    (inputTokens !== null && outputTokens !== null
      ? inputTokens + outputTokens
      : null);

  return {
    ok: true,
    model: data.model ?? req.model,
    provider: data.provider,
    usage: data.usage
      ? {
          inputTokens,
          outputTokens,
          totalTokens,
          cost: data.usage.cost ?? null,
        }
      : undefined,
    text: outputText,
  };
}
```

### Critical Client Invariants

- **Never throw from the transport wrapper**: Return a discriminated union (`OpenRouterCallResult`) so the orchestrator can deterministically record `PROVIDER_ERROR` telemetry and return `503`.
- **Check `data.status === "completed"` separately from `response.ok`**: OpenRouter's Responses API can return HTTP `200` with `status: "incomplete"` or `"failed"` (e.g., max tokens or content filter).
- **Normalize both usage key conventions**: Some upstream providers populate `input_tokens`/`output_tokens` while others return `prompt_tokens`/`completion_tokens`. Always coalesce both and compute `totalTokens` if omitted.
- **Role isolation**: Always put the prompt in `role: "system"` (`input_text`) and the untrusted image in `role: "user"` (`input_image`). Never concatenate untrusted user-controlled strings into the system prompt.

---

## 2. Strict JSON Schema Format (`text.format`)

OpenRouter's Responses API accepts structured output constraints under `body.text = { format }`.

```ts
const VERIFICATION_SCHEMA_FORMAT: OpenRouterJsonSchemaFormat = {
  type: "json_schema",
  name: "document_screenshot_verification",
  strict: true,
  schema: {
    type: "object",
    properties: {
      isTargetDocument: { type: "boolean" },
      hasRealMetadata: { type: "boolean" },
      sourceCategory: {
        type: "string",
        enum: ["platform_a", "platform_b", "platform_c", "unknown"],
      },
      primaryId_strict: { type: ["string", "null"] },
      primaryId_similar: { type: ["string", "null"] },
      itemTitle: { type: ["string", "null"] },
      recipientName: { type: ["string", "null"] },
      amount: { type: ["number", "null"] },
    },
    required: [
      "isTargetDocument",
      "hasRealMetadata",
      "sourceCategory",
      "primaryId_strict",
      "primaryId_similar",
      "itemTitle",
      "recipientName",
      "amount",
    ],
    additionalProperties: false,
  },
};
```

### Strict Mode Schema Rules (Preventing 400 Upstream Rejections)

1. **`required` must list every key in `properties`**: Strict JSON Schema validators reject schemas with optional keys omitted from `required`.
2. **Express optional values as nullable unions**: Use `{ type: ["string", "null"] }` or `{ type: ["number", "null"] }` instead of omitting from `required`.
3. **Always set `additionalProperties: false`**: Required by strict structured-output grammars on OpenRouter providers.
4. **Always pair with `provider.require_parameters: true`**: Guarantees OpenRouter filters out providers that do not enforce `text.format` / `json_schema`.
5. **Pair with `temperature: 0`**: Maximizes repeatability for verification gates and regression suites.

---

## 3. Routing Suffixes, Provider Pinning & Reasoning Controls

### Model Routing Suffixes (`applyRoutingMode`)

OpenRouter supports model slug suffixes (`:nitro` for highest throughput/lowest latency, `:floor` for lowest cost). Always strip any pre-existing suffix first so runtime config updates remain idempotent:

```ts
export type AiRoutingMode = "normal" | "nitro" | "flex";

export function applyRoutingMode(model: string, routingMode: AiRoutingMode): string {
  const base = model.replace(/:(nitro|floor)$/i, "");
  if (routingMode === "nitro") return `${base}:nitro`;
  if (routingMode === "flex") return `${base}:floor`;
  return base;
}
```

### Provider & Reasoning Parameters

```ts
const response = await callOpenRouterWithImage({
  model: applyRoutingMode(config.model.trim(), config.routingMode),
  prompt: buildVerificationContext(),
  imageUrl: input.imageUrl,
  format: VERIFICATION_SCHEMA_FORMAT,
  provider: {
    ...(config.providerOnly.length ? { only: config.providerOnly } : {}),
    allow_fallbacks: config.allowFallbacks,
    require_parameters: true,
  },
  reasoning: {
    enabled: config.reasoningEnabled,
    effort: config.reasoningEffort,
  },
  temperature: 0,
});
```

| Tuning Knob | Recommended Production Default | Why |
| :--- | :--- | :--- |
| `provider.only` | Pin verified quantized/fast provider (e.g., `["vendor/fp8"]`) | Avoids silent routing to slower or schema-buggy providers |
| `provider.allow_fallbacks` | `false` when pinned, `true` when optimizing availability | Prevents unexpected cost spikes or latency regressions |
| `provider.require_parameters` | `true` (always) | Enforces strict `json_schema` and `reasoning` support |
| `reasoning.effort` | `"none"` or `"minimal"` for extraction | Hybrid reasoning models can burn 5–15s on chain-of-thought and hit the 8s timeout unless effort is clamped |
| `temperature` | `0` | Deterministic extraction and consistent CI fixture scores |

---

## 4. Verification State Machine & Post-Parse Sanitization

Wrap the client call in a domain-level verification function that tracks end-to-end latency, enforces runtime enablement, parses JSON safely, and sanitizes every extracted field before returning it to the route handler.

```ts
export type AiVerificationStatus =
  | "OK"
  | "INVALID_IMAGE"
  | "PROVIDER_ERROR"
  | "DISABLED";

export type AiVerificationResult = {
  readonly status: AiVerificationStatus;
  readonly isVerified: boolean;
  readonly checks: DocumentVerificationChecks | null;
  readonly model: string | null;
  readonly provider?: string;
  readonly usage?: OpenRouterUsage;
  readonly autofill: DocumentAutofill | null;
  readonly sourceCategory: SourceCategory;
  readonly latencyMs: number;
  readonly reason?: string;
};
```

### Post-Parse Defenses (Never Trust Raw Model Output)

1. **Guarded `JSON.parse`**: Even under `strict: true`, wrap `JSON.parse(response.text)` in `try/catch`. On parse failure, return `status: "PROVIDER_ERROR"` **while preserving `model`, `provider`, `usage`, and `latencyMs`** so the failed billable call is still captured in cost telemetry.
2. **Identifier Normalization**: Strip all whitespace and uppercase (`rawId.replace(/\s+/g, "").toUpperCase()`) so downstream uniqueness checks and database indexes match consistently.
3. **Field-Specific Sanitization**:
   - Trim strings and coalesce empty strings to `null`.
   - Run person names through an alpha-name validator (rejecting masked strings like `J*** D***` or stray punctuation).
   - Validate numbers with `typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : null`.
4. **Dual Authenticity Gate**: Compute `isVerified = Boolean(parsed.isTargetDocument && parsed.hasRealMetadata)` and return `status: isVerified ? "OK" : "INVALID_IMAGE"`.
5. **Lock Policy Flag**: Derive client-facing immutability flags (e.g., `primaryIdLocked = config.idValidationMode === "strict" && Boolean(primaryId)`) inside the verifier so both the saved artifact (`checks`) and API autofill payload stay consistent.

---

## 5. Failure Mode Checklist

| Failure Mode | Detection | Pipeline Behavior |
| :--- | :--- | :--- |
| Missing `OPENROUTER_API_KEY` or empty `model` | Pre-fetch guard | Return `PROVIDER_ERROR` immediately (0ms network wait) |
| Upstream timeout (>8s) | `AbortSignal.timeout` throws `TimeoutError` | Caught -> `PROVIDER_ERROR` -> logged -> HTTP `503` |
| Gateway HTML / 502 non-JSON body | `response.json()` throws | Caught -> `PROVIDER_ERROR` with HTTP status -> HTTP `503` |
| HTTP 200 with `status !== "completed"` | Explicit status check | `PROVIDER_ERROR` -> logged -> HTTP `503` |
| Provider ignores schema / malformed JSON | `JSON.parse()` throws | `PROVIDER_ERROR` with usage/cost preserved -> HTTP `503` |
| Non-document or blurred image | `!isTargetDocument || !hasRealMetadata` | `INVALID_IMAGE` -> logged (burns rate-limit quota) -> HTTP `422` |

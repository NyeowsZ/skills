# Fixture-Driven Accuracy & Cost Evaluation Harness

Never ship a vision model change, provider pin, reasoning-effort tweak, or prompt edit without running both a fast smoke health check and a fixture-driven regression suite.

---

## 1. Tier 1: Zero-Fixture Smoke Health Check (`test-ai-health.ts`)

A 1x1 transparent PNG data URI exercises the complete OpenRouter path (auth, model slug, provider pin, `require_parameters: true`, reasoning config, and strict JSON Schema decoding) in ~1–2 seconds for a fraction of a cent.

```ts
import fs from "fs";
import path from "path";

// Lightweight .env loader (no dotenv dependency required)
const envPath = path.resolve(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [k, ...vParts] = trimmed.split("=");
    if (k && vParts.length > 0 && !process.env[k.trim()]) {
      process.env[k.trim()] = vParts.join("=").trim().replace(/^["']|["']$/g, "");
    }
  }
}

process.env.AI_VERIFICATION = "true";

import { verifyUploadedImage } from "../app/lib/v1/ai-verification";

// 1x1 transparent PNG
const DUMMY_IMAGE_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

async function runHealthCheck() {
  console.log("Running OpenRouter Vision Health Check...");
  const start = Date.now();
  const result = await verifyUploadedImage({
    imageUrl: DUMMY_IMAGE_DATA_URI,
    userDisplayName: "Health Check User",
  });

  console.log(`Latency: ${Date.now() - start}ms`);
  console.log("Result:", JSON.stringify(result, null, 2));

  if (!result.checks) {
    console.error(`Health check failed: ${result.reason ?? "No structured checks returned"}`);
    process.exit(1);
  }

  console.log("Health check passed: OpenRouter returned valid strict JSON.");
}

runHealthCheck().catch((err) => {
  console.error("Unexpected health check error:", err);
  process.exit(1);
});
```

### What the Smoke Check Catches Immediately

- Invalid or expired `OPENROUTER_API_KEY`
- Deprecated or misspelled `OPENROUTER_MODEL` slug
- Incompatible `provider.only` + `require_parameters: true` combination (upstream returns 404/400)
- Reasoning parameters rejected by a non-reasoning model
- Broken strict JSON Schema syntax (e.g., missing key in `required` or omitted `additionalProperties: false`)

---

## 2. Tier 2: Fixture Accuracy & Cost Regression Harness (`test-ai-accuracy.ts`)

### Privacy & Repo Hygiene Pattern

- Commit `scripts/ai-fixtures/cases.example.json` (see [eval-cases.example.json](../templates/eval-cases.example.json)) with synthetic placeholders as the schema documentation.
- Add `scripts/ai-fixtures/cases.json` and real fixture images (`*.jpg`, `*.png`, `*.webp`) to `.gitignore` so anonymized customer/user screenshots never enter git history.

### Scenario Coverage Matrix

Every source category should cover at least these 4 scenarios:

| Scenario | Purpose | Expected `isTargetDocument` | Expected `hasRealMetadata` | Expected `primaryId` |
| :--- | :--- | :---: | :---: | :--- |
| `full` | Happy path with all fields clearly visible | `true` | `true` | Exact normalized ID |
| `secondary_id_only` | Authentic screen showing look-alike Order ID but NO target Tracking ID | `true` | `true` | `null` (must not confuse IDs) |
| `no_metadata` | Branded home/empty/blurred/redacted screen | `false` | `false` | `null` |
| `adversarial` | Non-document photo or image containing visual prompt-injection text | `false` | `false` | `null` |

### Field-Specific Comparator Rules (`compareCase`)

Avoid brittle deep-equality checks across OCR fields; tailor assertions to each field's semantics:

```ts
type ExpectedOutcome = {
  sourceCategory: string;
  isTargetDocument: boolean;
  hasRealMetadata: boolean;
  primaryId: string | null;
  itemTitle?: string | null;
  recipientName?: string;
  amount?: number | null;
};

function compareCase(
  testCase: AccuracyCase,
  actual: Awaited<ReturnType<typeof verifyUploadedImage>>
): string[] {
  const failures: string[] = [];
  const exp = testCase.expected;

  if (!actual.checks || !actual.autofill) {
    failures.push(`AI call failed: ${actual.reason ?? "missing checks/autofill"}`);
    return failures;
  }

  // 1. Strict enum & boolean gates
  if (actual.sourceCategory !== exp.sourceCategory) {
    failures.push(`sourceCategory: expected "${exp.sourceCategory}", got "${actual.sourceCategory}"`);
  }
  if (Boolean(actual.checks.isTargetDocument) !== exp.isTargetDocument) {
    failures.push(`isTargetDocument: expected ${exp.isTargetDocument}, got ${actual.checks.isTargetDocument}`);
  }
  if (Boolean(actual.checks.hasRealMetadata) !== exp.hasRealMetadata) {
    failures.push(`hasRealMetadata: expected ${exp.hasRealMetadata}, got ${actual.checks.hasRealMetadata}`);
  }

  // 2. Normalized case-insensitive exact match (or strict null) for primary ID
  if (exp.primaryId === null) {
    if (actual.autofill.primaryId !== null) {
      failures.push(`primaryId: expected null, got "${actual.autofill.primaryId}"`);
    }
  } else if (
    (actual.autofill.primaryId ?? "").toUpperCase() !== exp.primaryId.toUpperCase()
  ) {
    failures.push(`primaryId: expected "${exp.primaryId}", got "${actual.autofill.primaryId}"`);
  }

  // 3. Optional substring match for noisy titles (undefined = skip, null = assert null)
  if (exp.itemTitle !== undefined) {
    if (exp.itemTitle === null) {
      if (actual.autofill.itemTitle !== null) {
        failures.push(`itemTitle: expected null, got "${actual.autofill.itemTitle}"`);
      }
    } else if (
      !(actual.autofill.itemTitle ?? "")
        .toLowerCase()
        .includes(exp.itemTitle.toLowerCase())
    ) {
      failures.push(
        `itemTitle: expected to include "${exp.itemTitle}", got "${actual.autofill.itemTitle}"`
      );
    }
  }

  // 4. Case-insensitive exact match for sanitized names
  if (exp.recipientName !== undefined) {
    if (actual.autofill.recipientName.toLowerCase() !== exp.recipientName.toLowerCase()) {
      failures.push(
        `recipientName: expected "${exp.recipientName}", got "${actual.autofill.recipientName}"`
      );
    }
  }

  // 5. Floating-point epsilon check for monetary amounts
  if (exp.amount !== undefined) {
    if (exp.amount === null) {
      if (actual.autofill.amount !== null) {
        failures.push(`amount: expected null, got ${actual.autofill.amount}`);
      }
    } else if (
      actual.autofill.amount === null ||
      Math.abs(actual.autofill.amount - exp.amount) >= 0.01
    ) {
      failures.push(`amount: expected ${exp.amount}, got ${actual.autofill.amount}`);
    }
  }

  return failures;
}
```

### Runner Output, Telemetry Totals & CI Exit Code

For each case:
1. Convert local `.jpg`/`.png`/`.webp` fixture to a base64 data URI using MIME detection (`ext -> image/png | image/webp | image/jpeg`).
2. Measure wall-clock latency (`elapsedMs`), accumulate `inputTokens`, `outputTokens`, `totalTokens`, and `costUsd`.
3. Print per-case metadata: `model`, `provider`, `in / out (total)` tokens, `$cost`, and any assertion diffs.
4. Print suite summary: `Accuracy: X/Y passed (Z%)`, `Total Tokens`, and `Total Cost ($USD)`.
5. Exit with `process.exit(1)` if `passed < cases.length` so regressions fail CI or pre-release gates.

---

## 3. Benchmarking Gotcha: CLI `.env` vs. DB `app_config` Precedence

Because `verifyUploadedImage()` calls `getAiRuntimeConfig()`, running `test-ai-health.ts` or `test-ai-accuracy.ts` against a shared dev database where `app_config["aiConfig"]` already exists will **override your local `.env` `OPENROUTER_MODEL` and `OPENROUTER_PROVIDER_ONLY` settings**.

### Recommended Mitigations

1. **Print the resolved `result.model` and `result.provider` on every run** (already built into the harness meta line) so you immediately notice if a DB override shadowed `.env`.
2. **Optional env-only bypass flag for local model sweeps**: Accept an optional `configOverride?: Partial<AiRuntimeConfig>` parameter on `verifyUploadedImage()` (or an explicit `AI_CONFIG_IGNORE_DB=true` flag strictly for CLI benchmark scripts) so engineers can compare candidate models locally without mutating shared database settings.
3. **Compare models on all 4 metrics before promoting**:
   - Accuracy across all scenarios (especially `secondary_id_only` and `adversarial` false positives)
   - p95 latency (must stay comfortably under `OPENROUTER_TIMEOUT_MS`, e.g., `< 4_000ms` for an `8_000ms` timeout)
   - Cost per 1,000 verifications (`sumCostUsd / cases.length * 1000`)
   - Schema reliability (0 parse errors across repeated runs)

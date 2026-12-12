# 01 — Race-Safe HMAC Email OTP Engine & Rate Limiting

This reference codifies the database schema, cryptographic hashing, rate-limiting, atomic consumption, and rollback patterns for multi-purpose 6-digit email OTPs.

---

## 1. Database Schema & Indexes

Store one row per issued OTP, scoped by `(email, purpose)`. Never store plaintext codes.

```ts
import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

export type EmailVerificationPurpose =
  | "VERIFY_EMAIL"
  | "FORGOT_PASSWORD"
  | "FORGOT_PIN"
  | "CHANGE_PASSWORD"
  | "CHANGE_EMAIL"
  | "UPDATE_PROFILE"
  | "ACCOUNT_DELETION";

export const emailVerificationCodes = pgTable(
  "email_verification_codes",
  {
    id: text("id").primaryKey(), // e.g., UUIDv7 or crypto.randomUUID()
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(), // Always stored normalized (trim + lowercase)
    purpose: text("purpose").$type<EmailVerificationPurpose>().notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(5).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Accelerates latest-OTP lookup, 15m sliding-window count, and active-OTP verification
    index("email_verif_email_purpose_created_idx").on(
      table.email,
      table.purpose,
      table.createdAt.desc()
    ),
    // Accelerates periodic cleanup of expired rows
    index("email_verif_expires_idx").on(table.expiresAt),
  ]
);
```

---

## 2. Purpose-Scoped HMAC-SHA256 & Constant-Time Comparison

Bind the version prefix, normalized email, purpose, and 6-digit code into a single HMAC-SHA256 digest using a server-side secret (`OTP_SECRET` or `JWT_SECRET`).

```ts
import crypto from "node:crypto";

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmailFormat(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getOtpSecret(): string {
  const secret = process.env.OTP_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("FATAL: OTP_SECRET or JWT_SECRET is required for OTP hashing.");
  }
  return secret;
}

export function hashOtpCode(
  email: string,
  purpose: EmailVerificationPurpose,
  code: string
): string {
  return crypto
    .createHmac("sha256", getOtpSecret())
    .update(`otp-v1:${email}:${purpose}:${code}`)
    .digest("hex");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
```

**Why this matters:**
- An attacker who obtains a valid `VERIFY_EMAIL` code cannot replay it against `ACCOUNT_DELETION` or `FORGOT_PASSWORD` because `purpose` is baked into the HMAC input.
- Checking `bufA.length !== bufB.length` before `crypto.timingSafeEqual` prevents `RangeError` if a non-hex string is ever compared.

---

## 3. Configuration & Dev-Only Bypass Flags

Expose tunable environment defaults with safe lower bounds (`Math.max(1, ...)`), and hard-gate dev helpers on `NODE_ENV !== "production"`.

```ts
export function getOtpConfig() {
  const ttlMinutes = Math.max(1, Number(process.env.EMAIL_OTP_TTL_MINUTES || "10") || 10);
  const cooldownSeconds = Math.max(1, Number(process.env.EMAIL_OTP_RESEND_COOLDOWN_SEC || "60") || 60);
  const maxAttempts = Math.max(1, Number(process.env.EMAIL_OTP_MAX_ATTEMPTS || "5") || 5);
  const maxSendsPer15m = Math.max(1, Number(process.env.EMAIL_OTP_MAX_SENDS_PER_15M || "5") || 5);

  return {
    ttlMinutes,
    ttlSeconds: ttlMinutes * 60,
    cooldownSeconds,
    maxAttempts,
    maxSendsPer15m,
  };
}

function isDevEnvironment(): boolean {
  return process.env.NODE_ENV !== "production";
}

function getDevFixedOtp(): string | null {
  if (!isDevEnvironment()) return null;
  const fixed = process.env.DEV_FIXED_OTP?.trim();
  return fixed && /^\d{6}$/.test(fixed) ? fixed : null;
}

function isDevRateLimitDisabled(): boolean {
  return isDevEnvironment() && process.env.DEV_DISABLE_OTP_RATE_LIMIT === "true";
}
```

---

## 4. Issuing OTPs: Cooldown, Sliding Window & Prior-Code Invalidation

Before inserting a new OTP:
1. Check resend **cooldown** against the most recent row for `(email, purpose)`.
2. Check **15-minute sliding-window** send cap (`count(*) WHERE created_at >= now - 15m`).
3. Generate the 6-digit code with `crypto.randomInt(100000, 1000000)` (never `Math.random()`).
4. Inside a single database transaction, mark all prior unconsumed codes for `(email, purpose)` as consumed (`consumed_at = now`) and insert the new row.

```ts
export type IssueOtpResult =
  | {
      ok: true;
      otpId: string;
      code: string;
      expiresAt: Date;
      expiresInSeconds: number;
      retryAfterSeconds: number;
      ttlMinutes: number;
    }
  | {
      ok: false;
      reason: "COOLDOWN" | "RATE_LIMIT";
      retryAfterSeconds: number;
    };

export async function issueEmailOtp(params: {
  userId?: string | null;
  email: string;
  purpose: EmailVerificationPurpose;
  bypassRateLimit?: boolean;
}): Promise<IssueOtpResult> {
  const email = normalizeEmail(params.email);
  const config = getOtpConfig();
  const now = new Date();
  const shouldBypassRateLimit = Boolean(params.bypassRateLimit) || isDevRateLimitDisabled();

  if (!shouldBypassRateLimit) {
    const latest = await db.query.emailVerificationCodes.findFirst({
      where: and(
        eq(emailVerificationCodes.email, email),
        eq(emailVerificationCodes.purpose, params.purpose)
      ),
      orderBy: [desc(emailVerificationCodes.createdAt)],
      columns: { createdAt: true },
    });

    if (latest) {
      const elapsedSec = Math.floor((now.getTime() - latest.createdAt.getTime()) / 1000);
      if (elapsedSec < config.cooldownSeconds) {
        return {
          ok: false,
          reason: "COOLDOWN",
          retryAfterSeconds: Math.max(1, config.cooldownSeconds - elapsedSec),
        };
      }
    }

    const windowStart = new Date(now.getTime() - 15 * 60 * 1000);
    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(emailVerificationCodes)
      .where(
        and(
          eq(emailVerificationCodes.email, email),
          eq(emailVerificationCodes.purpose, params.purpose),
          gte(emailVerificationCodes.createdAt, windowStart)
        )
      );

    if ((countRow?.count ?? 0) >= config.maxSendsPer15m) {
      return {
        ok: false,
        reason: "RATE_LIMIT",
        retryAfterSeconds: 15 * 60,
      };
    }
  }

  const code = getDevFixedOtp() ?? String(crypto.randomInt(100000, 1000000));
  const codeHash = hashOtpCode(email, params.purpose, code);
  const expiresAt = new Date(now.getTime() + config.ttlSeconds * 1000);

  const inserted = await db.transaction(async (tx) => {
    await tx
      .update(emailVerificationCodes)
      .set({ consumedAt: now })
      .where(
        and(
          eq(emailVerificationCodes.email, email),
          eq(emailVerificationCodes.purpose, params.purpose),
          isNull(emailVerificationCodes.consumedAt)
        )
      );

    const [row] = await tx
      .insert(emailVerificationCodes)
      .values({
        userId: params.userId ?? null,
        email,
        purpose: params.purpose,
        codeHash,
        attempts: 0,
        maxAttempts: config.maxAttempts,
        expiresAt,
      })
      .returning({ id: emailVerificationCodes.id });

    return row;
  });

  return {
    ok: true,
    otpId: inserted.id,
    code,
    expiresAt,
    expiresInSeconds: config.ttlSeconds,
    retryAfterSeconds: config.cooldownSeconds,
    ttlMinutes: config.ttlMinutes,
  };
}
```

---

## 5. Rollback on Mailer Failure (`revokeUnsentOtp`)

If the email provider fails after `issueEmailOtp` succeeds, delete the unsent row so the user can retry immediately without hitting `COOLDOWN` or burning their 15-minute quota.

```ts
export async function revokeUnsentOtp(otpId: string): Promise<void> {
  await db.delete(emailVerificationCodes).where(eq(emailVerificationCodes.id, otpId));
}

// Caller pattern in route handler:
const issued = await issueEmailOtp({ userId, email, purpose: "FORGOT_PASSWORD" });
if (!issued.ok) {
  return jsonError(429, issued.reason, { retryAfterSeconds: issued.retryAfterSeconds });
}

try {
  await sendOtpEmail({
    to: email,
    purpose: "FORGOT_PASSWORD",
    code: issued.code,
    firstName,
    ttlMinutes: issued.ttlMinutes,
  });
} catch (err) {
  await revokeUnsentOtp(issued.otpId);
  throw err;
}
```

---

## 6. Atomic Single-Consume Verification

Two concurrent requests submitting the same valid 6-digit code must never both succeed. Perform the final consume with a guarded `UPDATE ... RETURNING *`:

```ts
export async function verifyAndConsumeEmailOtp(params: {
  email: string;
  purpose: EmailVerificationPurpose;
  code: string;
}): Promise<{ ok: true; row: EmailVerificationCodeRow } | { ok: false }> {
  const email = normalizeEmail(params.email);
  const trimmedCode = params.code.trim();

  if (!/^\d{6}$/.test(trimmedCode)) {
    return { ok: false };
  }

  const now = new Date();
  const activeOtp = await db.query.emailVerificationCodes.findFirst({
    where: and(
      eq(emailVerificationCodes.email, email),
      eq(emailVerificationCodes.purpose, params.purpose),
      isNull(emailVerificationCodes.consumedAt)
    ),
    orderBy: [desc(emailVerificationCodes.createdAt)],
  });

  if (
    !activeOtp ||
    activeOtp.expiresAt.getTime() <= now.getTime() ||
    activeOtp.attempts >= activeOtp.maxAttempts
  ) {
    return { ok: false };
  }

  const candidateHash = hashOtpCode(email, params.purpose, trimmedCode);
  const matches = timingSafeEqualHex(candidateHash, activeOtp.codeHash);

  if (!matches) {
    await db
      .update(emailVerificationCodes)
      .set({ attempts: sql`${emailVerificationCodes.attempts} + 1` })
      .where(
        and(
          eq(emailVerificationCodes.id, activeOtp.id),
          isNull(emailVerificationCodes.consumedAt)
        )
      );
    return { ok: false };
  }

  // Atomic single-consume guard: PostgreSQL row lock ensures only 1 concurrent caller wins
  const [consumed] = await db
    .update(emailVerificationCodes)
    .set({ consumedAt: now })
    .where(
      and(
        eq(emailVerificationCodes.id, activeOtp.id),
        isNull(emailVerificationCodes.consumedAt),
        gt(emailVerificationCodes.expiresAt, now),
        lt(emailVerificationCodes.attempts, emailVerificationCodes.maxAttempts)
      )
    )
    .returning();

  if (!consumed) {
    return { ok: false };
  }

  return { ok: true, row: consumed };
}
```

---

## 7. Failure Modes & Verification Checklist

- [ ] **Concurrent double-submit**: Fire `Promise.all([verify(...), verify(...)])` with the same valid code; assert exactly one returns `{ ok: true }`.
- [ ] **Cross-purpose replay**: Issue for `VERIFY_EMAIL`, attempt verification with `ACCOUNT_DELETION`; assert `{ ok: false }`.
- [ ] **Attempt lockout**: Submit `maxAttempts` wrong codes, then submit the real code; assert `{ ok: false }`.
- [ ] **Prior-code invalidation**: Issue OTP #1, then issue OTP #2 (bypassing cooldown in test); assert OTP #1 is rejected and only OTP #2 succeeds.
- [ ] **Production guard**: With `NODE_ENV=production` and `DEV_FIXED_OTP=123456`, assert `getDevFixedOtp()` returns `null`.

# 02 — Testing Auth, Email OTP Sinks & Env-Flag Permutations

This reference details how to test multi-step authentication, email OTP flows, rate-limit lockouts, JWT claim verification, and environment-variable failure modes in-process.

---

## 1. In-Memory `EMAIL_TEST_SINK` Pattern

Avoid SMTP servers or external mail catchers by adding an in-memory sink to your mail utility when `process.env.EMAIL_TEST_SINK === "true"` and `process.env.EMAIL_ENABLED === "false"`.

### Sink Consumer Helpers in Tests
```ts
import assert from "node:assert/strict";
import { clearCapturedTestEmails, getCapturedTestEmails } from "@/app/lib/v1/email";

function extractLatestOtpFor(email: string): string {
  const matches = getCapturedTestEmails().filter((m) => m.to === email);
  const latest = matches[matches.length - 1];
  assert.ok(latest, `Expected captured email for ${email}`);
  const match = latest.text.match(/Your verification code:\s*(\d{6})/);
  assert.ok(match, `Expected 6-digit OTP in email for ${email}`);
  return match[1];
}
```

### When to Use `DEV_FIXED_OTP` vs Real OTP Extraction
- **Use real OTP extraction (`extractLatestOtpFor`)** in your dedicated auth/OTP test suite so you verify email rendering, OTP generation, 5-attempt lockout, and cooldowns end-to-end.
- **Use `DEV_FIXED_OTP` + `DEV_DISABLE_OTP_RATE_LIMIT="true"`** in downstream feature tests (e.g., profile update, account deletion) where OTP is a prerequisite step rather than the primary unit under test—while still asserting that the email was captured in `getCapturedTestEmails()`.

---

## 2. Testing Cooldowns & Lockouts Without `sleep()`

Never wait 60 seconds in a test. Assert the 429 cooldown immediately, test the 5-attempt lockout, then backdate `createdAt` in the database to simulate elapsed time:

```ts
// 1. Immediate resend triggers 429 cooldown
const cooldownRes = await sendEmailVerification(
  makeReq("/api/v1/user/email/send-verification", { body: { email } })
);
assert.equal(cooldownRes.status, 429);
assert.equal((await cooldownRes.json()).error, "OtpCooldownActive");

// 2. Five wrong attempts lock out the active OTP
const wrongCode = initialOtp === "000000" ? "000001" : "000000";
for (let i = 0; i < 5; i++) {
  const badRes = await verifyEmail(
    makeReq("/api/v1/user/email/verify", { body: { email, code: wrongCode } })
  );
  assert.equal(badRes.status, 400);
}

// 3. Even the real OTP must now fail due to lockout
const lockedRes = await verifyEmail(
  makeReq("/api/v1/user/email/verify", { body: { email, code: initialOtp } })
);
assert.equal(lockedRes.status, 400);

// 4. Backdate createdAt to bypass cooldown cleanly without setTimeout
await db
  .update(emailVerificationCodes)
  .set({ createdAt: new Date(Date.now() - 120_000) })
  .where(eq(emailVerificationCodes.email, email));
```

---

## 3. Multi-Step Auth Lifecycle Checklist

A complete auth integration script should assert every state transition in one sequential flow:

1. **Hard-locked registration**: `201` with `emailVerificationRequired: true`, `preAuthToken: undefined`, and OTP captured in `EMAIL_TEST_SINK`.
2. **Duplicate unverified registration**: `409` with `error: "EmailPendingVerification"`.
3. **Anti-enumeration login**: Unknown email and wrong password return identical `401` status and message (`"Invalid email or password"`).
4. **Unverified gate**: Correct password before verification returns `403` (`"EmailNotVerified"`).
5. **Anti-enumeration resend / forgot-password**: Unknown email still returns `200`.
6. **Non-consuming validation failures**: Invalid fields or no-op updates (e.g., `PATCH /profile` with bad phone or unchanged values) return `400` *without* consuming the valid OTP.
7. **Token revocation (`tokenVersion` bump)**: After password/PIN reset or account deletion:
   - Replaying the `resetToken` returns `401`.
   - Prior `authToken` and `refreshToken` return `401` (or `404` for deleted accounts).
   - Newly issued `authToken` returns `200`.

---

## 4. Cryptographic JWT Claim Verification (`jose`)

When a route mints signed JWTs (e.g., session tokens or Realtime channel tokens), verify the signature and every claim directly with `jose`:

```ts
import { jwtVerify } from "jose";

const { payload } = await jwtVerify(
  body.token,
  new TextEncoder().encode(TEST_SIGNING_SECRET),
  { algorithms: ["HS256"] }
);

assert.equal(payload.sub, user.id);
assert.equal(payload.role, "authenticated");
assert.equal(payload.user_role, "CUSTOMER");
assert.equal(payload.aud, "authenticated");
assert.ok(typeof payload.exp === "number");
```

---

## 5. Environment-Flag Permutation Matrix (503 / Degraded Modes)

Test every required env var by toggling or deleting it in-process before calling the handler:

```ts
// Feature flag disabled -> 503
process.env.REALTIME_ENABLED = "false";
process.env.REALTIME_URL = "https://test-project.example.com";
process.env.REALTIME_SERVICE_KEY = "test-service-key";
process.env.REALTIME_JWT_SECRET = TEST_SIGNING_SECRET;
assert.equal((await issueRealtimeToken(authedReq)).status, 503);

// Enabled, but each required secret missing one by one -> 503
process.env.REALTIME_ENABLED = "true";

delete process.env.REALTIME_URL;
assert.equal((await issueRealtimeToken(authedReq)).status, 503);
process.env.REALTIME_URL = "https://test-project.example.com";

delete process.env.REALTIME_SERVICE_KEY;
assert.equal((await issueRealtimeToken(authedReq)).status, 503);
process.env.REALTIME_SERVICE_KEY = "test-service-key";

delete process.env.REALTIME_JWT_SECRET;
assert.equal((await issueRealtimeToken(authedReq)).status, 503);
process.env.REALTIME_JWT_SECRET = TEST_SIGNING_SECRET;
```

Always snapshot and restore every mutated `process.env` key in `finally` (see [03-cleanup-isolation-and-side-effects.md](./03-cleanup-isolation-and-side-effects.md)).

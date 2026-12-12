---
name: email-otp-and-table-templates
description: >-
  Implement race-safe, multi-purpose 6-digit email OTP authentication paired with
  a provider-agnostic transactional mailer (SMTP, Brevo, Resend + in-memory test sink)
  and Gmail/Outlook-safe pure HTML-table email templates. Use when building email
  verification, password/PIN reset, profile update confirmation, or account deletion
  OTP flows, or when designing responsive transactional emails without stripped SVGs
  or broken CSS layouts.
compatibility: Node.js v18+ (node:crypto, AbortSignal.timeout), PostgreSQL (Drizzle ORM or raw SQL), Nodemailer (for SMTP)
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Email OTP & Table-Only Templates (`email-otp-and-table-templates`)

A production-tested architecture for **multi-purpose 6-digit email OTP authentication**, **pluggable transactional email delivery** (`smtp`, `brevo`, `resend`, plus an in-memory test sink), and **email-client-safe pure HTML-table templates** that render reliably across Gmail, Apple Mail, and Outlook without stripped `<svg>` elements or CID image attachments.

---

## When to Use This Skill

- Building or hardening 6-digit email OTP flows (`VERIFY_EMAIL`, `FORGOT_PASSWORD`, `CHANGE_EMAIL`, `UPDATE_PROFILE`, `ACCOUNT_DELETION`, etc.).
- Eliminating OTP race conditions (double-consume under concurrent requests), timing attacks, or cross-purpose replay bugs.
- Adding a provider-agnostic transactional email layer that switches cleanly between SMTP, Brevo, and Resend with bounded timeouts and zero-network integration testing.
- Authoring transactional HTML emails (OTP codes, security alerts, account lifecycle notices) that must survive Gmail/Outlook CSS stripping and dark-mode quirks.

---

## Core Invariants & Gotchas

1. **Purpose-Scoped HMAC-SHA256 Hashing**: Never store raw OTPs or plain unsalted hashes. Compute `HMAC-SHA256(secret, "otp-v1:${normalizedEmail}:${purpose}:${code}")` and compare digests with `crypto.timingSafeEqual` on equal-length buffers. Binding `email` and `purpose` into the digest prevents cross-purpose and cross-account replay.
2. **Atomic Single-Consume Verification**: Never check-then-update in separate non-guarded queries. Consume with a single guarded `UPDATE ... WHERE id = $1 AND consumed_at IS NULL AND expires_at > now AND attempts < max_attempts RETURNING *`. If zero rows return, reject the verification.
3. **Revoke Unsent OTPs on Mailer Failure**: Issue the OTP row first, then send the email. If `sendEmail` throws, immediately call `revokeUnsentOtp(otpId)` to delete the row so the user is not locked behind the resend cooldown for an email they never received.
4. **Hard-Gate Dev Bypass Flags**: `DEV_FIXED_OTP` and `DEV_DISABLE_OTP_RATE_LIMIT` must check `process.env.NODE_ENV !== "production"` so they can never activate in production even if misconfigured.
5. **Bounded Transport Timeouts**: Enforce an 8-second timeout across all providers (`connectionTimeout`, `greetingTimeout`, `socketTimeout` for SMTP; `AbortSignal.timeout(8000)` for Brevo/Resend `fetch`) so hung mail relays never stall API workers.
6. **Table-Only HTML + Zero Stripped SVGs**: Gmail and Outlook strip `<svg>`, `<style>` blocks, and modern CSS (`flexbox`, `grid`). Use nested `role="presentation"` `<table>`/`<td>` layouts with inline styles, an optional `EMAIL_LOGO_URL` `<img>` fallback, or a pure HTML-table geometric logo. Always ship a plain-text (`text`) companion alongside `html`.

---

## Progressive Disclosure Reference Architecture

Load only the reference file needed for your current implementation step:

- [01-race-safe-otp-engine.md](./references/01-race-safe-otp-engine.md): PostgreSQL/Drizzle schema & indexes, purpose-scoped HMAC hashing, `timingSafeEqual`, cooldown + 15-minute sliding-window rate limits, atomic single-consume `UPDATE ... RETURNING`, `revokeUnsentOtp`, and dev-only flags.
- [02-multi-provider-email-transport.md](./references/02-multi-provider-email-transport.md): Provider-agnostic mailer (`smtp` / `brevo` / `resend`), 8s timeouts, `From` header parsing, `EMAIL_ENABLED=false` + `EMAIL_TEST_SINK=true` in-memory capture, and environment variable matrix.
- [03-table-only-html-templates.md](./references/03-table-only-html-templates.md): Theme tokens, `escapeHtml`, pure HTML-table geometric logo, reusable components (`renderEmailLayout`, `renderOtpCodeBlock`, `renderInfoCallout`), purpose-keyed OTP copy, and security alert / account deletion templates.

---

## Procedural Workflow (4 Phases)

### Phase 1: Schema & OTP Engine
1. Create the `email_verification_codes` table with composite index `(email, purpose, created_at DESC)` and `expires_at` index (see [01-race-safe-otp-engine.md](./references/01-race-safe-otp-engine.md)).
2. Implement `normalizeEmail`, `hashOtpCode`, `timingSafeEqualHex`, `issueEmailOtp`, `revokeUnsentOtp`, and `verifyAndConsumeEmailOtp`.
3. Wire route handlers to call `issueEmailOtp` -> `sendOtpEmail`, wrapping `sendOtpEmail` in `try/catch` that calls `revokeUnsentOtp(issued.otpId)` on failure.

### Phase 2: Multi-Provider Email Transport
1. Implement `sendEmail` dispatching on `EMAIL_PROVIDER` (`smtp` | `brevo` | `resend`) with 8-second timeouts (see [02-multi-provider-email-transport.md](./references/02-multi-provider-email-transport.md)).
2. Gate outbound delivery behind `EMAIL_ENABLED === "true"`, routing disabled sends to the in-memory `EMAIL_TEST_SINK` array when `EMAIL_TEST_SINK === "true"`.

### Phase 3: Table-Only HTML & Plain-Text Templates
1. Define centralized theme tokens (`EMAIL_FONT_STACK`, `EMAIL_THEME`) and `escapeHtml` (see [03-table-only-html-templates.md](./references/03-table-only-html-templates.md)).
2. Build shared table-only primitives (`renderBrandHeader`, `renderOtpCodeBlock`, `renderInfoCallout`, `renderEmailLayout`) with inline styles and hidden preheader text.
3. Implement purpose-keyed OTP templates and lifecycle templates (security alerts, account deletion), returning `{ subject, text, html }`.

### Phase 4: Verification
1. Run integration tests with `EMAIL_ENABLED=false` and `EMAIL_TEST_SINK=true` to assert:
   - Cooldown (`COOLDOWN`) and 15-minute window (`RATE_LIMIT`) enforcement.
   - Wrong-code attempt incrementing and lockout at `maxAttempts`.
   - Concurrent verification calls: only 1 succeeds (`ok: true`), all others fail (`ok: false`).
   - Delivery failure triggers `revokeUnsentOtp` so immediate retry is not blocked.
   - Rendered HTML escapes user-supplied fields (`firstName`) and contains no `<svg>` or `<script>` tags.

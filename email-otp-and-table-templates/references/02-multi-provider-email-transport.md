# 02 — Multi-Provider Email Transport & In-Memory Test Sink

This reference codifies a provider-agnostic transactional email transport supporting **SMTP (Nodemailer)**, **Brevo REST API**, and **Resend REST API**, with bounded 8-second timeouts and an in-memory test sink for zero-network integration tests.

---

## 1. Environment Variable Matrix

| Variable | Required When | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `EMAIL_ENABLED` | Always | `"false"` | Master switch; must be `"true"` to send real emails |
| `EMAIL_TEST_SINK` | Tests (`EMAIL_ENABLED=false`) | `"false"` | Captures outgoing emails in memory when `"true"` |
| `EMAIL_PROVIDER` | `EMAIL_ENABLED=true` | `"smtp"` | `"smtp"` \| `"brevo"` \| `"resend"` |
| `EMAIL_FROM` | `EMAIL_ENABLED=true` | `"YourApp <no-reply@example.com>"` | RFC 5322 sender header |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | `EMAIL_PROVIDER=smtp` | `smtp.gmail.com` / `587` / `false` | SMTP relay connection settings |
| `SMTP_USER` / `SMTP_PASS` | `EMAIL_PROVIDER=smtp` | — | SMTP credentials (throws if missing) |
| `BREVO_API_KEY` | `EMAIL_PROVIDER=brevo` | — | Brevo transactional API key |
| `RESEND_API_KEY` | `EMAIL_PROVIDER=resend` | — | Resend API key |

---

## 2. Core Transport Interface & In-Memory Test Sink

When `EMAIL_ENABLED !== "true"`, never hit the network. If `EMAIL_TEST_SINK === "true"`, append the payload to an in-memory array so integration tests can extract OTP codes and assert rendered HTML/text without mocking `fetch` or SMTP.

```ts
import nodemailer from "nodemailer";

export type EmailProvider = "smtp" | "brevo" | "resend";

export interface SendEmailInput {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface CapturedTestEmail extends SendEmailInput {
  sentAt: string;
}

const capturedTestEmails: CapturedTestEmail[] = [];
const EMAIL_SEND_TIMEOUT_MS = 8000;

export function isEmailEnabled(): boolean {
  return process.env.EMAIL_ENABLED === "true";
}

export function getCapturedTestEmails(): readonly CapturedTestEmail[] {
  return capturedTestEmails;
}

export function clearCapturedTestEmails(): void {
  capturedTestEmails.length = 0;
}

function getEmailProvider(): EmailProvider {
  const raw = (process.env.EMAIL_PROVIDER || "smtp").trim().toLowerCase();
  if (raw === "brevo" || raw === "resend" || raw === "smtp") {
    return raw;
  }
  throw new Error(`Unsupported EMAIL_PROVIDER: ${raw}`);
}

function getEmailFrom(): string {
  return process.env.EMAIL_FROM?.trim() || "YourApp <no-reply@example.com>";
}

function parseFromHeader(from: string): { name: string; email: string } {
  const match = from.match(/^(.*)<([^<>]+)>$/);
  if (match) {
    return {
      name: match[1].trim().replace(/^["']|["']$/g, "") || "YourApp",
      email: match[2].trim(),
    };
  }
  return { name: "YourApp", email: from.trim() };
}
```

---

## 3. Provider Implementations (8-Second Bounded Timeouts)

### SMTP (Nodemailer)
Always set all three socket timeouts (`connectionTimeout`, `greetingTimeout`, `socketTimeout`) so a stalled TLS handshake or unresponsive relay fails fast within 8 seconds.

```ts
async function sendViaSmtp(from: string, input: SendEmailInput): Promise<void> {
  const host = process.env.SMTP_HOST?.trim() || "smtp.gmail.com";
  const port = Number(process.env.SMTP_PORT || "587");
  const secure = process.env.SMTP_SECURE === "true";
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS;

  if (!user || !pass) {
    throw new Error("SMTP_USER and SMTP_PASS are required when EMAIL_PROVIDER=smtp");
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: EMAIL_SEND_TIMEOUT_MS,
    greetingTimeout: EMAIL_SEND_TIMEOUT_MS,
    socketTimeout: EMAIL_SEND_TIMEOUT_MS,
  });

  await transporter.sendMail({
    from,
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
  });
}
```

### Brevo (REST API v3)
Brevo expects `sender: { name, email }` rather than a raw RFC 5322 string—use `parseFromHeader(from)`.

```ts
async function sendViaBrevo(from: string, input: SendEmailInput): Promise<void> {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("BREVO_API_KEY is required when EMAIL_PROVIDER=brevo");
  }

  const sender = parseFromHeader(from);
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": apiKey,
    },
    body: JSON.stringify({
      sender,
      to: [{ email: input.to }],
      subject: input.subject,
      textContent: input.text,
      htmlContent: input.html,
    }),
    signal: AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Brevo API error (${res.status}): ${errBody}`);
  }
}
```

### Resend (REST API)

```ts
async function sendViaResend(from: string, input: SendEmailInput): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("RESEND_API_KEY is required when EMAIL_PROVIDER=resend");
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      from,
      to: [input.to],
      subject: input.subject,
      text: input.text,
      html: input.html,
    }),
    signal: AbortSignal.timeout(EMAIL_SEND_TIMEOUT_MS),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Resend API error (${res.status}): ${errBody}`);
  }
}
```

---

## 4. Dispatcher & Domain Wrappers

```ts
export async function sendEmail(input: SendEmailInput): Promise<void> {
  if (!isEmailEnabled()) {
    if (process.env.EMAIL_TEST_SINK === "true") {
      capturedTestEmails.push({
        ...input,
        sentAt: new Date().toISOString(),
      });
    } else {
      console.info(`[EMAIL_DISABLED] To: ${input.to} | Subject: ${input.subject}`);
    }
    return;
  }

  const from = getEmailFrom();
  const provider = getEmailProvider();

  if (provider === "smtp") {
    await sendViaSmtp(from, input);
    return;
  }
  if (provider === "brevo") {
    await sendViaBrevo(from, input);
    return;
  }
  await sendViaResend(from, input);
}
```

---

## 5. Integration Testing Pattern with `EMAIL_TEST_SINK`

```ts
process.env.EMAIL_ENABLED = "false";
process.env.EMAIL_TEST_SINK = "true";

clearCapturedTestEmails();
await requestPasswordReset("user@example.com");

const sent = getCapturedTestEmails();
const last = sent[sent.length - 1];
const match = last?.text.match(/\b(\d{6})\b/);
const otpCode = match?.[1]; // Feed directly into verify endpoint
```

# 03 — Email-Client-Safe Table-Only HTML Template Patterns

Gmail, Outlook (Word rendering engine), and mobile mail clients aggressively strip `<svg>`, `<style>` blocks, `flexbox`, `grid`, and CSS custom properties. This reference codifies a zero-dependency, pure `<table>`/`<td>` template system with inline styles, an optional HTML-table geometric brand logo, and plain-text companion parity.

---

## 1. Theme Tokens & HTML Escaping (`theme.ts`)

Centralize colors, typography, and `escapeHtml`. Every interpolated user value (`firstName`, `heading`, `preheader`, `code`, `footerNote`) must pass through `escapeHtml`.

```ts
export const EMAIL_FONT_STACK =
  "'Google Sans', 'Product Sans', 'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

export const EMAIL_THEME = {
  background: "#FFFFFF",
  surfaceTint: "#F4F7FF",
  primary: "#2563EB",
  primaryDark: "#1D4ED8",
  logoDark: "#1E1E1E",
  textPrimary: "#111827",
  textSecondary: "#4B5563",
  textMuted: "#6B7280",
  textSubtle: "#9CA3AF",
  textFaint: "#D1D5DB",
  maxWidthPx: 440,
} as const;

export interface RenderedEmailTemplate {
  subject: string;
  text: string;
  html: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
```

---

## 2. Reusable Table-Only Components (`components.ts`)

### Pure HTML-Table Geometric Brand Logo (Zero `<svg>`, Zero CID Attachments)
If `EMAIL_LOGO_URL` is configured (hosted HTTPS PNG), render an `<img>`. Otherwise, render a pixel-exact geometric brand mark using nested `<table>`/`<td>` cells with `font-size: 0; line-height: 0; padding: 0;` and `&nbsp;`. This displays inline in Gmail and Outlook with zero attachments and no broken image placeholders.

```ts
export function renderBrandLogo(brandName = "YourApp"): string {
  const configuredUrl = process.env.EMAIL_LOGO_URL?.trim();
  if (configuredUrl) {
    return `<img src="${escapeHtml(configuredUrl)}" alt="${escapeHtml(brandName)}" width="32" height="32" style="display: block; width: 32px; height: 32px;" />`;
  }

  const cell = (w: number, h: number, bg: string) =>
    `<td width="${w}" height="${h}" style="width: ${w}px; height: ${h}px; background-color: ${bg}; font-size: 0; line-height: 0; padding: 0;">&nbsp;</td>`;

  const dark = EMAIL_THEME.logoDark;
  const accent = EMAIL_THEME.primary;
  const white = EMAIL_THEME.background;

  return `
<table role="presentation" width="32" height="32" cellspacing="0" cellpadding="0" border="0" style="width: 32px; height: 32px; background-color: ${dark}; border-radius: 9px; border-collapse: separate;">
  <tr>
    <td align="center" valign="middle" style="padding: 4px; font-size: 0; line-height: 0;">
      <table role="presentation" width="24" height="24" cellspacing="0" cellpadding="0" border="0" style="width: 24px; height: 24px; border-collapse: collapse;">
        <tr>${cell(5, 5, white)}${cell(2, 5, white)}${cell(10, 5, white)}${cell(2, 5, dark)}${cell(5, 5, white)}</tr>
        <tr>${cell(5, 2, white)}${cell(2, 2, dark)}${cell(10, 2, dark)}${cell(2, 2, dark)}${cell(5, 2, white)}</tr>
        <tr>${cell(5, 10, white)}${cell(2, 10, dark)}${cell(10, 10, accent)}${cell(2, 10, dark)}${cell(5, 10, white)}</tr>
        <tr>${cell(5, 2, white)}${cell(2, 2, dark)}${cell(10, 2, dark)}${cell(2, 2, dark)}${cell(5, 2, white)}</tr>
        <tr>${cell(5, 5, white)}${cell(2, 5, dark)}${cell(10, 5, white)}${cell(2, 5, white)}${cell(5, 5, white)}</tr>
      </table>
    </td>
  </tr>
</table>`.trim();
}
```

### OTP Code Block (Optically Centered)
When applying `letter-spacing: 10px` to a centered 6-digit code, the trailing letter-spacing shifts the text slightly left. Counterbalance it with `padding-left: 10px` and use `font-variant-numeric: tabular-nums`.

```ts
export function renderOtpCodeBlock(code: string): string {
  return `
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 0 0 24px;">
  <tr>
    <td align="center" style="background-color: ${EMAIL_THEME.surfaceTint}; border-radius: 14px; padding: 26px 20px;">
      <span style="display: inline-block; font-family: ${EMAIL_FONT_STACK}; font-size: 38px; font-weight: 700; letter-spacing: 10px; padding-left: 10px; color: ${EMAIL_THEME.primary}; line-height: 1.1; font-variant-numeric: tabular-nums;">${escapeHtml(code)}</span>
    </td>
  </tr>
</table>`.trim();
}
```

### Info Callout & Base Layout
Include `<meta name="color-scheme" content="light" />` and a hidden preheader `<div>` so inbox previews show the OTP code or alert summary cleanly.

```ts
export function renderInfoCallout(message: string): string {
  return `
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin: 0;">
  <tr>
    <td style="background-color: ${EMAIL_THEME.surfaceTint}; border-radius: 12px; padding: 16px 18px; font-family: ${EMAIL_FONT_STACK}; font-size: 13px; line-height: 1.6; color: ${EMAIL_THEME.primaryDark};">
      ${escapeHtml(message)}
    </td>
  </tr>
</table>`.trim();
}

export function renderEmailLayout(params: {
  preheader: string;
  heading: string;
  bodyHtml: string;
  footerNote?: string;
  brandName?: string;
}): string {
  const brandName = params.brandName || "YourApp";
  const footerNote = params.footerNote || "Didn't request this? You can safely ignore this email.";

  return `
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light" />
    <title>${escapeHtml(params.heading)}</title>
  </head>
  <body style="margin: 0; padding: 0; background-color: ${EMAIL_THEME.background}; font-family: ${EMAIL_FONT_STACK}; color: ${EMAIL_THEME.textPrimary}; -webkit-font-smoothing: antialiased;">
    <div style="display: none; max-height: 0; overflow: hidden; opacity: 0;">${escapeHtml(params.preheader)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: ${EMAIL_THEME.background};">
      <tr>
        <td align="center" style="padding: 44px 20px 56px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width: ${EMAIL_THEME.maxWidthPx}px; text-align: left;">
            <tr>
              <td style="padding-bottom: 36px;">
                <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                  <tr>
                    <td style="vertical-align: middle; padding-right: 10px;">${renderBrandLogo(brandName)}</td>
                    <td style="vertical-align: middle; font-family: ${EMAIL_FONT_STACK}; font-size: 18px; font-weight: 700; color: ${EMAIL_THEME.textPrimary}; letter-spacing: -0.02em;">${escapeHtml(brandName)}</td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding-bottom: 12px;">
                <h1 style="margin: 0; font-family: ${EMAIL_FONT_STACK}; font-size: 26px; font-weight: 700; color: ${EMAIL_THEME.textPrimary}; letter-spacing: -0.025em; line-height: 1.24;">${escapeHtml(params.heading)}</h1>
              </td>
            </tr>
            <tr>
              <td>${params.bodyHtml}</td>
            </tr>
            <tr>
              <td style="padding-top: 40px;">
                <p style="margin: 0 0 6px; font-family: ${EMAIL_FONT_STACK}; font-size: 12px; line-height: 1.6; color: ${EMAIL_THEME.textSubtle};">${escapeHtml(footerNote)}</p>
                <p style="margin: 0; font-family: ${EMAIL_FONT_STACK}; font-size: 12px; color: ${EMAIL_THEME.textFaint};">${escapeHtml(brandName)}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();
}
```

---

## 3. Purpose-Keyed OTP & Lifecycle Templates

Use an exhaustive `switch (purpose)` so adding a new `EmailVerificationPurpose` fails TypeScript compilation until its subject, heading, and instruction copy are defined. Always return `{ subject, text, html }`.

```ts
export function renderOtpEmailTemplate(params: {
  purpose: EmailVerificationPurpose;
  code: string;
  firstName?: string | null;
  ttlMinutes: number;
}): RenderedEmailTemplate {
  const meta = getOtpTemplateMeta(params.purpose);
  const greetingName = params.firstName?.trim() || "there";
  const inlineInstruction = meta.instruction.charAt(0).toLowerCase() + meta.instruction.slice(1);

  const text = [
    `Hi ${greetingName},`,
    "",
    meta.instruction,
    "",
    `Your verification code: ${params.code}`,
    `This code expires in ${params.ttlMinutes} minutes.`,
    "",
    "If you did not request this, you can safely ignore this email.",
    "",
    "— YourApp",
  ].join("\n");

  const bodyHtml = `
    <p style="margin: 0 0 28px; font-family: ${EMAIL_FONT_STACK}; font-size: 15px; line-height: 1.65; color: ${EMAIL_THEME.textSecondary};">Hi ${escapeHtml(greetingName)}, ${escapeHtml(inlineInstruction)}</p>
    ${renderOtpCodeBlock(params.code)}
    <p style="margin: 0; font-family: ${EMAIL_FONT_STACK}; font-size: 13px; line-height: 1.6; color: ${EMAIL_THEME.textMuted};">Expires in <span style="color: ${EMAIL_THEME.textPrimary}; font-weight: 600;">${params.ttlMinutes} minutes</span>. Don't share this code with anyone.</p>
  `.trim();

  const html = renderEmailLayout({
    preheader: `Your verification code is ${params.code}. Expires in ${params.ttlMinutes} minutes.`,
    heading: meta.heading,
    bodyHtml,
  });

  return { subject: meta.subject, text, html };
}
```

Apply the same `renderEmailLayout` + `renderInfoCallout` composition for **Security Alert** emails (password/PIN reset or contact details updated) and **Account Deleted** confirmation emails, customizing `footerNote` to state why the transactional email was triggered.

---

## 4. Email Client Compatibility & XSS Checklist

- [ ] Every `<table>` includes `role="presentation" cellspacing="0" cellpadding="0" border="0"`.
- [ ] Zero `<svg>`, `<script>`, `<style>`, `display: flex`, or `display: grid` in rendered HTML.
- [ ] All user-supplied values (`firstName`, `EMAIL_LOGO_URL`, dynamic labels) are escaped via `escapeHtml`.
- [ ] Every template returns both `text` (plain text) and `html` with identical core facts (code, TTL, action taken).
- [ ] Preheader text surfaces the 6-digit code in inbox list views without cluttering the email body.

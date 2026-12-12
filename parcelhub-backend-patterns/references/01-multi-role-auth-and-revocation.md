# 01 — Multi-Role Authentication, Revocation & Request/Response Hygiene

This reference defines the 3-role authentication architecture (`CUSTOMER`, `STAFF`, `ADMIN`), DB-backed session revocation, selective blacklist enforcement, and standardized Next.js App Router request/response helpers.

---

## 1. Three-Role Auth & Revocation Matrix

Each actor plane uses an independent DB table, signing helper, verifier, and revocation gate so privilege boundaries never blur:

| Dimension | `CUSTOMER` | `STAFF` (POS / Counter) | `ADMIN` (Backoffice) |
| :--- | :--- | :--- | :--- |
| **Table** | `customers` | `staff` | `admins` |
| **Token Types & TTL** | `PRE_AUTH` (`5m`, `isPreAuth: true`), `AUTH` (`15m`), `REFRESH` (`30d`), `PASSWORD_RESET` / `MPIN_RESET` / `ACCOUNT_DELETION` (`10m`) | `AUTH` (non-expiring), `REFRESH` (non-expiring) | `AUTH` (`2h`), `REFRESH` (`7d`) |
| **Transport** | `Authorization: Bearer <token>` | `Authorization: Bearer <token>` | `Authorization: Bearer <token>` OR HttpOnly cookie (`<app>_admin_auth`) |
| **Secret Column Exclusion** | `columns: { passwordHash: false, mpin: false }` | `columns: { passwordHash: false }` | `columns: { passwordHash: false }` |
| **DB Existence / Active Gate** | `!row \|\| row.deletedAt` -> `404` | `!row` -> `401`; `!row.isActive` -> `403` | `!row` -> `401`; `!row.isActive` -> `403` |
| **Email Verification Gate** | `!row.emailVerified` -> `403` | N/A | N/A |
| **Instant Revocation Gate** | `(payload.tv ?? 0) !== row.tokenVersion` -> `401` | `(payload.tv ?? 0) !== row.tokenVersion` -> `401` | `(payload.tv ?? 0) !== row.tokenVersion` -> `401` |
| **Blacklist Enforcement** | **Selective** (new order creation & registration only; never global auth) | N/A | N/A |

---

## 2. Cryptographic & JWT Invariants (`jose`)

1. **Fail-Fast Secret Loading**: Never fall back to a hardcoded development secret.
   ```ts
   function getJwtSecret(): Uint8Array {
     const secret = process.env.JWT_SECRET;
     if (!secret) {
       throw new Error("FATAL: JWT_SECRET environment variable is required.");
     }
     return new TextEncoder().encode(secret);
   }
   ```
2. **Pin Allowed Algorithm**: Always pass `{ algorithms: ["HS256"] }` to `jwtVerify` to prevent algorithm confusion.
3. **Strict `type` and `isPreAuth` Discrimination**:
   - Every token carries an explicit `type` claim (`"PRE_AUTH" | "AUTH" | "REFRESH" | "PASSWORD_RESET" | "MPIN_RESET" | "ACCOUNT_DELETION"`).
   - `verifyV1Token(token, expectedType)` rejects any token whose `type !== expectedType`.
   - `authenticateV1Request` explicitly rejects `payload.isPreAuth === true` with `403 Forbidden` so a pre-MPIN token can never access protected endpoints.
4. **Non-Expiring POS Staff Tokens**:
   - Counter terminals stay signed in across long shifts; `signStaffAuthToken` intentionally omits `.setExpirationTime(...)`.
   - Security relies on checking `staff.isActive` (`403`) and `staff.tokenVersion` (`401`) on **every** authenticated request. Disabling a staff member or resetting their password increments `tokenVersion` atomically, invalidating all terminals immediately.

---

## 3. Dual-Transport Admin Authentication (Bearer + HttpOnly Cookie)

Admin web consoles benefit from HttpOnly cookies while CLI/API clients use Bearer headers. Prefer `Authorization: Bearer` first and fall back to the HttpOnly cookie:

```ts
export const ADMIN_AUTH_COOKIE = "app_admin_auth";
export const ADMIN_REFRESH_COOKIE = "app_admin_refresh";

export function setAdminAuthCookies(
  response: NextResponse,
  authToken: string,
  refreshToken: string
): NextResponse {
  const isProd = process.env.NODE_ENV === "production";
  response.cookies.set(ADMIN_AUTH_COOKIE, authToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProd,
    path: "/",
    maxAge: 60 * 60 * 2, // 2h
  });
  response.cookies.set(ADMIN_REFRESH_COOKIE, refreshToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProd,
    path: "/",
    maxAge: 60 * 60 * 24 * 7, // 7d
  });
  return response;
}

export async function authenticateAdminRequest(request: Request) {
  const bearer = extractBearerToken(request);
  const token = bearer.token ?? extractCookieValue(request, ADMIN_AUTH_COOKIE);
  if (!token) return { session: null, error: "Authentication required", status: 401 };

  const { payload, error } = await verifyAdminToken(token, "AUTH");
  if (!payload || error) return { session: null, error: error || "Invalid session", status: 401 };

  try {
    const adminRow = await db.query.admins.findFirst({
      where: eq(admins.id, payload.userId),
      columns: { passwordHash: false },
    });
    if (!adminRow) return { session: null, error: "Admin account not found", status: 401 };
    if (!adminRow.isActive) return { session: null, error: "Admin account is disabled", status: 403 };
    if ((payload.tv ?? 0) !== adminRow.tokenVersion) {
      return { session: null, error: "Session revoked. Please sign in again.", status: 401 };
    }
    return { session: payload, admin: adminRow, status: 200 };
  } catch (err) {
    return { session: null, error: err instanceof Error ? err.message : "DB error", status: 500 };
  }
}
```

On logout, clear both cookies explicitly with `maxAge: 0` using identical `path`, `sameSite`, `httpOnly`, and `secure` flags.

---

## 4. Preserving 500 Errors & Selective Blacklisting

### Never Coerce DB Outages into `401 Unauthorized`
Mobile apps typically wipe stored refresh tokens on `401`. If a transient PostgreSQL connection drop causes an auth helper to return `401`, every active user gets logged out simultaneously. Always wrap DB lookups in `try/catch` returning `status: 500`, and map errors with a status-preserving helper:

```ts
export function customerAuthErrorResponse(auth: AuthenticatedCustomerResult) {
  if (auth.status === 403) return jsonError("Access denied", 403, "Forbidden");
  if (auth.status === 404) return jsonError("Account not found", 404, "Not Found");
  if (auth.status >= 500) {
    return jsonError("Service temporarily unavailable. Please try again.", 500, "Internal Server Error");
  }
  return jsonError("Please log in again", 401, "Unauthorized");
}
```

### Selective Blacklisting & Privacy-Preserving Identifier Hashes
- **Global customer auth does NOT reject `customer.blacklisted === true`**: customers who already paid a counter deposit must still be able to view status, initiate a claim pass, or request a refund.
- Apply `customer.blacklisted` checks strictly on **new order initialization**.
- To prevent blacklisted users from deleting their account and re-registering, store non-reversible keyed HMAC-SHA256 digests (`crypto.createHmac("sha256", BLACKLIST_HMAC_SECRET)`) of normalized email and canonicalized phone numbers in `blacklisted_identifiers` without retaining plaintext PII.

### Shared Multi-Role Routes (`authenticateAnyV1User`)
When an endpoint serves multiple roles (e.g. FCM device token registration), reject `isPreAuth === true` and verify DB existence, `deletedAt` (for customers), `isActive` (for staff/admins), and `tokenVersion` match for **every** role branch.

---

## 5. Standardized Request Parsing & JSON Envelopes

### `parseJsonBody` vs `parseOptionalJsonBody`
Distinguish endpoints that *require* a JSON body from endpoints where the body is *optional* (such as `POST /cancel` or `POST /refund` where reason fields are optional):

```ts
export async function parseOptionalJsonBody<T>(
  request: Request,
  errorMessage = "Invalid JSON request body"
): Promise<{ ok: true; data: T | undefined } | { ok: false; response: NextResponse }> {
  try {
    const raw = await request.text();
    if (!raw.trim()) return { ok: true, data: undefined };
    return { ok: true, data: JSON.parse(raw) as T };
  } catch {
    return { ok: false, response: jsonError(errorMessage, 400) };
  }
}
```

### Consistent Error Envelope (`jsonError`)
Every error response returns a uniform contract so mobile/web clients can parse error codes deterministically:

```ts
export function jsonError(
  message: string,
  statusCode = 400,
  error?: string,
  extra?: Record<string, unknown>
) {
  const resolvedError =
    error ?? DEFAULT_ERROR_LABELS[statusCode] ?? (statusCode >= 500 ? "Internal Server Error" : "Bad Request");
  return NextResponse.json(
    { ...(extra ?? {}), success: false, error: resolvedError, message, statusCode },
    { status: statusCode }
  );
}
```

---

## 6. Verification Checklist

- [ ] Every auth DB query excludes `passwordHash` (and `mpin` for customers) via Drizzle `columns`.
- [ ] Every role guard verifies `(payload.tv ?? 0) === row.tokenVersion` against the database.
- [ ] `PRE_AUTH` tokens cannot pass `authenticateV1Request` or `authenticateAnyV1User`.
- [ ] DB exceptions inside auth guards return HTTP `500`, never `401`.
- [ ] Admin cookie clearing matches `path`, `sameSite`, `httpOnly`, and `secure` of cookie creation.
- [ ] Optional-body POST routes accept empty bodies (`""`) without returning `400`, while rejecting malformed JSON.

# Backend FCM v1 Dispatch & Token Lifecycle (`firebase-admin`)

Production reference for Node.js / Next.js backends dispatching native push notifications via the Firebase Admin SDK (`firebase-admin/app` and `firebase-admin/messaging`).

---

## 1. Environment Configuration

Support an explicit kill-switch (`FCM_ENABLED`) and two credential modes (explicit service account env vars or Google Application Default Credentials):

```env
# Feature flag: set to "true" to enable live push dispatch.
# Any other value short-circuits to a zero-DB dry-run.
FCM_ENABLED=true

# Option A: Explicit Service Account Credentials (recommended for PaaS/Docker/Vercel)
FIREBASE_PROJECT_ID=your-firebase-project-id
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@your-firebase-project-id.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nYOUR_MULTILINE_KEY_HERE\n-----END PRIVATE KEY-----\n"

# Option B: Service Account JSON file path (fallback via applicationDefault())
# GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json
```

> **Gotcha**: Many deployment platforms escape newlines in `FIREBASE_PRIVATE_KEY` as literal `\n` characters. Always unescape with `.replace(/\\n/g, "\n")` before calling `cert(...)`.

---

## 2. Database Schema (`fcm_tokens`)

A minimal PostgreSQL / Drizzle ORM schema supporting single-active-device or multi-device policies:

```typescript
import { pgTable, text, timestamp, index } from "drizzle-orm/pg-core";

export const fcmTokens = pgTable(
  "fcm_tokens",
  {
    token: text("token").primaryKey(),
    userId: text("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("fcm_tokens_user_id_idx").on(table.userId)]
);
```

---

## 3. Singleton Initialization & Non-Fatal Dispatcher (`fcm.ts`)

### Production Invariants
1. **Strictly Non-Fatal**: `sendFcmNotification()` NEVER throws. Push failures must never abort primary business transactions.
2. **Dry-Run Short-Circuit**: When `FCM_ENABLED !== "true"` or credentials are absent, return `{ success: true, reason: "FCM_DISABLED_DRY_RUN" }` before querying the database.
3. **In-Place Notification Replacement**: When `notifId` is supplied (e.g., `orderId` or `ticketId`), set:
   - Android: `android.notification.tag = notifId` (replaces existing notification in tray) and `android.collapseKey = notifId` (collapses undelivered messages while offline).
   - iOS (APNs): `apns.headers["apns-collapse-id"] = notifId` (replaces existing banner in Notification Center).
4. **Stale-Token Auto-Pruning**: On `messaging/registration-token-not-registered` or `messaging/invalid-registration-token`, immediately delete the dead token from `fcm_tokens`.

```typescript
import { App, initializeApp, getApps, getApp, cert, applicationDefault } from "firebase-admin/app";
import { getMessaging, Message } from "firebase-admin/messaging";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { fcmTokens } from "@/db/schema";

export interface SendFcmNotificationParams {
  userId: string;
  title: string;
  body: string;
  notifId?: string; // Stable key for in-place replacement (e.g., orderId)
  data?: Record<string, string>;
}

export interface SendFcmNotificationResult {
  success: boolean;
  messageId?: string;
  reason?: string;
  error?: string;
}

export function isFcmConfigured(): boolean {
  if (process.env.FCM_ENABLED !== "true") {
    return false;
  }

  const hasAppCreds = !!process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const hasExplicitCreds = !!(
    process.env.FIREBASE_PROJECT_ID &&
    process.env.FIREBASE_CLIENT_EMAIL &&
    process.env.FIREBASE_PRIVATE_KEY
  );

  return hasAppCreds || hasExplicitCreds;
}

export function getFirebaseAdminApp(): App | null {
  if (!isFcmConfigured()) {
    return null;
  }

  if (getApps().length > 0) {
    return getApp();
  }

  try {
    if (
      process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
    ) {
      return initializeApp({
        credential: cert({
          projectId: process.env.FIREBASE_PROJECT_ID,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
        }),
      });
    }

    return initializeApp({
      credential: applicationDefault(),
    });
  } catch (err: unknown) {
    console.warn(
      "[FCM v1] Failed to initialize Firebase Admin SDK:",
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

export async function removeFcmToken(token: string): Promise<boolean> {
  try {
    await db.delete(fcmTokens).where(eq(fcmTokens.token, token));
    return true;
  } catch (err: unknown) {
    console.warn(`[FCM v1] Error removing token:`, err instanceof Error ? err.message : err);
    return false;
  }
}

export async function removeUserFcmToken(userId: string): Promise<boolean> {
  try {
    await db.delete(fcmTokens).where(eq(fcmTokens.userId, userId));
    return true;
  } catch (err: unknown) {
    console.warn(
      `[FCM v1] Error removing token for user "${userId}":`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

export async function sendFcmNotification(
  params: SendFcmNotificationParams
): Promise<SendFcmNotificationResult> {
  const { userId, title, body, notifId, data } = params;

  try {
    if (!isFcmConfigured()) {
      return { success: true, reason: "FCM_DISABLED_DRY_RUN" };
    }

    const record = await db.query.fcmTokens.findFirst({
      where: eq(fcmTokens.userId, userId),
    });

    if (!record?.token) {
      return { success: false, reason: "NO_ACTIVE_DEVICE_TOKEN" };
    }

    const app = getFirebaseAdminApp();
    if (!app) {
      return { success: false, reason: "FIREBASE_ADMIN_INIT_FAILED" };
    }

    const stringifiedData: Record<string, string> = {
      title,
      body,
      ...(data || {}),
      ...(notifId ? { notifId } : {}),
    };

    const message: Message = {
      token: record.token,
      notification: { title, body },
      data: stringifiedData,
      android: {
        priority: "high",
        notification: {
          channelId: "default",
          sound: "default",
          defaultSound: true,
          defaultVibrateTimings: true,
          priority: "high",
          visibility: "public",
          ...(notifId ? { tag: notifId } : {}),
        },
        ...(notifId ? { collapseKey: notifId } : {}),
      },
      apns: {
        headers: {
          "apns-priority": "10",
          "apns-push-type": "alert",
          ...(notifId ? { "apns-collapse-id": notifId } : {}),
        },
        payload: {
          aps: { sound: "default" },
        },
      },
    };

    const messageId = await getMessaging(app).send(message);
    return { success: true, messageId };
  } catch (err: unknown) {
    const errorObj = err as { code?: string; message?: string };
    const errorCode = errorObj?.code;
    const errorMsg = errorObj?.message || (err instanceof Error ? err.message : String(err));

    console.warn(`[FCM v1] Push dispatch error for user "${userId}":`, errorMsg);

    if (
      errorCode === "messaging/registration-token-not-registered" ||
      errorCode === "messaging/invalid-registration-token"
    ) {
      console.info(`[FCM v1] Pruning unregistered device token for user "${userId}".`);
      await removeUserFcmToken(userId);
    }

    return { success: false, error: errorMsg };
  }
}
```

---

## 4. Concurrency-Safe Token Lifecycle Routes (Next.js App Router)

### `POST /api/v1/notification/upload-token` (Single Active Device Policy)

Under PostgreSQL `READ COMMITTED`, two simultaneous token uploads from the same user can race and leave two rows behind. Use a bounded `lock_timeout` + transaction-scoped advisory lock (`pg_advisory_xact_lock`) keyed by `fcm:<userId>`:

```typescript
import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { fcmTokens } from "@/db/schema";
import { authenticateUser } from "@/lib/auth";

export async function POST(request: NextRequest) {
  const session = await authenticateUser(request);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { fcmToken?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const fcmToken = body.fcmToken?.trim();
  if (!fcmToken) {
    return NextResponse.json({ error: "fcmToken is required" }, { status: 400 });
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    // Bound lock wait time so bursts for one user cannot starve the connection pool
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    // Serialize concurrent token uploads for the same user
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`fcm:${session.userId}`}))`);

    // Enforce single active device: remove any prior token for this user
    await tx
      .delete(fcmTokens)
      .where(and(eq(fcmTokens.userId, session.userId), ne(fcmTokens.token, fcmToken)));

    // Upsert token (handles shared devices switching accounts)
    await tx
      .insert(fcmTokens)
      .values({ token: fcmToken, userId: session.userId, createdAt: now })
      .onConflictDoUpdate({
        target: fcmTokens.token,
        set: { userId: session.userId, createdAt: now },
      });
  });

  return NextResponse.json({ statusMessage: "FCM token saved successfully" });
}
```

### `DELETE /api/v1/notification/token` (Logout Deregistration)

Accept an optional `{ fcmToken }` body to remove a specific device token, or omit the body to purge all tokens for the authenticated user:

```typescript
import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { fcmTokens } from "@/db/schema";
import { authenticateUser } from "@/lib/auth";

export async function DELETE(request: NextRequest) {
  const session = await authenticateUser(request);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let specificToken: string | undefined;
  try {
    const body = (await request.json()) as { fcmToken?: string };
    if (body?.fcmToken && typeof body.fcmToken === "string") {
      specificToken = body.fcmToken.trim();
    }
  } catch {
    // Body is optional on DELETE
  }

  if (specificToken) {
    await db
      .delete(fcmTokens)
      .where(and(eq(fcmTokens.token, specificToken), eq(fcmTokens.userId, session.userId)));
  } else {
    await db.delete(fcmTokens).where(eq(fcmTokens.userId, session.userId));
  }

  return NextResponse.json({ statusMessage: "FCM token removed successfully" });
}
```

---

## 5. Integration Test Verification Checklist

Verify these 7 scenarios in your automated backend test suite:

1. **Upload Auth Guard**: Unauthenticated `POST /api/v1/notification/upload-token` returns `401`.
2. **Upload Body Validation**: Missing or whitespace-only `fcmToken` returns `400`.
3. **Token Registration**: Authenticated upload persists `{ token, userId }` in `fcm_tokens` and returns `200`.
4. **Single-Device Overwrite**: Uploading a second token for the same user deletes the first token and persists only the latest token.
5. **Multi-Role Support**: Both standard users and staff/admin roles can register tokens under their respective `userId`.
6. **Non-Fatal Dispatch & Dry-Run**:
   - When `isFcmConfigured()` is `false`, `sendFcmNotification()` returns `{ success: true, reason: "FCM_DISABLED_DRY_RUN" }` without querying the DB.
   - When `isFcmConfigured()` is `true` and the user has no token, returns `{ success: false, reason: "NO_ACTIVE_DEVICE_TOKEN" }`.
   - When `isFcmConfigured()` is `true` and Firebase rejects a fake/unregistered token, `sendFcmNotification()` returns `{ success: false, error: ... }` without throwing and prunes the stale token.
7. **Logout Deregistration**: Unauthenticated `DELETE /api/v1/notification/token` returns `401`; authenticated `DELETE` removes the user's token from `fcm_tokens` and returns `200`.

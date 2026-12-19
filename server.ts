import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { execFileSync } from "child_process";
import dotenv from "dotenv";
import Stripe from "stripe";
import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

dotenv.config();

const app = express();
const PORT = 3000;
app.disable("x-powered-by");

/* =========================================================
   CONFIG & SECURITY HELPERS (Official Stripe Price IDs)
   ========================================================= */

const PLAN_CONFIG = {
  monthly: {
    priceId: "price_1Ug3yHRzCXUCCVE5q85otTNc",
    amount: 500,
    interval: "month" as const,
    intervalCount: 1,
    label: "Abbonamento Echora — Mensile",
    description: "5,00 €/mese",
  },
  annual: {
    priceId: "price_1Ug3z6RzCXUCCVE5EqELjmy8",
    amount: 5000,
    interval: "year" as const,
    intervalCount: 1,
    label: "Abbonamento Echora — Annuale",
    description: "50,00 €/anno",
  },
} as const;

const LEGACY_QUARTERLY_AMOUNT = 4500;
const SINGLE_USE_PROMO_CODE = "LAPTGLUTENFREE";
const PROMO_REDEMPTIONS_COLLECTION = "promo_redemptions";

type PaidPlan = keyof typeof PLAN_CONFIG;

export function formatDateRomeIt(dateInput: Date | string | number): string {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("it-IT", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Rome",
  });
}

const ALLOWED_EXERCISE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_AUDIO_EXTENSIONS = new Set(["webm", "mp3", "wav", "ogg", "m4a", "mp4"]);
const MAX_DEMO_AUDIO_BYTES = 10 * 1024 * 1024; // 10 MB max

function getSafeAppUrl(req?: express.Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      console.warn("APP_URL non valido ignorato.");
    }
  }

  if (req) {
    const forwardedHost = (req.headers["x-forwarded-host"] as string | undefined)?.split(",")[0]?.trim();
    const host = (forwardedHost || req.headers.host || "").trim();
    const protoHeader = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim();
    const proto = protoHeader === "https" || req.secure ? "https" : "http";
    if (host && /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(host)) {
      return `${proto}://${host}`;
    }
  }

  return `http://localhost:${PORT}`;
}

function getClientIp(req: express.Request): string {
  const xff = (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim();
  return xff || req.ip || req.socket?.remoteAddress || "unknown";
}

/* =========================================================
   HTTP SECURITY HEADERS, ORIGIN CHECK & RATE LIMITER
   ========================================================= */

app.use((req, res, next) => {
  // Never set X-Frame-Options because preview runs inside AI Studio iFrame
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=(self)");
  res.setHeader("X-DNS-Prefetch-Control", "off");

  if (req.path.startsWith("/api/") && req.path !== "/api/demo-audio-manifest") {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  }
  next();
});

const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

function createRateLimiter(bucketPrefix: string, maxRequests: number, windowMs: number) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const now = Date.now();
    if (rateLimitStore.size > 5000) {
      for (const [k, v] of rateLimitStore.entries()) {
        if (v.resetAt <= now) rateLimitStore.delete(k);
      }
    }

    const key = `${bucketPrefix}:${getClientIp(req)}`;
    const entry = rateLimitStore.get(key);
    if (!entry || entry.resetAt <= now) {
      rateLimitStore.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    if (entry.count >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        error: "Troppe richieste in un breve intervallo. Riprova tra qualche secondo.",
      });
    }

    entry.count += 1;
    return next();
  };
}

const apiGeneralLimiter = createRateLimiter("api", 120, 60_000);
const apiSensitiveLimiter = createRateLimiter("sensitive", 25, 60_000);

app.use("/api", (req, res, next) => {
  if (req.path === "/webhook" || req.path === "/health") {
    return next();
  }
  return apiGeneralLimiter(req, res, next);
});

const verifySameOriginOnApi: express.RequestHandler = (req, res, next) => {
  const origin = req.headers.origin;
  if (!origin) {
    return next();
  }

  try {
    const originUrl = new URL(origin);
    const reqHost = (
      (req.headers["x-forwarded-host"] as string | undefined)?.split(",")[0] ||
      req.headers.host ||
      ""
    ).trim().toLowerCase();

    if (reqHost && originUrl.host.toLowerCase() === reqHost) {
      return next();
    }

    const configuredAppUrl = process.env.APP_URL?.trim();
    if (configuredAppUrl) {
      try {
        if (new URL(configuredAppUrl).origin === originUrl.origin) {
          return next();
        }
      } catch {}
    }

    if (
      process.env.NODE_ENV !== "production" &&
      (originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1")
    ) {
      return next();
    }

    return res.status(403).json({ error: "Origine della richiesta non autorizzata." });
  } catch {
    return res.status(403).json({ error: "Header Origin non valido." });
  }
};

/* =========================================================
   STRIPE WEBHOOK RAW BODY
   Deve essere prima di express.json()
   ========================================================= */

app.use(
  "/api/webhook",
  express.raw({
    type: "*/*",
    limit: "2mb",
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

/* =========================================================
   STANDARD JSON & STATIC AUDIO
   ========================================================= */

app.use(express.json({ limit: "16mb" }));
app.use(express.urlencoded({ limit: "16mb", extended: true }));
app.use(
  "/audio",
  express.static(path.join(process.cwd(), "public", "audio"), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith(".mp3")) {
        res.setHeader("Content-Type", "audio/mpeg");
      } else if (filePath.endsWith(".webm")) {
        res.setHeader("Content-Type", "audio/webm");
      } else if (filePath.endsWith(".ogg")) {
        res.setHeader("Content-Type", "audio/ogg");
      } else if (filePath.endsWith(".wav")) {
        res.setHeader("Content-Type", "audio/wav");
      } else if (filePath.endsWith(".m4a") || filePath.endsWith(".mp4")) {
        res.setHeader("Content-Type", "audio/mp4");
      }
      res.setHeader("Accept-Ranges", "bytes");
    },
  }),
  // Prevent missing audio files from falling through to Vite SPA index.html
  (_req, res) => {
    res.status(404).type("application/json").json({ error: "Audio demo non trovato." });
  }
);

/* =========================================================
   STRIPE CLIENT
   ========================================================= */

function getStripe(): Stripe | null {
  let secretKey = (
    process.env.STRIPE_SECRET_KEY ||
    process.env.STRIPE_SECRET ||
    process.env.STRIPE_KEY
  )?.trim();

  if (secretKey) {
    if (
      (secretKey.startsWith('"') && secretKey.endsWith('"')) ||
      (secretKey.startsWith("'") && secretKey.endsWith("'"))
    ) {
      secretKey = secretKey.slice(1, -1).trim();
    }
  }

  if (
    !secretKey ||
    secretKey === "sk_test_..." ||
    secretKey === "MY_STRIPE_SECRET_KEY"
  ) {
    return null;
  }

  return new Stripe(secretKey);
}

/* =========================================================
   FIREBASE ADMIN
   ========================================================= */

function getAdminDb() {
  const projectId =
    process.env.FIREBASE_PROJECT_ID ||
    process.env.VITE_FIREBASE_PROJECT_ID ||
    "gen-lang-client-0054933986";

  const dbId =
    process.env.FIREBASE_DATABASE_ID ||
    process.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID ||
    process.env.VITE_FIREBASE_DATABASE_ID ||
    "ai-studio-echoradeploy-9b95225c-27f6-4733-b92a-916cea167cc6";

  if (getApps().length === 0) {
    try {
      if (process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT) {
        const serviceAccount = JSON.parse(
          process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT
        );

        initializeApp({
          credential: cert(serviceAccount),
          projectId,
        });
      } else {
        initializeApp({
          projectId,
        });
      }
    } catch (e) {
      console.warn("Firebase Admin Init warning:", e);
    }
  }

  const defaultApp = getApps()[0];

  if (!defaultApp) {
    return null;
  }

  return dbId && dbId !== "(default)"
    ? getFirestore(defaultApp, dbId)
    : getFirestore(defaultApp);
}

function getAdminAuth() {
  getAdminDb();
  const defaultApp = getApps()[0];
  if (!defaultApp) {
    return null;
  }
  return getAuth(defaultApp);
}

/* =========================================================
   AUTHENTICATION MIDDLEWARE (FIREBASE ID TOKEN)
   ========================================================= */

interface AuthenticatedRequest extends express.Request {
  user?: {
    uid: string;
    email?: string;
    emailVerified: boolean;
    name?: string;
  };
}

const AUTHORIZED_COACH_EMAILS = new Set([
  "francesca.atzei0@gmail.com",
]);

function isAuthorizedCoach(email?: string, emailVerified?: boolean): boolean {
  if (!email || emailVerified !== true) return false;
  const cleanEmail = email.trim().toLowerCase();
  if (AUTHORIZED_COACH_EMAILS.has(cleanEmail)) return true;
  if (process.env.COACH_EMAIL && cleanEmail === process.env.COACH_EMAIL.trim().toLowerCase()) return true;
  return false;
}

const requireAuth = async (
  req: AuthenticatedRequest,
  res: express.Response,
  next: express.NextFunction
) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Autenticazione richiesta: token Bearer mancante o non valido.",
    });
  }

  const idToken = authHeader.slice("Bearer ".length).trim();

  if (!idToken || idToken.length > 8192) {
    return res.status(401).json({
      error: "Autenticazione richiesta: token Bearer non valido.",
    });
  }

  const adminAuth = getAdminAuth();
  if (!adminAuth) {
    console.error("Auth error: Firebase Admin Auth non inizializzato.");
    return res.status(500).json({
      error: "Servizio di autenticazione temporaneamente non disponibile.",
    });
  }

  try {
    const decodedToken = await adminAuth.verifyIdToken(idToken);
    if (!decodedToken?.uid) {
      return res.status(401).json({
        error: "Token di autenticazione non valido o scaduto.",
      });
    }

    req.user = {
      uid: decodedToken.uid,
      email: decodedToken.email,
      emailVerified: Boolean(decodedToken.email_verified),
      name: decodedToken.name,
    };
    return next();
  } catch (err: any) {
    console.warn("Verifica crittografica Firebase ID Token fallita:", err?.code || "invalid_token");
    return res.status(401).json({
      error: "Token di autenticazione non valido o scaduto.",
    });
  }
};

const requireCoachAuth = async (
  req: AuthenticatedRequest,
  res: express.Response,
  next: express.NextFunction
) => {
  await requireAuth(req, res, () => {
    if (!isAuthorizedCoach(req.user?.email, req.user?.emailVerified)) {
      return res.status(403).json({
        error: "Accesso negato: operazione riservata esclusivamente all'account Coach verificato.",
      });
    }
    next();
  });
};

/* =========================================================
   IN-MEMORY FALLBACK & STRIPE EVENT DEDUPLICATION
   ========================================================= */

const subscriptionsMap = new Map<
  string,
  {
    subscriptionStatus: string;
    subscriptionPlan?: string | null;
    subscriptionPeriodStart?: string | null;
    subscriptionPeriodEnd?: string | null;
    cancelAtPeriodEnd?: boolean;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;

    pendingPlan?: PaidPlan | null;
    pendingPlanAmount?: number | null;
    pendingPlanPaymentIntentId?: string | null;
    pendingPlanStartsAt?: string | null;
    pendingPlanInvoiceItemId?: string | null;
    stripeScheduleId?: string | null;
    lastStripeEventCreated?: number;

    updatedAt: string;
  }
>();

const processedStripeEvents = new Map<string, number>();
const inFlightStripeEvents = new Map<string, { ownerId: string; expiresAtMs: number }>();

function getWebhookLockLeaseMs(): number {
  const parsed = Number(process.env.ECHORA_WEBHOOK_LEASE_MS);
  if (Number.isFinite(parsed) && parsed >= 20) {
    return Math.floor(parsed);
  }
  return 90_000;
}

class FirestoreUnavailableError extends Error {
  statusCode = 503;
  constructor(
    message = "Database Firestore non disponibile. Impossibile verificare o salvare in sicurezza lo stato dell'abbonamento."
  ) {
    super(message);
    this.name = "FirestoreUnavailableError";
  }
}

class WebhookLockLostError extends Error {
  statusCode = 409;
  constructor(eventId: string) {
    super(`Lock webhook scaduto o riassegnato per l'evento ${eventId}.`);
    this.name = "WebhookLockLostError";
  }
}

class PromoCodeError extends Error {
  statusCode: number;
  errorCode: string;
  constructor(statusCode: number, errorCode: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.name = "PromoCodeError";
  }
}

const inFlightPromoLocks = new Map<string, { ownerId: string; expiresAtMs: number }>();

interface StripeEventLockResult {
  acquired: boolean;
  alreadyProcessed: boolean;
  inProgress: boolean;
  ownerId: string | null;
  acquiredFirestoreLock: boolean;
  attempt: number;
}

function recordProcessedEventMemory(eventId: string) {
  if (processedStripeEvents.size >= 5000) {
    const oldestKey = processedStripeEvents.keys().next().value;
    if (oldestKey) processedStripeEvents.delete(oldestKey);
  }
  processedStripeEvents.set(eventId, Date.now());
}

/* =========================================================
   FIRESTORE HELPERS
   ========================================================= */

async function safeFirestoreSet(
  userId: string,
  data: Record<string, any>,
  throwOnError = false
) {
  try {
    const db = getAdminDb();

    if (!db) {
      if (throwOnError) {
        throw new FirestoreUnavailableError();
      }
      return;
    }

    await db
      .collection("users")
      .doc(userId)
      .set(data, { merge: true });
  } catch (e: any) {
    console.warn("Firestore Admin sync note:", e?.code || e?.message || "sync_error");
    if (throwOnError) {
      if (e instanceof FirestoreUnavailableError) throw e;
      throw new FirestoreUnavailableError(
        "Errore di comunicazione con Firestore durante il salvataggio dello stato abbonamento."
      );
    }
  }
}

async function safeFirestoreGetState(
  userId: string
): Promise<{ available: boolean; data: Record<string, any> | null }> {
  try {
    const db = getAdminDb();

    if (db) {
      const docSnap = await db
        .collection("users")
        .doc(userId)
        .get();

      return {
        available: true,
        data: docSnap.exists ? (docSnap.data() || null) : null,
      };
    }
  } catch (e: any) {
    console.warn("Firestore Admin read note:", e?.code || e?.message || "read_error");
  }

  return { available: false, data: null };
}

async function safeFirestoreGet(
  userId: string
): Promise<Record<string, any> | null> {
  const state = await safeFirestoreGetState(userId);
  if (!state.available) {
    throw new FirestoreUnavailableError();
  }
  return state.data;
}

async function acquireStripeEventLock(
  event: Stripe.Event
): Promise<StripeEventLockResult> {
  const nowMs = Date.now();
  const leaseMs = getWebhookLockLeaseMs();
  const ownerId = crypto.randomUUID();
  const leaseExpiresAtMs = nowMs + leaseMs;

  const localInFlight = inFlightStripeEvents.get(event.id);
  if (localInFlight && localInFlight.expiresAtMs > nowMs) {
    return {
      acquired: false,
      alreadyProcessed: false,
      inProgress: true,
      ownerId: null,
      acquiredFirestoreLock: false,
      attempt: 0,
    };
  }

  // Synchronous in-process guard prevents same-instance parallel webhook races before await
  inFlightStripeEvents.set(event.id, { ownerId, expiresAtMs: leaseExpiresAtMs });

  try {
    const db = getAdminDb();
    if (!db) {
      if (inFlightStripeEvents.get(event.id)?.ownerId === ownerId) {
        inFlightStripeEvents.delete(event.id);
      }
      throw new FirestoreUnavailableError();
    }

    const docRef = db.collection("stripe_webhook_events").doc(event.id);
    const txResult = await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(docRef);
      if (snap.exists) {
        const data = snap.data() || {};
        if (data.status === "processed") {
          return {
            acquired: false,
            alreadyProcessed: true,
            inProgress: false,
            ownerId: null,
            acquiredFirestoreLock: false,
            attempt: Number(data.attempt) || 1,
          } satisfies StripeEventLockResult;
        }

        const existingLeaseExpiresAtMs =
          typeof data.leaseExpiresAtMs === "number"
            ? data.leaseExpiresAtMs
            : data.startedAt
              ? new Date(data.startedAt).getTime() + leaseMs
              : 0;

        if (data.status === "processing" && existingLeaseExpiresAtMs > nowMs) {
          return {
            acquired: false,
            alreadyProcessed: false,
            inProgress: true,
            ownerId: null,
            acquiredFirestoreLock: false,
            attempt: Number(data.attempt) || 1,
          } satisfies StripeEventLockResult;
        }

        // Expired lease or abandoned lock: atomic takeover by new ownerId
        const nextAttempt = (typeof data.attempt === "number" ? data.attempt : 1) + 1;
        tx.set(
          docRef,
          {
            eventId: event.id,
            type: event.type,
            created: event.created,
            status: "processing",
            ownerId,
            previousOwnerId: data.ownerId || null,
            attempt: nextAttempt,
            startedAt: new Date(nowMs).toISOString(),
            startedAtMs: nowMs,
            leaseExpiresAtMs,
            recoveredAt: new Date(nowMs).toISOString(),
          },
          { merge: true }
        );
        return {
          acquired: true,
          alreadyProcessed: false,
          inProgress: false,
          ownerId,
          acquiredFirestoreLock: true,
          attempt: nextAttempt,
        } satisfies StripeEventLockResult;
      }

      tx.set(docRef, {
        eventId: event.id,
        type: event.type,
        created: event.created,
        status: "processing",
        ownerId,
        previousOwnerId: null,
        attempt: 1,
        startedAt: new Date(nowMs).toISOString(),
        startedAtMs: nowMs,
        leaseExpiresAtMs,
      });
      return {
        acquired: true,
        alreadyProcessed: false,
        inProgress: false,
        ownerId,
        acquiredFirestoreLock: true,
        attempt: 1,
      } satisfies StripeEventLockResult;
    });

    if (!txResult.acquired) {
      if (inFlightStripeEvents.get(event.id)?.ownerId === ownerId) {
        inFlightStripeEvents.delete(event.id);
      }
      if (txResult.alreadyProcessed) {
        recordProcessedEventMemory(event.id);
      }
    }

    return txResult;
  } catch (err: any) {
    if (inFlightStripeEvents.get(event.id)?.ownerId === ownerId) {
      inFlightStripeEvents.delete(event.id);
    }
    if (err instanceof FirestoreUnavailableError) {
      throw err;
    }
    console.warn("Webhook lock transaction failed:", err?.code || err?.message || err);
    throw new FirestoreUnavailableError(
      "Impossibile acquisire il lock Firestore per il webhook Stripe."
    );
  }
}

async function assertWebhookLockStillOwned(
  eventId: string,
  lock: StripeEventLockResult
): Promise<void> {
  const db = getAdminDb();
  if (!db) {
    throw new FirestoreUnavailableError();
  }
  const snap = await db.collection("stripe_webhook_events").doc(eventId).get();
  if (!snap.exists) {
    throw new WebhookLockLostError(eventId);
  }
  const data = snap.data() || {};
  if (data.status !== "processing" || data.ownerId !== lock.ownerId) {
    throw new WebhookLockLostError(eventId);
  }
}

async function commitWebhookUserUpdateAndMarkProcessed(
  userId: string,
  event: Stripe.Event,
  lock: StripeEventLockResult,
  userUpdate: Record<string, any>,
  extraMeta?: Record<string, any>
): Promise<{ stale: boolean }> {
  const db = getAdminDb();
  if (!db) {
    throw new FirestoreUnavailableError();
  }
  const eventRef = db.collection("stripe_webhook_events").doc(event.id);
  const userRef = db.collection("users").doc(userId);

  const txResult = await db.runTransaction(async (tx: any) => {
    const eventSnap = await tx.get(eventRef);
    if (!eventSnap.exists) {
      throw new WebhookLockLostError(event.id);
    }
    const eventData = eventSnap.data() || {};
    if (eventData.status !== "processing" || eventData.ownerId !== lock.ownerId) {
      throw new WebhookLockLostError(event.id);
    }

    const userSnap = await tx.get(userRef);
    const currentUserData = userSnap.exists ? (userSnap.data() || {}) : {};
    const currentLastCreated =
      typeof currentUserData.lastStripeEventCreated === "number"
        ? currentUserData.lastStripeEventCreated
        : 0;

    if (currentLastCreated > event.created) {
      tx.set(
        eventRef,
        {
          eventId: event.id,
          type: event.type,
          created: event.created,
          status: "processed",
          ownerId: lock.ownerId,
          processedAt: new Date().toISOString(),
          staleSkipped: true,
        },
        { merge: true }
      );
      return { stale: true, mergedUser: null };
    }

    tx.set(userRef, userUpdate, { merge: true });
    tx.set(
      eventRef,
      {
        eventId: event.id,
        type: event.type,
        created: event.created,
        status: "processed",
        ownerId: lock.ownerId,
        processedAt: new Date().toISOString(),
        ...(extraMeta || {}),
      },
      { merge: true }
    );
    return {
      stale: false,
      mergedUser: { ...currentUserData, ...userUpdate },
    };
  });

  if (inFlightStripeEvents.get(event.id)?.ownerId === lock.ownerId) {
    inFlightStripeEvents.delete(event.id);
  }
  recordProcessedEventMemory(event.id);
  if (!txResult.stale && txResult.mergedUser) {
    subscriptionsMap.set(userId, normalizeSubscriptionDataFromDb(txResult.mergedUser));
  }
  return { stale: txResult.stale };
}

async function markStripeEventProcessed(
  event: Stripe.Event,
  lock: StripeEventLockResult,
  extraMeta?: Record<string, any>
): Promise<void> {
  const db = getAdminDb();
  if (!db) {
    throw new FirestoreUnavailableError();
  }
  const eventRef = db.collection("stripe_webhook_events").doc(event.id);
  await db.runTransaction(async (tx: any) => {
    const snap = await tx.get(eventRef);
    if (!snap.exists) {
      throw new WebhookLockLostError(event.id);
    }
    const data = snap.data() || {};
    if (data.status !== "processing" || data.ownerId !== lock.ownerId) {
      throw new WebhookLockLostError(event.id);
    }
    tx.set(
      eventRef,
      {
        eventId: event.id,
        type: event.type,
        created: event.created,
        status: "processed",
        ownerId: lock.ownerId,
        processedAt: new Date().toISOString(),
        ...(extraMeta || {}),
      },
      { merge: true }
    );
  });
  if (inFlightStripeEvents.get(event.id)?.ownerId === lock.ownerId) {
    inFlightStripeEvents.delete(event.id);
  }
  recordProcessedEventMemory(event.id);
}

async function releaseStripeEventLockOnError(
  eventId: string,
  lock: StripeEventLockResult
): Promise<void> {
  if (lock.ownerId && inFlightStripeEvents.get(eventId)?.ownerId === lock.ownerId) {
    inFlightStripeEvents.delete(eventId);
  }
  processedStripeEvents.delete(eventId);
  if (!lock.acquiredFirestoreLock || !lock.ownerId) return;
  try {
    const db = getAdminDb();
    if (db) {
      const eventRef = db.collection("stripe_webhook_events").doc(eventId);
      await db.runTransaction(async (tx: any) => {
        const snap = await tx.get(eventRef);
        if (!snap.exists) return;
        const data = snap.data() || {};
        if (data.status === "processing" && data.ownerId === lock.ownerId) {
          tx.delete(eventRef);
        }
      });
    }
  } catch {
    // Ignore cleanup errors
  }
}

/* =========================================================
   PROMO CODE HELPERS (LAPTGLUTENFREE: 1x PER UID, MONTHLY)
   ========================================================= */

function normalizePromoCodeInput(rawCode: unknown): string {
  if (typeof rawCode !== "string") return "";
  return rawCode.trim().toUpperCase();
}

function getPromoDocId(code: string, userId: string): string {
  return `${code.toUpperCase()}__${userId}`;
}

async function lookupActiveStripePromotionCode(
  stripe: Stripe,
  rawCode: string
): Promise<{
  promoCode: Stripe.PromotionCode;
  coupon: Stripe.Coupon | null;
  couponId: string | null;
} | null> {
  const trimmed = rawCode.trim();
  if (!trimmed) return null;

  let listRes = await stripe.promotionCodes.list({
    code: trimmed,
    active: true,
    limit: 1,
  });

  if ((!listRes?.data || listRes.data.length === 0) && trimmed !== trimmed.toUpperCase()) {
    listRes = await stripe.promotionCodes.list({
      code: trimmed.toUpperCase(),
      active: true,
      limit: 1,
    });
  }

  const promo = listRes?.data?.[0];
  if (!promo || promo.active === false) {
    return null;
  }

  const rawCoupon = (promo as any).coupon ?? promo.promotion?.coupon ?? null;
  let couponObj: Stripe.Coupon | null = null;
  let couponId: string | null = null;

  if (rawCoupon && typeof rawCoupon === "object") {
    couponObj = rawCoupon as Stripe.Coupon;
    couponId = couponObj.id || null;
  } else if (typeof rawCoupon === "string") {
    couponId = rawCoupon;
  }

  if (
    couponId &&
    typeof stripe.coupons?.retrieve === "function" &&
    (!couponObj ||
      !Object.prototype.hasOwnProperty.call(couponObj, "applies_to") ||
      (couponObj as any).applies_to === undefined)
  ) {
    try {
      const retrieved = await stripe.coupons.retrieve(couponId, {
        expand: ["applies_to"],
      });
      if (!retrieved || (retrieved as any).deleted) {
        return null;
      }
      couponObj = retrieved;
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.code === "resource_missing") {
        return null;
      }
      throw new PromoCodeError(
        502,
        "STRIPE_COUPON_RETRIEVE_FAILED",
        "Impossibile verificare i dettagli del coupon su Stripe. Nessun riscatto è stato registrato."
      );
    }
  }

  if (!couponObj || couponObj.valid === false) {
    return null;
  }

  return {
    promoCode: promo,
    coupon: couponObj,
    couponId,
  };
}

async function getPromoRedemptionState(
  code: string,
  userId: string
): Promise<{
  exists: boolean;
  status: "reserving" | "redeemed" | null;
  flow: "checkout" | "existing_subscription" | null;
  checkoutSessionId: string | null;
  leaseExpiresAtMs: number;
  redeemedAt: string | null;
}> {
  const db = getAdminDb();
  if (!db) {
    throw new FirestoreUnavailableError();
  }
  const snap = await db
    .collection(PROMO_REDEMPTIONS_COLLECTION)
    .doc(getPromoDocId(code, userId))
    .get();

  if (!snap.exists) {
    return {
      exists: false,
      status: null,
      flow: null,
      checkoutSessionId: null,
      leaseExpiresAtMs: 0,
      redeemedAt: null,
    };
  }

  const data = snap.data() || {};
  return {
    exists: true,
    status: data.status === "redeemed" || data.status === "reserving" ? data.status : null,
    flow:
      data.flow === "checkout" || data.flow === "existing_subscription"
        ? data.flow
        : null,
    checkoutSessionId: typeof data.checkoutSessionId === "string" ? data.checkoutSessionId : null,
    leaseExpiresAtMs: typeof data.leaseExpiresAtMs === "number" ? data.leaseExpiresAtMs : 0,
    redeemedAt: typeof data.redeemedAt === "string" ? data.redeemedAt : null,
  };
}

async function reservePromoRedemption(
  code: string,
  userId: string,
  flow: "checkout" | "existing_subscription"
): Promise<{ ownerId: string; docId: string }> {
  const normalizedCode = code.toUpperCase();
  const docId = getPromoDocId(normalizedCode, userId);
  const nowMs = Date.now();
  const ownerId = crypto.randomUUID();
  const leaseExpiresAtMs = nowMs + 90_000;

  const localLock = inFlightPromoLocks.get(docId);
  if (localLock && localLock.expiresAtMs > nowMs) {
    throw new PromoCodeError(
      409,
      "PROMO_REDEMPTION_IN_PROGRESS",
      `Applicazione del codice promozionale ${normalizedCode} già in corso per questo account. Attendi qualche secondo.`
    );
  }
  inFlightPromoLocks.set(docId, { ownerId, expiresAtMs: leaseExpiresAtMs });

  try {
    const db = getAdminDb();
    if (!db) {
      throw new FirestoreUnavailableError();
    }

    const docRef = db.collection(PROMO_REDEMPTIONS_COLLECTION).doc(docId);
    const nowIso = new Date(nowMs).toISOString();

    await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(docRef);
      if (snap.exists) {
        const data = snap.data() || {};
        if (data.status === "redeemed") {
          throw new PromoCodeError(
            409,
            "PROMO_ALREADY_REDEEMED",
            `Il codice promozionale ${normalizedCode} è già stato riscattato su questo account Echora e può essere utilizzato una sola volta per account.`
          );
        }

        const existingLease =
          typeof data.leaseExpiresAtMs === "number" ? data.leaseExpiresAtMs : 0;
        if (data.status === "reserving" && existingLease > nowMs) {
          if (data.flow === "checkout" && data.checkoutSessionId) {
            throw new PromoCodeError(
              409,
              "PROMO_CHECKOUT_IN_PROGRESS",
              `È già aperta una sessione di Checkout con il codice ${normalizedCode}. Completa o annulla il tentativo precedente prima di riprovare.`
            );
          }
          throw new PromoCodeError(
            409,
            "PROMO_REDEMPTION_IN_PROGRESS",
            `Applicazione del codice promozionale ${normalizedCode} già in corso per questo account. Attendi qualche secondo.`
          );
        }

        tx.set(docRef, {
          code: normalizedCode,
          uid: userId,
          status: "reserving",
          flow,
          lockOwnerId: ownerId,
          leaseExpiresAtMs,
          checkoutSessionId: null,
          stripePromotionCodeId: null,
          stripeCouponId: null,
          stripeCustomerId: null,
          stripeSubscriptionId: null,
          redeemedAt: null,
          createdAt: data.createdAt || nowIso,
          updatedAt: nowIso,
        });
        return;
      }

      tx.set(docRef, {
        code: normalizedCode,
        uid: userId,
        status: "reserving",
        flow,
        lockOwnerId: ownerId,
        leaseExpiresAtMs,
        checkoutSessionId: null,
        stripePromotionCodeId: null,
        stripeCouponId: null,
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        redeemedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    return { ownerId, docId };
  } catch (err) {
    if (inFlightPromoLocks.get(docId)?.ownerId === ownerId) {
      inFlightPromoLocks.delete(docId);
    }
    throw err;
  }
}

async function attachCheckoutSessionToPromoReservation(
  code: string,
  userId: string,
  ownerId: string,
  session: Stripe.Checkout.Session,
  promoMeta?: { promoCodeId?: string | null; couponId?: string | null }
): Promise<void> {
  const normalizedCode = code.toUpperCase();
  const docId = getPromoDocId(normalizedCode, userId);
  if (inFlightPromoLocks.get(docId)?.ownerId === ownerId) {
    inFlightPromoLocks.delete(docId);
  }
  const db = getAdminDb();
  if (!db) return;

  const docRef = db.collection(PROMO_REDEMPTIONS_COLLECTION).doc(docId);
  const sessionExpiryMs =
    typeof session.expires_at === "number" && session.expires_at > 0
      ? session.expires_at * 1000
      : Date.now() + 30 * 60_000;

  await db.runTransaction(async (tx: any) => {
    const snap = await tx.get(docRef);
    if (!snap.exists) return;
    const data = snap.data() || {};
    if (data.status === "reserving" && data.lockOwnerId === ownerId) {
      tx.set(
        docRef,
        {
          checkoutSessionId: session.id,
          stripePromotionCodeId: promoMeta?.promoCodeId || data.stripePromotionCodeId || null,
          stripeCouponId: promoMeta?.couponId || data.stripeCouponId || null,
          leaseExpiresAtMs: sessionExpiryMs,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
    }
  });
}

async function finalizePromoRedemption(params: {
  code: string;
  userId: string;
  flow: "checkout" | "existing_subscription";
  ownerId?: string | null;
  checkoutSessionId?: string | null;
  stripePromotionCodeId?: string | null;
  stripeCouponId?: string | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
}): Promise<{ redeemed: boolean; alreadyRedeemedSameEntity: boolean }> {
  const normalizedCode = params.code.toUpperCase();
  const docId = getPromoDocId(normalizedCode, params.userId);
  const db = getAdminDb();
  if (!db) {
    throw new FirestoreUnavailableError();
  }

  const docRef = db.collection(PROMO_REDEMPTIONS_COLLECTION).doc(docId);
  const nowIso = new Date().toISOString();

  const res = await db.runTransaction(async (tx: any) => {
    const snap = await tx.get(docRef);
    if (snap.exists) {
      const data = snap.data() || {};
      if (data.status === "redeemed") {
        const sameCheckout =
          Boolean(params.checkoutSessionId) && data.checkoutSessionId === params.checkoutSessionId;
        const sameSub =
          Boolean(params.stripeSubscriptionId) &&
          data.stripeSubscriptionId === params.stripeSubscriptionId;
        if (sameCheckout || sameSub) {
          return { redeemed: true, alreadyRedeemedSameEntity: true };
        }
        return { redeemed: false, alreadyRedeemedSameEntity: false };
      }

      if (
        params.flow === "existing_subscription" &&
        params.ownerId &&
        data.status === "reserving" &&
        data.lockOwnerId &&
        data.lockOwnerId !== params.ownerId
      ) {
        throw new PromoCodeError(
          409,
          "PROMO_LOCK_LOST",
          "Lock promozionale scaduto o riassegnato durante l'operazione."
        );
      }
    }

    const prevData = snap.exists ? (snap.data() || {}) : {};
    tx.set(
      docRef,
      {
        code: normalizedCode,
        uid: params.userId,
        status: "redeemed",
        flow: params.flow,
        lockOwnerId: null,
        leaseExpiresAtMs: null,
        checkoutSessionId: params.checkoutSessionId ?? prevData.checkoutSessionId ?? null,
        stripePromotionCodeId:
          params.stripePromotionCodeId ?? prevData.stripePromotionCodeId ?? null,
        stripeCouponId: params.stripeCouponId ?? prevData.stripeCouponId ?? null,
        stripeCustomerId: params.stripeCustomerId ?? prevData.stripeCustomerId ?? null,
        stripeSubscriptionId:
          params.stripeSubscriptionId ?? prevData.stripeSubscriptionId ?? null,
        redeemedAt: nowIso,
        createdAt: prevData.createdAt || nowIso,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    return { redeemed: true, alreadyRedeemedSameEntity: false };
  });

  if (params.ownerId && inFlightPromoLocks.get(docId)?.ownerId === params.ownerId) {
    inFlightPromoLocks.delete(docId);
  }
  return res;
}

async function releasePromoReservation(
  code: string,
  userId: string,
  ownerId?: string | null,
  checkoutSessionId?: string | null
): Promise<boolean> {
  const normalizedCode = code.toUpperCase();
  const docId = getPromoDocId(normalizedCode, userId);

  if (ownerId && inFlightPromoLocks.get(docId)?.ownerId === ownerId) {
    inFlightPromoLocks.delete(docId);
  } else if (!ownerId) {
    inFlightPromoLocks.delete(docId);
  }

  try {
    const db = getAdminDb();
    if (!db) return false;
    const docRef = db.collection(PROMO_REDEMPTIONS_COLLECTION).doc(docId);
    return await db.runTransaction(async (tx: any) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) return false;
      const data = snap.data() || {};
      if (data.status !== "reserving") return false;
      if (ownerId && data.lockOwnerId !== ownerId) return false;
      if (
        checkoutSessionId &&
        data.checkoutSessionId &&
        data.checkoutSessionId !== checkoutSessionId
      ) {
        return false;
      }
      tx.delete(docRef);
      return true;
    });
  } catch {
    return false;
  }
}

async function detectSingleUsePromoInCheckout(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  expandedSub?: Stripe.Subscription | null
): Promise<{ used: boolean; promoCodeId: string | null; couponId: string | null }> {
  const metaPromo = normalizePromoCodeInput(session.metadata?.promoCode);
  let promoCodeId: string | null =
    typeof session.metadata?.promoCodeId === "string" ? session.metadata.promoCodeId : null;
  let couponId: string | null =
    typeof session.metadata?.couponId === "string" ? session.metadata.couponId : null;

  if (metaPromo === SINGLE_USE_PROMO_CODE) {
    return { used: true, promoCodeId, couponId };
  }

  const breakdownDiscounts = Array.isArray((session as any).total_details?.breakdown?.discounts)
    ? (session as any).total_details.breakdown.discounts
    : [];
  const subDiscounts = [
    ...(Array.isArray((expandedSub as any)?.discounts) ? (expandedSub as any).discounts : []),
    ...((expandedSub as any)?.discount ? [(expandedSub as any).discount] : []),
  ];

  const allDiscounts = [...breakdownDiscounts, ...subDiscounts];
  for (const entry of allDiscounts) {
    if (!entry) continue;
    const dObj = entry.discount && typeof entry.discount === "object" ? entry.discount : entry;
    const promoRef = dObj?.promotion_code ?? entry?.promotion_code;
    const couponRef = dObj?.source?.coupon ?? dObj?.coupon ?? entry?.coupon;
    const foundCouponId = typeof couponRef === "string" ? couponRef : couponRef?.id || null;

    if (promoRef && typeof promoRef === "object") {
      if (normalizePromoCodeInput(promoRef.code) === SINGLE_USE_PROMO_CODE) {
        return { used: true, promoCodeId: promoRef.id || null, couponId: foundCouponId };
      }
    } else if (typeof promoRef === "string" && typeof stripe.promotionCodes?.retrieve === "function") {
      try {
        const retrievedPromo = await stripe.promotionCodes.retrieve(promoRef);
        if (normalizePromoCodeInput(retrievedPromo?.code) === SINGLE_USE_PROMO_CODE) {
          return { used: true, promoCodeId: retrievedPromo.id, couponId: foundCouponId };
        }
      } catch {}
    }
  }

  return { used: false, promoCodeId: null, couponId: null };
}

function formatEuroFromCents(cents: number): string {
  return `${(cents / 100).toFixed(2).replace(".", ",")} €`;
}

async function getSubscriptionItemPrices(
  stripe: Stripe,
  subscription: Stripe.Subscription
): Promise<Stripe.Price[]> {
  const items = Array.isArray(subscription.items?.data) ? subscription.items.data : [];
  const prices: Stripe.Price[] = [];
  for (const item of items) {
    const rawPrice = item?.price;
    if (!rawPrice) continue;
    if (typeof rawPrice === "object") {
      prices.push(rawPrice as Stripe.Price);
    } else if (typeof rawPrice === "string" && typeof stripe.prices?.retrieve === "function") {
      try {
        const retrieved = await stripe.prices.retrieve(rawPrice);
        if (retrieved && !(retrieved as any).deleted) {
          prices.push(retrieved);
        }
      } catch {}
    }
  }
  return prices;
}

async function verifyCouponEligibilityForMonthlyPrice(
  stripe: Stripe,
  promoLookup: {
    promoCode: Stripe.PromotionCode;
    coupon: Stripe.Coupon | null;
    couponId: string | null;
  },
  monthlyPriceId: string,
  existingPriceObj?: Stripe.Price | null,
  customerId?: string | null
): Promise<{
  ok: boolean;
  monthlyProductId?: string | null;
  statusCode?: number;
  errorCode?: string;
  error?: string;
}> {
  const { promoCode, coupon } = promoLookup;

  if (!promoCode || promoCode.active === false) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: "PROMO_INVALID_OR_INACTIVE",
      error: "Il codice promozionale LAPTGLUTENFREE non è valido o non è attivo su Stripe.",
    };
  }

  if (!coupon || coupon.valid === false) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: "PROMO_INVALID_OR_INACTIVE",
      error: "Il coupon associato al codice promozionale LAPTGLUTENFREE non è più valido su Stripe.",
    };
  }

  const restrictedPromoCustomer =
    typeof promoCode.customer === "string"
      ? promoCode.customer
      : promoCode.customer?.id || null;
  if (restrictedPromoCustomer && customerId && restrictedPromoCustomer !== customerId) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: "PROMO_COUPON_INCOMPATIBLE",
      error: "Il codice promozionale non è utilizzabile su questo account cliente Stripe.",
    };
  }

  if (
    typeof promoCode.max_redemptions === "number" &&
    promoCode.times_redeemed >= promoCode.max_redemptions
  ) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: "PROMO_INVALID_OR_INACTIVE",
      error: "Il codice promozionale ha raggiunto il limite massimo di utilizzi su Stripe.",
    };
  }

  if (
    typeof coupon.max_redemptions === "number" &&
    coupon.times_redeemed >= coupon.max_redemptions
  ) {
    return {
      ok: false,
      statusCode: 400,
      errorCode: "PROMO_INVALID_OR_INACTIVE",
      error: "Il coupon promozionale ha raggiunto il limite massimo di riscatti su Stripe.",
    };
  }

  if (
    typeof promoCode.restrictions?.minimum_amount === "number" &&
    promoCode.restrictions.minimum_amount > PLAN_CONFIG.monthly.amount &&
    (!promoCode.restrictions.minimum_amount_currency ||
      promoCode.restrictions.minimum_amount_currency.toLowerCase() === "eur")
  ) {
    return {
      ok: false,
      statusCode: 422,
      errorCode: "PROMO_COUPON_INCOMPATIBLE",
      error: "Il codice promozionale richiede un importo minimo superiore al piano mensile (5,00 €).",
    };
  }

  let monthlyPriceObj: Stripe.Price | null =
    existingPriceObj && existingPriceObj.id === monthlyPriceId ? existingPriceObj : null;
  if (!monthlyPriceObj && typeof stripe.prices?.retrieve === "function") {
    try {
      const retrievedPrice = await stripe.prices.retrieve(monthlyPriceId);
      if (retrievedPrice && !(retrievedPrice as any).deleted) {
        monthlyPriceObj = retrievedPrice;
      }
    } catch {}
  }

  const monthlyProductId = monthlyPriceObj
    ? typeof monthlyPriceObj.product === "string"
      ? monthlyPriceObj.product
      : monthlyPriceObj.product?.id || null
    : null;

  const eligibleProducts = Array.isArray((coupon as any).applies_to?.products)
    ? ((coupon as any).applies_to.products as string[])
    : [];

  if (eligibleProducts.length > 0 && monthlyProductId && !eligibleProducts.includes(monthlyProductId)) {
    return {
      ok: false,
      statusCode: 422,
      errorCode: "PROMO_COUPON_PRODUCT_MISMATCH",
      error:
        "Il coupon Stripe associato a LAPTGLUTENFREE non è abilitato per il prodotto del piano mensile configurato e non può applicare lo sconto.",
    };
  }

  const expectedCurrency = (monthlyPriceObj?.currency || "eur").toLowerCase();
  if (coupon.currency && coupon.currency.toLowerCase() !== expectedCurrency) {
    return {
      ok: false,
      statusCode: 422,
      errorCode: "PROMO_DISCOUNT_MISMATCH",
      error: "La valuta del coupon Stripe non corrisponde alla valuta EUR del piano mensile.",
    };
  }

  const discountedCents = applyCouponToCents(PLAN_CONFIG.monthly.amount, coupon);
  if (discountedCents !== 0) {
    return {
      ok: false,
      statusCode: 422,
      errorCode: "PROMO_DISCOUNT_MISMATCH",
      error:
        "Il coupon Stripe associato a LAPTGLUTENFREE non corrisponde allo sconto previsto di 5,00 € sul piano mensile.",
    };
  }

  return { ok: true, monthlyProductId };
}

async function verifyStripeInvoicePreviewDiscount(
  stripe: Stripe,
  params: {
    customerId: string;
    subscriptionId: string;
    overrideDiscounts?: Stripe.InvoiceCreatePreviewParams.Discount[];
    promoCodeId: string | null;
    couponId: string | null;
    expectedMinDiscountCents: number;
    requireSingleUseExact: boolean;
  }
): Promise<{
  ok: boolean;
  errorCode?: string;
  error?: string;
  subtotalCents: number | null;
  totalCents: number | null;
  amountDueCents: number | null;
  matchedDiscountCents: number;
  totalDiscountCents: number;
}> {
  if (typeof (stripe.invoices as any)?.createPreview !== "function") {
    return {
      ok: false,
      errorCode: "PROMO_PREVIEW_UNAVAILABLE",
      error: "Impossibile verificare l'anteprima della prossima fattura su Stripe.",
      subtotalCents: null,
      totalCents: null,
      amountDueCents: null,
      matchedDiscountCents: 0,
      totalDiscountCents: 0,
    };
  }

  let preview: Stripe.Invoice;
  try {
    preview = await stripe.invoices.createPreview({
      customer: params.customerId,
      subscription: params.subscriptionId,
      ...(params.overrideDiscounts ? { discounts: params.overrideDiscounts } : {}),
      expand: [
        "discounts",
        "total_discount_amounts.discount",
        "lines.data.discounts",
        "lines.data.discount_amounts.discount",
      ],
    });
  } catch (previewErr: any) {
    return {
      ok: false,
      errorCode: "PROMO_DISCOUNT_NOT_APPLIED",
      error:
        previewErr?.message ||
        "Stripe non ha consentito di verificare o applicare lo sconto sulla prossima fattura.",
      subtotalCents: null,
      totalCents: null,
      amountDueCents: null,
      matchedDiscountCents: 0,
      totalDiscountCents: 0,
    };
  }

  const discountById = new Map<string, any>();
  const registerDiscount = (raw: any) => {
    if (raw && typeof raw === "object" && typeof raw.id === "string") {
      discountById.set(raw.id, raw);
    }
  };

  for (const d of Array.isArray((preview as any).discounts) ? (preview as any).discounts : []) {
    registerDiscount(d);
  }
  for (const tda of Array.isArray(preview.total_discount_amounts)
    ? preview.total_discount_amounts
    : []) {
    registerDiscount(tda?.discount);
  }
  const lineItems = Array.isArray(preview.lines?.data) ? preview.lines.data : [];
  for (const line of lineItems) {
    for (const d of Array.isArray(line?.discounts) ? line.discounts : []) {
      registerDiscount(d);
    }
    for (const da of Array.isArray(line?.discount_amounts) ? line.discount_amounts : []) {
      registerDiscount(da?.discount);
    }
  }

  const matchesTargetDiscount = (rawDiscount: any): boolean => {
    const dObj =
      typeof rawDiscount === "string"
        ? discountById.get(rawDiscount)
        : rawDiscount && typeof rawDiscount === "object"
          ? rawDiscount
          : null;
    if (!dObj) return false;
    const dPromoRef = dObj.promotion_code;
    const dPromoId =
      typeof dPromoRef === "string" ? dPromoRef : dPromoRef?.id || null;
    if (params.promoCodeId && dPromoId === params.promoCodeId) {
      return true;
    }
    const dCouponRef = dObj.source?.coupon ?? dObj.coupon;
    const dCouponId =
      typeof dCouponRef === "string" ? dCouponRef : dCouponRef?.id || null;
    if (params.couponId && dCouponId === params.couponId) {
      return true;
    }
    return false;
  };

  const totalDiscountEntries = Array.isArray(preview.total_discount_amounts)
    ? preview.total_discount_amounts
    : [];

  let totalDiscountCents = 0;
  let matchedDiscountCents = 0;
  let targetDiscountSeenOnPreview = false;

  for (const entry of totalDiscountEntries) {
    const amt = typeof entry?.amount === "number" ? entry.amount : 0;
    totalDiscountCents += amt;
    if (matchesTargetDiscount(entry?.discount)) {
      targetDiscountSeenOnPreview = true;
      matchedDiscountCents += amt;
    }
  }

  for (const d of Array.isArray((preview as any).discounts) ? (preview as any).discounts : []) {
    if (matchesTargetDiscount(d)) {
      targetDiscountSeenOnPreview = true;
    }
  }

  let matchedLineDiscountCents = 0;
  let hasDiscountableLine = false;
  for (const line of lineItems) {
    if (line?.discountable !== false) {
      hasDiscountableLine = true;
    }
    for (const da of Array.isArray(line?.discount_amounts) ? line.discount_amounts : []) {
      if (matchesTargetDiscount(da?.discount) && typeof da?.amount === "number") {
        matchedLineDiscountCents += da.amount;
      }
    }
  }

  const effectiveMatchedCents =
    matchedDiscountCents > 0
      ? matchedDiscountCents
      : matchedLineDiscountCents > 0
        ? matchedLineDiscountCents
        : totalDiscountEntries.length === 1 &&
            totalDiscountCents > 0 &&
            targetDiscountSeenOnPreview
          ? totalDiscountCents
          : 0;

  const subtotalCents = typeof preview.subtotal === "number" ? preview.subtotal : 0;
  const totalCents = typeof preview.total === "number" ? preview.total : preview.amount_due;
  const amountDueCents = typeof preview.amount_due === "number" ? preview.amount_due : totalCents;

  if (params.requireSingleUseExact) {
    if (subtotalCents < params.expectedMinDiscountCents || (lineItems.length > 0 && !hasDiscountableLine)) {
      return {
        ok: false,
        errorCode: "PROMO_DISCOUNT_NOT_APPLIED",
        error:
          "La prossima fattura non presenta un importo mensile idoneo allo sconto di 5,00 €.",
        subtotalCents,
        totalCents,
        amountDueCents,
        matchedDiscountCents: effectiveMatchedCents,
        totalDiscountCents,
      };
    }

    if (effectiveMatchedCents < params.expectedMinDiscountCents || amountDueCents !== 0 || totalCents !== 0) {
      return {
        ok: false,
        errorCode: "PROMO_DISCOUNT_NOT_APPLIED",
        error: targetDiscountSeenOnPreview
          ? `Stripe ha collegato il coupon ma ha calcolato uno sconto effettivo di ${formatEuroFromCents(effectiveMatchedCents)} (importo previsto da pagare: ${formatEuroFromCents(amountDueCents)} invece di 0,00 €). Nessun riscatto è stato registrato.`
          : `Stripe non ha applicato lo sconto di 5,00 € sulla prossima fattura (importo previsto: ${formatEuroFromCents(amountDueCents)}). Nessun riscatto è stato registrato.`,
        subtotalCents,
        totalCents,
        amountDueCents,
        matchedDiscountCents: effectiveMatchedCents,
        totalDiscountCents,
      };
    }
  } else if (totalDiscountCents <= 0) {
    return {
      ok: false,
      errorCode: "PROMO_DISCOUNT_NOT_APPLIED",
      error: `Il codice promozionale non ha prodotto alcuno sconto sulla prossima fattura (totale previsto: ${formatEuroFromCents(amountDueCents)}).`,
      subtotalCents,
      totalCents,
      amountDueCents,
      matchedDiscountCents: effectiveMatchedCents,
      totalDiscountCents,
    };
  }

  return {
    ok: true,
    subtotalCents,
    totalCents,
    amountDueCents,
    matchedDiscountCents: effectiveMatchedCents,
    totalDiscountCents,
  };
}

async function verifySingleUsePromoAppliedInCheckout(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  expandedSub?: Stripe.Subscription | null
): Promise<{
  used: boolean;
  isMonthly: boolean;
  discountVerified: boolean;
  promoCodeId: string | null;
  couponId: string | null;
}> {
  const promoDetected = await detectSingleUsePromoInCheckout(stripe, session, expandedSub);
  if (!promoDetected.used) {
    return {
      used: false,
      isMonthly: false,
      discountVerified: false,
      promoCodeId: null,
      couponId: null,
    };
  }

  let isMonthly = false;
  if (expandedSub) {
    const itemPrices = await getSubscriptionItemPrices(stripe, expandedSub);
    const singleItemPriceId = itemPrices.length === 1 ? itemPrices[0].id : "";
    const annualPriceId: string = PLAN_CONFIG.annual.priceId;
    isMonthly =
      itemPrices.length === 1 &&
      singleItemPriceId === PLAN_CONFIG.monthly.priceId &&
      singleItemPriceId !== annualPriceId &&
      itemPrices[0].recurring?.interval === "month" &&
      (itemPrices[0].recurring?.interval_count ?? 1) === 1;
  } else {
    isMonthly =
      session.metadata?.plan === "monthly" &&
      (!session.metadata?.priceId || session.metadata.priceId === PLAN_CONFIG.monthly.priceId);
  }

  if (!isMonthly) {
    return {
      used: true,
      isMonthly: false,
      discountVerified: false,
      promoCodeId: promoDetected.promoCodeId,
      couponId: promoDetected.couponId,
    };
  }

  let verifiedDiscountCents = 0;
  const breakdownDiscounts = Array.isArray((session as any).total_details?.breakdown?.discounts)
    ? (session as any).total_details.breakdown.discounts
    : [];

  for (const entry of breakdownDiscounts) {
    const amt = typeof entry?.amount === "number" ? entry.amount : 0;
    const dObj = entry?.discount && typeof entry.discount === "object" ? entry.discount : entry;
    const pRef = dObj?.promotion_code ?? entry?.promotion_code;
    const pId = typeof pRef === "string" ? pRef : pRef?.id || null;
    const cRef = dObj?.source?.coupon ?? dObj?.coupon ?? entry?.coupon;
    const cId = typeof cRef === "string" ? cRef : cRef?.id || null;

    if (
      (promoDetected.promoCodeId && pId === promoDetected.promoCodeId) ||
      (promoDetected.couponId && cId === promoDetected.couponId) ||
      (typeof pRef === "object" && normalizePromoCodeInput(pRef?.code) === SINGLE_USE_PROMO_CODE)
    ) {
      verifiedDiscountCents += amt;
    }
  }

  const sessionAmountDiscount =
    typeof session.total_details?.amount_discount === "number"
      ? session.total_details.amount_discount
      : 0;
  if (verifiedDiscountCents === 0 && sessionAmountDiscount >= PLAN_CONFIG.monthly.amount) {
    verifiedDiscountCents = sessionAmountDiscount;
  }

  if (
    verifiedDiscountCents < PLAN_CONFIG.monthly.amount &&
    expandedSub?.latest_invoice &&
    typeof stripe.invoices?.retrieve === "function"
  ) {
    try {
      const invId =
        typeof expandedSub.latest_invoice === "string"
          ? expandedSub.latest_invoice
          : expandedSub.latest_invoice.id;
      if (invId) {
        const inv = await stripe.invoices.retrieve(invId, {
          expand: ["total_discount_amounts.discount"],
        });
        for (const tda of Array.isArray(inv.total_discount_amounts)
          ? inv.total_discount_amounts
          : []) {
          const dObj = tda?.discount && typeof tda.discount === "object" ? tda.discount : null;
          const pRef = (dObj as any)?.promotion_code;
          const pId = typeof pRef === "string" ? pRef : pRef?.id || null;
          const cRef = (dObj as any)?.source?.coupon ?? (dObj as any)?.coupon;
          const cId = typeof cRef === "string" ? cRef : cRef?.id || null;
          if (
            (promoDetected.promoCodeId && pId === promoDetected.promoCodeId) ||
            (promoDetected.couponId && cId === promoDetected.couponId)
          ) {
            verifiedDiscountCents += typeof tda.amount === "number" ? tda.amount : 0;
          }
        }
      }
    } catch {}
  }

  const discountVerified =
    verifiedDiscountCents >= PLAN_CONFIG.monthly.amount ||
    (typeof session.amount_subtotal === "number" &&
      session.amount_subtotal >= PLAN_CONFIG.monthly.amount &&
      session.amount_total === 0 &&
      sessionAmountDiscount >= PLAN_CONFIG.monthly.amount);

  return {
    used: true,
    isMonthly: true,
    discountVerified,
    promoCodeId: promoDetected.promoCodeId,
    couponId: promoDetected.couponId,
  };
}

async function checkStripeCustomerOwnership(
  stripe: Stripe,
  userId: string,
  candidateCustomerId?: string | null
): Promise<{ validCustomerId?: string; conflict: boolean }> {
  if (!candidateCustomerId) {
    return { validCustomerId: undefined, conflict: false };
  }

  const db = getAdminDb();
  if (!db) {
    throw new FirestoreUnavailableError();
  }

  const ownersSnap = await db
    .collection("users")
    .where("stripeCustomerId", "==", candidateCustomerId)
    .limit(2)
    .get();

  const conflictingDoc = ownersSnap.docs.find((d) => d.id !== userId);
  if (conflictingDoc) {
    console.warn(
      `Security block: Stripe customer ${candidateCustomerId} appartiene a un altro UID (${conflictingDoc.id}) su Firestore.`
    );
    return { validCustomerId: undefined, conflict: true };
  }

  try {
    const customer = await stripe.customers.retrieve(candidateCustomerId);
    if ((customer as Stripe.DeletedCustomer).deleted) {
      return { validCustomerId: undefined, conflict: false };
    }
    const metaUid = (customer as Stripe.Customer).metadata?.userId;
    if (metaUid && metaUid !== userId) {
      console.warn(
        `Security block: Stripe customer ${candidateCustomerId} metadata.userId (${metaUid}) != ${userId}.`
      );
      return { validCustomerId: undefined, conflict: true };
    }
    return { validCustomerId: customer.id, conflict: false };
  } catch {
    return { validCustomerId: undefined, conflict: false };
  }
}

async function findUserIdByStripeCustomerId(
  customerId: string | undefined,
  stripe: Stripe
): Promise<string | undefined> {
  if (!customerId) return undefined;

  const db = getAdminDb();
  if (!db) {
    throw new FirestoreUnavailableError();
  }

  const snap = await db
    .collection("users")
    .where("stripeCustomerId", "==", customerId)
    .limit(2)
    .get();

  if (snap.docs.length > 1) {
    console.warn(
      `Security block: Stripe customer ${customerId} associato a più documenti utente su Firestore.`
    );
    return undefined;
  }

  let dbUserId: string | undefined = snap.docs[0]?.id;
  let stripeMetaUserId: string | undefined;

  try {
    const customer = await stripe.customers.retrieve(customerId);
    if (!(customer as Stripe.DeletedCustomer).deleted) {
      stripeMetaUserId = (customer as Stripe.Customer).metadata?.userId || undefined;
    }
  } catch {
    // Ignore retrieve failure
  }

  if (dbUserId && stripeMetaUserId && dbUserId !== stripeMetaUserId) {
    console.warn(
      `Security block: conflitto ownership customer ${customerId} tra Firestore (${dbUserId}) e Stripe metadata (${stripeMetaUserId}).`
    );
    return undefined;
  }

  return dbUserId || stripeMetaUserId;
}

async function resolveStrictUserIdForSubscription(
  explicitMetadataUserId: string | undefined,
  customerId: string | undefined,
  stripe: Stripe
): Promise<string | undefined> {
  const customerUserId = await findUserIdByStripeCustomerId(customerId, stripe);
  if (explicitMetadataUserId && customerUserId && explicitMetadataUserId !== customerUserId) {
    console.warn(
      `Security block: conflitto UID tra metadata subscription (${explicitMetadataUserId}) e Stripe customer (${customerUserId}).`
    );
    return undefined;
  }
  return explicitMetadataUserId || customerUserId;
}

async function getVerifiedStripeCustomerForUser(
  stripe: Stripe,
  userId: string,
  candidateCustomerId?: string | null
): Promise<string | undefined> {
  const ownership = await checkStripeCustomerOwnership(stripe, userId, candidateCustomerId);
  return ownership.validCustomerId;
}

/* =========================================================
   FIREBASE DATA HELPERS
   ========================================================= */

function normalizeSubscriptionDataFromDb(dbData: Record<string, any>) {
  return {
    subscriptionStatus:
      dbData.subscriptionStatus || "inactive",

    subscriptionPlan:
      dbData.subscriptionPlan,

    subscriptionPeriodStart:
      dbData.subscriptionPeriodStart,

    subscriptionPeriodEnd:
      dbData.subscriptionPeriodEnd,

    cancelAtPeriodEnd:
      Boolean(dbData.cancelAtPeriodEnd),

    stripeCustomerId:
      dbData.stripeCustomerId,

    stripeSubscriptionId:
      dbData.stripeSubscriptionId,

    pendingPlan:
      dbData.pendingPlan,

    pendingPlanAmount:
      dbData.pendingPlanAmount,

    pendingPlanPaymentIntentId:
      dbData.pendingPlanPaymentIntentId,

    pendingPlanStartsAt:
      dbData.pendingPlanStartsAt,

    pendingPlanInvoiceItemId:
      dbData.pendingPlanInvoiceItemId,

    stripeScheduleId:
      dbData.stripeScheduleId,

    lastStripeEventCreated:
      typeof dbData.lastStripeEventCreated === "number" ? dbData.lastStripeEventCreated : 0,

    updatedAt:
      dbData.updatedAt || new Date().toISOString(),
  };
}

async function getSubscriptionData(userId: string) {
  // Authoritative fail-closed Firestore lookup: never authorize from warm cache if Firestore is unavailable
  const dbState = await safeFirestoreGetState(userId);

  if (!dbState.available) {
    throw new FirestoreUnavailableError();
  }

  if (!dbState.data) {
    subscriptionsMap.delete(userId);
    return null;
  }

  const data = normalizeSubscriptionDataFromDb(dbState.data);
  subscriptionsMap.set(userId, data);
  return data;
}

function isPaidPlan(
  plan: string | undefined | null
): plan is PaidPlan {
  return plan === "monthly" || plan === "annual";
}

class PlanChangeError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const activePlanChangeUsers = new Set<string>();

function getSubscriptionPeriodStartTs(subscription: Stripe.Subscription): number | undefined {
  return (
    (subscription as any).current_period_start ||
    subscription.items?.data?.[0]?.current_period_start ||
    (subscription as any).start_date ||
    subscription.created
  );
}

function getSubscriptionPeriodEndTs(subscription: Stripe.Subscription): number | undefined {
  return (
    (subscription as any).current_period_end ||
    subscription.items?.data?.[0]?.current_period_end ||
    (subscription as any).trial_end
  );
}

function getNextChargeDate(
  periodEndIso: string | undefined | null,
  pendingPlanStartsAt: string | undefined | null,
  cancelAtPeriodEnd: boolean,
  status: string | undefined | null
): string | null {
  if (cancelAtPeriodEnd) return null;
  if (status !== "active" && status !== "trialing") return null;
  return pendingPlanStartsAt || periodEndIso || null;
}

async function findActiveStripeSubscriptionForUser(
  stripe: Stripe,
  userId: string,
  currentData: any
): Promise<Stripe.Subscription | null> {
  if (currentData?.stripeSubscriptionId) {
    try {
      const sub = await stripe.subscriptions.retrieve(currentData.stripeSubscriptionId, {
        expand: ["items.data.price", "discounts", "discounts.source.coupon"],
      });
      if (
        (sub.status === "active" || sub.status === "trialing") &&
        (!sub.metadata?.userId || sub.metadata.userId === userId)
      ) {
        return sub;
      }
    } catch {}
  }

  const verifiedCustomerId = await getVerifiedStripeCustomerForUser(
    stripe,
    userId,
    currentData?.stripeCustomerId
  );
  if (verifiedCustomerId) {
    try {
      const list = await stripe.subscriptions.list({
        customer: verifiedCustomerId,
        status: "all",
        limit: 10,
        expand: ["data.items.data.price", "data.discounts", "data.discounts.source.coupon"],
      });
      const activeSub = list.data.find(
        (s) =>
          (s.status === "active" || s.status === "trialing") &&
          (!s.metadata?.userId || s.metadata.userId === userId)
      );
      if (activeSub) return activeSub;
    } catch {}
  }

  if (/^[a-zA-Z0-9_-]{4,128}$/.test(userId) && typeof stripe.customers?.search === "function") {
    try {
      const searched = await stripe.customers.search({
        query: `metadata['userId']:'${userId}'`,
        limit: 5,
      });
      for (const cust of searched.data || []) {
        const list = await stripe.subscriptions.list({
          customer: cust.id,
          status: "all",
          limit: 10,
          expand: ["data.items.data.price", "data.discounts", "data.discounts.source.coupon"],
        });
        const activeSub = list.data.find(
          (s) =>
            (s.status === "active" || s.status === "trialing") &&
            (!s.metadata?.userId || s.metadata.userId === userId)
        );
        if (activeSub) return activeSub;
      }
    } catch {}
  }

  return null;
}

function derivePlanFromPrice(
  price: Stripe.Price | string | null | undefined
): PaidPlan | undefined {
  if (!price) {
    return undefined;
  }
  const priceId = typeof price === "string" ? price : price.id;
  if (priceId === PLAN_CONFIG.monthly.priceId) {
    return "monthly";
  }
  if (priceId === PLAN_CONFIG.annual.priceId) {
    return "annual";
  }
  if (typeof price !== "object") {
    return undefined;
  }
  const metaPlan = price.metadata?.echoraPlan;
  if (isPaidPlan(metaPlan)) {
    return metaPlan;
  }
  const interval = price.recurring?.interval;
  const intervalCount = price.recurring?.interval_count ?? 1;
  const unitAmount = price.unit_amount;
  if (interval === "year" && intervalCount === 1 && unitAmount === PLAN_CONFIG.annual.amount) {
    return "annual";
  }
  if (interval === "month" && intervalCount === 1 && unitAmount === PLAN_CONFIG.monthly.amount) {
    return "monthly";
  }
  return undefined;
}

function derivePlanFromSubscription(subscription: Stripe.Subscription): string | undefined {
  const price = subscription.items?.data?.[0]?.price;
  const fromItem = derivePlanFromPrice(price);
  if (fromItem) return fromItem;
  if (price && typeof price === "object") {
    const legacyMeta = price.metadata?.echoraPlan;
    if (legacyMeta === "quarterly") return "quarterly";
    if (
      price.recurring?.interval === "month" &&
      (price.recurring?.interval_count ?? 1) === 3 &&
      price.unit_amount === LEGACY_QUARTERLY_AMOUNT
    ) {
      return "quarterly";
    }
  }
  const metaPlan = subscription.metadata?.plan;
  return typeof metaPlan === "string" && metaPlan ? metaPlan : undefined;
}

function getBasePlanAmount(
  plan: string | undefined | null,
  subscription?: Stripe.Subscription | null
): number | null {
  if (isPaidPlan(plan)) return PLAN_CONFIG[plan].amount;
  if (plan === "quarterly") return LEGACY_QUARTERLY_AMOUNT;
  if (plan === "trial") return PLAN_CONFIG.monthly.amount;
  const price = subscription?.items?.data?.[0]?.price;
  if (price && typeof price === "object" && typeof price.unit_amount === "number") {
    return price.unit_amount;
  }
  return null;
}

function getNextChargeAmount(
  subscriptionPlan: string | undefined | null,
  pendingPlan: string | undefined | null,
  pendingPlanAmount: number | undefined | null,
  cancelAtPeriodEnd: boolean
): number | null {
  if (cancelAtPeriodEnd) return 0;
  if (pendingPlan) {
    if (typeof pendingPlanAmount === "number" && pendingPlanAmount >= 0) {
      return pendingPlanAmount;
    }
    return null;
  }
  if (isPaidPlan(subscriptionPlan)) {
    return PLAN_CONFIG[subscriptionPlan].amount;
  }
  if (subscriptionPlan === "quarterly") {
    return LEGACY_QUARTERLY_AMOUNT;
  }
  if (subscriptionPlan === "trial") {
    return PLAN_CONFIG.monthly.amount;
  }
  return null;
}

interface ResolvedDiscountInfo {
  phase1Entry: Stripe.SubscriptionScheduleUpdateParams.Phase.Discount;
  discountId: string | null;
  couponId: string | null;
  promoCodeId: string | null;
  coupon: Stripe.Coupon | null;
  endTs: number | null;
  startTs: number | null;
}

function addMonthsUnixTs(startTs: number, months: number): number {
  const d = new Date(startTs * 1000);
  d.setUTCMonth(d.getUTCMonth() + months);
  return Math.floor(d.getTime() / 1000);
}

async function resolveDiscountDetails(
  stripe: Stripe,
  rawEntry: any,
  subDiscountById: Map<string, any>
): Promise<ResolvedDiscountInfo | null> {
  if (!rawEntry) return null;

  let discountId: string | null = null;
  let couponObj: any = null;
  let couponId: string | null = null;
  let promoCodeId: string | null = null;
  let endTs: number | null = null;
  let startTs: number | null = null;

  if (typeof rawEntry === "string") {
    discountId = rawEntry;
  } else if (rawEntry.object === "discount" || rawEntry.source) {
    discountId = typeof rawEntry.id === "string" ? rawEntry.id : null;
    endTs = typeof rawEntry.end === "number" ? rawEntry.end : null;
    startTs = typeof rawEntry.start === "number" ? rawEntry.start : null;
    const rawCoupon = rawEntry.source?.coupon ?? rawEntry.coupon;
    if (rawCoupon && typeof rawCoupon === "object") {
      couponObj = rawCoupon;
      couponId = rawCoupon.id || null;
    } else if (typeof rawCoupon === "string") {
      couponId = rawCoupon;
    }
    if (rawEntry.promotion_code) {
      promoCodeId =
        typeof rawEntry.promotion_code === "string"
          ? rawEntry.promotion_code
          : rawEntry.promotion_code.id || null;
    }
  } else {
    if (rawEntry.discount) {
      if (typeof rawEntry.discount === "string") {
        discountId = rawEntry.discount;
      } else if (typeof rawEntry.discount === "object") {
        discountId = rawEntry.discount.id || null;
        endTs = typeof rawEntry.discount.end === "number" ? rawEntry.discount.end : null;
        startTs = typeof rawEntry.discount.start === "number" ? rawEntry.discount.start : null;
        const rawC = rawEntry.discount.source?.coupon ?? rawEntry.discount.coupon;
        if (rawC && typeof rawC === "object") {
          couponObj = rawC;
          couponId = rawC.id || null;
        } else if (typeof rawC === "string") {
          couponId = rawC;
        }
      }
    }
    if (rawEntry.coupon) {
      if (typeof rawEntry.coupon === "string") {
        couponId = rawEntry.coupon;
      } else if (typeof rawEntry.coupon === "object") {
        couponObj = rawEntry.coupon;
        couponId = rawEntry.coupon.id || null;
      }
    }
    if (rawEntry.promotion_code) {
      if (typeof rawEntry.promotion_code === "string") {
        promoCodeId = rawEntry.promotion_code;
      } else if (typeof rawEntry.promotion_code === "object") {
        promoCodeId = rawEntry.promotion_code.id || null;
        const promoCoupon =
          rawEntry.promotion_code.coupon || rawEntry.promotion_code.promotion?.coupon;
        if (promoCoupon && typeof promoCoupon === "object") {
          couponObj = promoCoupon;
          couponId = promoCoupon.id || null;
        } else if (typeof promoCoupon === "string" && !couponId) {
          couponId = promoCoupon;
        }
      }
    }
  }

  // Merge expanded Discount info from subscription.discounts if matched by ID
  if (discountId && subDiscountById.has(discountId)) {
    const matched = subDiscountById.get(discountId);
    if (endTs === null && typeof matched.end === "number") endTs = matched.end;
    if (startTs === null && typeof matched.start === "number") startTs = matched.start;
    const matchedCoupon = matched.source?.coupon ?? matched.coupon;
    if (!couponObj && matchedCoupon && typeof matchedCoupon === "object") {
      couponObj = matchedCoupon;
      couponId = matchedCoupon.id || couponId;
    } else if (!couponId && typeof matchedCoupon === "string") {
      couponId = matchedCoupon;
    }
    if (!promoCodeId && matched.promotion_code) {
      promoCodeId =
        typeof matched.promotion_code === "string"
          ? matched.promotion_code
          : matched.promotion_code.id || null;
    }
  } else if (!discountId && couponId) {
    // Try matching by couponId on active subscription discounts to recover end/start timestamps
    for (const matched of subDiscountById.values()) {
      const matchedCoupon = matched.source?.coupon ?? matched.coupon;
      const mId = typeof matchedCoupon === "string" ? matchedCoupon : matchedCoupon?.id;
      if (mId === couponId) {
        discountId = matched.id || null;
        if (endTs === null && typeof matched.end === "number") endTs = matched.end;
        if (startTs === null && typeof matched.start === "number") startTs = matched.start;
        if (!couponObj && matchedCoupon && typeof matchedCoupon === "object") {
          couponObj = matchedCoupon;
        }
        break;
      }
    }
  }

  // Fallback lookups if coupon object still not expanded
  if (!couponObj && couponId && typeof stripe.coupons?.retrieve === "function") {
    try {
      couponObj = await stripe.coupons.retrieve(couponId);
    } catch {}
  }

  if (!couponObj && promoCodeId && typeof stripe.promotionCodes?.retrieve === "function") {
    try {
      const promo: any = await stripe.promotionCodes.retrieve(promoCodeId, {
        expand: ["coupon"],
      });
      const promoCoupon = promo?.coupon || promo?.promotion?.coupon;
      if (promoCoupon && typeof promoCoupon === "object") {
        couponObj = promoCoupon;
        couponId = promoCoupon.id || couponId;
      } else if (typeof promoCoupon === "string") {
        couponId = promoCoupon;
        if (typeof stripe.coupons?.retrieve === "function") {
          try {
            couponObj = await stripe.coupons.retrieve(couponId);
          } catch {}
        }
      }
    } catch {}
  }

  let phase1Entry: Stripe.SubscriptionScheduleUpdateParams.Phase.Discount | null = null;
  if (discountId) {
    phase1Entry = { discount: discountId };
  } else if (couponId) {
    phase1Entry = { coupon: couponId };
  } else if (promoCodeId) {
    phase1Entry = { promotion_code: promoCodeId };
  }

  if (!phase1Entry) return null;

  return {
    phase1Entry,
    discountId,
    couponId,
    promoCodeId,
    coupon: couponObj,
    endTs,
    startTs,
  };
}

function applyCouponToCents(baseCents: number, coupon: any): number | null {
  if (!coupon || typeof coupon !== "object") return null;
  if (typeof coupon.percent_off === "number" && coupon.percent_off >= 0) {
    return Math.max(0, Math.round(baseCents * (1 - coupon.percent_off / 100)));
  }
  if (typeof coupon.amount_off === "number" && coupon.amount_off >= 0) {
    if (coupon.currency && String(coupon.currency).toLowerCase() !== "eur") {
      return null;
    }
    return Math.max(0, baseCents - coupon.amount_off);
  }
  return null;
}

function isDiscountActiveForPhaseAt(
  info: ResolvedDiscountInfo,
  targetStartTs: number,
  options?: { onceConsumed?: boolean }
): "include" | "exclude" | "uncertain" {
  const coupon = info.coupon;
  if (!coupon) return "uncertain";

  if (coupon.duration === "once") {
    return options?.onceConsumed ? "exclude" : "include";
  }
  if (coupon.duration === "forever") {
    return "include";
  }
  if (coupon.duration === "repeating") {
    if (typeof info.endTs === "number") {
      return info.endTs > targetStartTs ? "include" : "exclude";
    }
    if (
      typeof info.startTs === "number" &&
      typeof coupon.duration_in_months === "number" &&
      coupon.duration_in_months > 0
    ) {
      const computedEnd = addMonthsUnixTs(info.startTs, coupon.duration_in_months);
      return computedEnd > targetStartTs ? "include" : "exclude";
    }
    return "uncertain";
  }
  return "uncertain";
}

function buildSubscriptionDiscountMap(subscription?: Stripe.Subscription | null): Map<string, any> {
  const map = new Map<string, any>();
  if (!subscription) return map;
  const list = [
    ...(Array.isArray((subscription as any).discounts) ? (subscription as any).discounts : []),
    ...((subscription as any).discount ? [(subscription as any).discount] : []),
  ];
  for (const d of list) {
    if (d && typeof d === "object" && typeof d.id === "string") {
      map.set(d.id, d);
    }
  }
  return map;
}

async function evaluateSchedulePhaseDiscounts(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  rawPhaseDiscounts: any[],
  targetStartTs: number,
  options: { onceConsumed: boolean; targetPlan?: string; excludeCouponIds?: Set<string> }
): Promise<{
  phaseDiscounts: Stripe.SubscriptionScheduleUpdateParams.Phase.Discount[];
  activeCoupons: Stripe.Coupon[];
  uncertain: boolean;
}> {
  const subDiscountById = buildSubscriptionDiscountMap(subscription);
  const phaseDiscounts: Stripe.SubscriptionScheduleUpdateParams.Phase.Discount[] = [];
  const activeCoupons: Stripe.Coupon[] = [];
  let uncertain = false;

  for (const raw of rawPhaseDiscounts) {
    const info = await resolveDiscountDetails(stripe, raw, subDiscountById);
    if (!info) {
      uncertain = true;
      continue;
    }

    // LAPTGLUTENFREE (and single-use / monthly-restricted promos) must never carry over to annual phase
    if (options.targetPlan === "annual") {
      if (info.coupon?.duration === "once") {
        continue;
      }
      if (info.couponId && options.excludeCouponIds?.has(info.couponId)) {
        continue;
      }
      if (info.promoCodeId && typeof stripe.promotionCodes?.retrieve === "function") {
        try {
          const promoObj = await stripe.promotionCodes.retrieve(info.promoCodeId);
          if (normalizePromoCodeInput(promoObj?.code) === SINGLE_USE_PROMO_CODE) {
            continue;
          }
        } catch {
          uncertain = true;
          continue;
        }
      }
    }

    const decision = isDiscountActiveForPhaseAt(info, targetStartTs, options);
    if (decision === "exclude") {
      continue;
    }
    if (decision === "uncertain") {
      uncertain = true;
      // Do NOT blindly re-create unknown coupons on Phase 2 (could re-apply a `once` coupon)
      continue;
    }

    // Verified recurring discount (`forever` or active `repeating`)
    if (info.discountId) {
      phaseDiscounts.push({ discount: info.discountId });
    } else if (info.couponId) {
      phaseDiscounts.push({ coupon: info.couponId });
    } else if (info.promoCodeId) {
      phaseDiscounts.push({ promotion_code: info.promoCodeId });
    }

    if (info.coupon) {
      activeCoupons.push(info.coupon);
    } else {
      uncertain = true;
    }
  }

  return { phaseDiscounts, activeCoupons, uncertain };
}

function computeDiscountedAmountFromCoupons(
  baseAmount: number | null,
  coupons: Stripe.Coupon[],
  uncertainFlag: boolean
): { amount: number | null; uncertain: boolean } {
  if (uncertainFlag || baseAmount === null) {
    return { amount: null, uncertain: true };
  }
  let current = baseAmount;
  for (const coupon of coupons) {
    const next = applyCouponToCents(current, coupon);
    if (next === null) {
      return { amount: null, uncertain: true };
    }
    current = next;
  }
  return { amount: current, uncertain: false };
}

async function resolveNextChargeForActiveSubscription(
  stripe: Stripe,
  subscription: Stripe.Subscription,
  currentPlan: string | undefined | null,
  pendingPlan: string | undefined | null,
  pendingPlanAmount: number | undefined | null,
  liveSchedule: Stripe.SubscriptionSchedule | null,
  cancelAtPeriodEnd: boolean
): Promise<{ amount: number | null; uncertain: boolean }> {
  if (cancelAtPeriodEnd) {
    return { amount: 0, uncertain: false };
  }
  if (subscription.status !== "active" && subscription.status !== "trialing") {
    return { amount: null, uncertain: false };
  }

  // Case 1: Scheduled future plan change (Phase 2)
  if (pendingPlan) {
    const baseAmount = getBasePlanAmount(pendingPlan);
    if (liveSchedule) {
      const curPhase = liveSchedule.current_phase;
      const nextPhase = curPhase
        ? (liveSchedule.phases || []).find((p) => p.start_date >= curPhase.end_date)
        : undefined;
      if (nextPhase) {
        const rawNextDiscounts = Array.isArray((nextPhase as any).discounts)
          ? (nextPhase as any).discounts
          : [];
        if (rawNextDiscounts.length === 0) {
          return baseAmount !== null
            ? { amount: baseAmount, uncertain: false }
            : { amount: null, uncertain: true };
        }
        const evaluated = await evaluateSchedulePhaseDiscounts(
          stripe,
          subscription,
          rawNextDiscounts,
          nextPhase.start_date,
          { onceConsumed: false }
        );
        return computeDiscountedAmountFromCoupons(
          baseAmount,
          evaluated.activeCoupons,
          evaluated.uncertain
        );
      }
    }

    if (typeof pendingPlanAmount === "number" && pendingPlanAmount >= 0) {
      return { amount: pendingPlanAmount, uncertain: false };
    }
    return { amount: null, uncertain: true };
  }

  // Case 2: Standard renewal of current plan
  const baseAmount = getBasePlanAmount(currentPlan, subscription);
  const rawSubDiscounts = [
    ...(Array.isArray((subscription as any).discounts) ? (subscription as any).discounts : []),
    ...((subscription as any).discount ? [(subscription as any).discount] : []),
  ].filter(Boolean);

  const customerObj =
    subscription.customer && typeof subscription.customer === "object"
      ? (subscription.customer as any)
      : null;
  const hasCustomerDiscount = Boolean(customerObj && !customerObj.deleted && customerObj.discount);

  if (rawSubDiscounts.length === 0 && !hasCustomerDiscount) {
    return baseAmount !== null
      ? { amount: baseAmount, uncertain: false }
      : { amount: null, uncertain: true };
  }

  // Prefer Stripe's authoritative invoice preview when discounts exist
  const customerId =
    typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer?.id;
  if (customerId && typeof (stripe.invoices as any)?.createPreview === "function") {
    try {
      const preview = await stripe.invoices.createPreview({
        customer: customerId,
        subscription: subscription.id,
      });
      if (typeof preview?.amount_due === "number" && preview.amount_due >= 0) {
        return { amount: preview.amount_due, uncertain: false };
      }
    } catch {
      // Fall back to deterministic coupon evaluation below
    }
  }

  // Deterministic evaluation when invoice preview is unavailable or fails
  if (hasCustomerDiscount && rawSubDiscounts.length === 0) {
    return { amount: null, uncertain: true };
  }

  const nextBillingTs =
    getSubscriptionPeriodEndTs(subscription) || Math.floor(Date.now() / 1000) + 1;
  const currentPeriodStartTs = getSubscriptionPeriodStartTs(subscription);
  const subDiscountById = buildSubscriptionDiscountMap(subscription);
  const activeCoupons: Stripe.Coupon[] = [];
  let uncertain = false;

  for (const raw of rawSubDiscounts) {
    const info = await resolveDiscountDetails(stripe, raw, subDiscountById);
    if (!info || !info.coupon) {
      uncertain = true;
      break;
    }
    const onceAddedMidCycle =
      Boolean(subscription.latest_invoice) &&
      typeof info.startTs === "number" &&
      typeof currentPeriodStartTs === "number" &&
      info.startTs > currentPeriodStartTs + 5;
    const decision = isDiscountActiveForPhaseAt(info, nextBillingTs, {
      onceConsumed: Boolean(subscription.latest_invoice) && !onceAddedMidCycle,
    });
    if (decision === "exclude") {
      continue;
    }
    if (decision === "uncertain") {
      uncertain = true;
      break;
    }
    activeCoupons.push(info.coupon);
  }

  return computeDiscountedAmountFromCoupons(baseAmount, activeCoupons, uncertain);
}

/* =========================================================
   HEALTH CHECK
   ========================================================= */

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

/* =========================================================
   CREATE STRIPE CHECKOUT SESSION
   ========================================================= */

app.post("/api/create-checkout-session", verifySameOriginOnApi, apiSensitiveLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.uid;

    if (!userId) {
      return res.status(401).json({
        error: "Utente non autenticato",
      });
    }

    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({
        error: "Corpo della richiesta non valido.",
      });
    }

    const { plan, promoCode: rawPromoCode } = req.body;

    if (rawPromoCode !== undefined && rawPromoCode !== null && typeof rawPromoCode !== "string") {
      return res.status(400).json({
        errorCode: "INVALID_PROMO_CODE",
        error: "Formato codice promozionale non valido.",
      });
    }

    const trimmedPromoCode = typeof rawPromoCode === "string" ? rawPromoCode.trim() : "";
    if (trimmedPromoCode && !/^[a-zA-Z0-9_-]{2,64}$/.test(trimmedPromoCode)) {
      return res.status(400).json({
        errorCode: "INVALID_PROMO_CODE",
        error: "Il codice promozionale contiene caratteri non validi.",
      });
    }
    const normalizedPromoCode = trimmedPromoCode.toUpperCase();

    let customerEmail =
      req.user?.email ||
      (typeof req.body.customerEmail === "string" ? req.body.customerEmail.trim() : undefined);

    if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      customerEmail = undefined;
    }

    if (!customerEmail) {
      const dbProfile = await safeFirestoreGet(userId);
      if (dbProfile?.email && typeof dbProfile.email === "string") {
        customerEmail = dbProfile.email.trim();
      }
    }

    if (!isPaidPlan(plan)) {
      return res.status(400).json({
        error: "Piano non valido. I piani disponibili sono esclusivamente mensile e annuale.",
      });
    }

    if (normalizedPromoCode === SINGLE_USE_PROMO_CODE && plan !== "monthly") {
      return res.status(400).json({
        errorCode: "PROMO_PLAN_NOT_ELIGIBLE",
        error:
          "Il codice promozionale LAPTGLUTENFREE è valido esclusivamente per l'Abbonamento Echora — Mensile e non è applicabile al piano annuale.",
      });
    }

    const appUrl = getSafeAppUrl(req);

    const stripe = getStripe();

    if (!stripe) {
      return res.status(503).json({
        error:
          "Servizio pagamenti temporaneamente non configurato.",
      });
    }

    /*
     * Prima controlliamo se l'utente possiede già
     * una subscription attiva o in trial.
     *
     * Questo permette al frontend attuale di rimanere
     * invariato.
     */

    const currentData =
      await getSubscriptionData(userId);

    // Verifica sia i dati locali/Firestore sia Stripe live per evitare la creazione di una seconda sottoscrizione
    const liveExistingSubscription = await findActiveStripeSubscriptionForUser(
      stripe,
      userId,
      currentData
    );

    if (liveExistingSubscription) {
      const liveCustomerId =
        typeof liveExistingSubscription.customer === "string"
          ? liveExistingSubscription.customer
          : liveExistingSubscription.customer?.id;
      const syncedStartTs = getSubscriptionPeriodStartTs(liveExistingSubscription);
      const syncedEndTs = getSubscriptionPeriodEndTs(liveExistingSubscription);
      const syncedPlan = derivePlanFromSubscription(liveExistingSubscription);
      const syncedInfo: Record<string, any> = {
        subscriptionStatus: liveExistingSubscription.status,
        ...(syncedPlan ? { subscriptionPlan: syncedPlan } : {}),
        ...(syncedStartTs ? { subscriptionPeriodStart: new Date(syncedStartTs * 1000).toISOString() } : {}),
        ...(syncedEndTs ? { subscriptionPeriodEnd: new Date(syncedEndTs * 1000).toISOString() } : {}),
        cancelAtPeriodEnd: Boolean(liveExistingSubscription.cancel_at_period_end),
        stripeCustomerId: liveCustomerId || currentData?.stripeCustomerId || null,
        stripeSubscriptionId: liveExistingSubscription.id,
        updatedAt: new Date().toISOString(),
      };
      await safeFirestoreSet(userId, syncedInfo, true);
      subscriptionsMap.set(userId, {
        ...(currentData || {}),
        ...syncedInfo,
      } as any);

      if (normalizedPromoCode === SINGLE_USE_PROMO_CODE) {
        return res.status(400).json({
          errorCode: "PROMO_USE_EXISTING_SUB_FLOW",
          error:
            "Hai già un abbonamento attivo. Applica il codice LAPTGLUTENFREE direttamente sul tuo piano mensile esistente senza creare una seconda sottoscrizione.",
        });
      }

      const result = await executeSchedulePlanChange(stripe, userId, plan);
      return res.json(result);
    }

    /* =====================================================
       NUOVO ABBONAMENTO CON PRICE ID UFFICIALI STRIPE
       ===================================================== */

    const selectedConfig = PLAN_CONFIG[plan];
    const selectedPriceId: string = selectedConfig.priceId;
    const annualPriceId: string = PLAN_CONFIG.annual.priceId;
    const isMonthlyCheckout =
      plan === "monthly" &&
      selectedPriceId === PLAN_CONFIG.monthly.priceId &&
      selectedPriceId !== annualPriceId;

    if (normalizedPromoCode === SINGLE_USE_PROMO_CODE && !isMonthlyCheckout) {
      return res.status(400).json({
        errorCode: "PROMO_PLAN_NOT_ELIGIBLE",
        error:
          "Il codice promozionale LAPTGLUTENFREE è valido esclusivamente per l'Abbonamento Echora — Mensile e non è applicabile al piano annuale.",
      });
    }

    const verifiedCustomerId = await getVerifiedStripeCustomerForUser(
      stripe,
      userId,
      currentData?.stripeCustomerId
    );

    let promoReservation: { ownerId: string; docId: string } | null = null;
    let resolvedPromoId: string | null = null;
    let resolvedCouponId: string | null = null;
    // Annual Checkout must NEVER accept promotion codes (including direct entry on Stripe Checkout)
    let allowPromotionCodes: boolean = isMonthlyCheckout;

    if (normalizedPromoCode === SINGLE_USE_PROMO_CODE) {
      const promoLookup = await lookupActiveStripePromotionCode(stripe, SINGLE_USE_PROMO_CODE);
      if (!promoLookup) {
        return res.status(400).json({
          errorCode: "PROMO_INVALID_OR_INACTIVE",
          error: "Il codice promozionale LAPTGLUTENFREE non è disponibile o non è attivo su Stripe.",
        });
      }
      const eligibility = await verifyCouponEligibilityForMonthlyPrice(
        stripe,
        promoLookup,
        PLAN_CONFIG.monthly.priceId,
        undefined,
        verifiedCustomerId
      );
      if (!eligibility.ok) {
        return res.status(eligibility.statusCode ?? 422).json({
          errorCode: eligibility.errorCode,
          error: eligibility.error,
        });
      }
      resolvedPromoId = promoLookup.promoCode.id;
      resolvedCouponId = promoLookup.couponId;
      promoReservation = await reservePromoRedemption(
        SINGLE_USE_PROMO_CODE,
        userId,
        "checkout"
      );
    } else if (trimmedPromoCode) {
      if (!isMonthlyCheckout) {
        return res.status(400).json({
          errorCode: "PROMO_PLAN_NOT_ELIGIBLE",
          error: "I codici promozionali non sono applicabili al piano annuale.",
        });
      }
      const otherPromoLookup = await lookupActiveStripePromotionCode(stripe, trimmedPromoCode);
      if (!otherPromoLookup) {
        return res.status(400).json({
          errorCode: "PROMO_INVALID_OR_INACTIVE",
          error: "Codice promozionale non valido o scaduto.",
        });
      }
      resolvedPromoId = otherPromoLookup.promoCode.id;
      resolvedCouponId = otherPromoLookup.couponId;
    } else if (isMonthlyCheckout) {
      // Impedisce a chi ha già riscattato (o sta prenotando) LAPTGLUTENFREE di inserirlo manualmente nel form Stripe
      const laptState = await getPromoRedemptionState(SINGLE_USE_PROMO_CODE, userId);
      if (
        laptState.status === "redeemed" ||
        (laptState.status === "reserving" && laptState.leaseExpiresAtMs > Date.now())
      ) {
        allowPromotionCodes = false;
      }
    }

    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      payment_method_types: [
        "card",
        "paypal",
        "klarna",
      ],

      line_items: [
        {
          price: selectedConfig.priceId,
          quantity: 1,
        },
      ],

      mode: "subscription",

      ...(resolvedPromoId && isMonthlyCheckout
        ? { discounts: [{ promotion_code: resolvedPromoId }] }
        : { allow_promotion_codes: isMonthlyCheckout ? allowPromotionCodes : false }),

      subscription_data: {
        metadata: {
          userId,
          plan,
          priceId: selectedConfig.priceId,
        },
      },

      client_reference_id: userId,

      ...(verifiedCustomerId
        ? { customer: verifiedCustomerId }
        : { customer_email: customerEmail || undefined }),

      metadata: {
        userId,
        plan,
        priceId: selectedConfig.priceId,
        ...(isMonthlyCheckout && normalizedPromoCode === SINGLE_USE_PROMO_CODE && promoReservation
          ? {
              promoCode: SINGLE_USE_PROMO_CODE,
              promoReservationOwnerId: promoReservation.ownerId,
              ...(resolvedPromoId ? { promoCodeId: resolvedPromoId } : {}),
              ...(resolvedCouponId ? { couponId: resolvedCouponId } : {}),
            }
          : {}),
      },

      success_url:
        `${appUrl}/#payment-success?session_id={CHECKOUT_SESSION_ID}&plan=${plan}`,

      cancel_url:
        `${appUrl}/#payment-cancelled`,
    };

    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create(sessionParams);
      if (promoReservation) {
        await attachCheckoutSessionToPromoReservation(
          SINGLE_USE_PROMO_CODE,
          userId,
          promoReservation.ownerId,
          session,
          { promoCodeId: resolvedPromoId, couponId: resolvedCouponId }
        );
      }
    } catch (stripeErr) {
      if (promoReservation) {
        await releasePromoReservation(
          SINGLE_USE_PROMO_CODE,
          userId,
          promoReservation.ownerId
        );
      }
      throw stripeErr;
    }

    return res.json({
      url: session.url,
      sessionId: session.id,
      uid: userId,
      appliedPromoCode: resolvedPromoId ? trimmedPromoCode.toUpperCase() : null,
    });
  } catch (err: any) {
    if (
      err instanceof PlanChangeError ||
      err instanceof FirestoreUnavailableError ||
      err instanceof PromoCodeError
    ) {
      return res.status(err.statusCode).json({
        ...(err instanceof PromoCodeError ? { errorCode: err.errorCode } : {}),
        error: err.message,
      });
    }

    console.error(
      "Errore creazione Stripe Checkout Session:",
      err?.message || err
    );

    return res.status(500).json({
      error: "Impossibile avviare il Checkout al momento. Riprova tra qualche istante.",
    });
  }
});

/* =========================================================
   APPLY PROMO CODE TO EXISTING MONTHLY SUBSCRIPTION
   ========================================================= */

app.post(
  "/api/apply-promo-code",
  verifySameOriginOnApi,
  apiSensitiveLimiter,
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const userId = req.user?.uid;
    if (!userId) {
      return res.status(401).json({ error: "Utente non autenticato." });
    }

    if (isAuthorizedCoach(req.user?.email, req.user?.emailVerified)) {
      return res.status(400).json({
        errorCode: "COACH_NO_SUBSCRIPTION",
        error: "L'account Coach ha già accesso illimitato gratuito senza abbonamento Stripe.",
      });
    }

    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({ error: "Corpo della richiesta non valido." });
    }

    const rawCode = req.body.code;
    if (typeof rawCode !== "string" || !rawCode.trim()) {
      return res.status(400).json({
        errorCode: "INVALID_PROMO_CODE",
        error: "Inserisci un codice promozionale valido.",
      });
    }

    const trimmedCode = rawCode.trim();
    if (!/^[a-zA-Z0-9_-]{2,64}$/.test(trimmedCode)) {
      return res.status(400).json({
        errorCode: "INVALID_PROMO_CODE",
        error: "Il codice promozionale contiene caratteri non validi.",
      });
    }
    const normalizedCode = trimmedCode.toUpperCase();
    const isSingleUseMonthlyCode = normalizedCode === SINGLE_USE_PROMO_CODE;

    const stripe = getStripe();
    if (!stripe) {
      return res.status(503).json({
        error: "Servizio pagamenti temporaneamente non configurato.",
      });
    }

    let reservation: { ownerId: string; docId: string } | null = null;
    try {
      const currentData = await getSubscriptionData(userId);
      const liveSub = await findActiveStripeSubscriptionForUser(stripe, userId, currentData);

      if (!liveSub || (liveSub.status !== "active" && liveSub.status !== "trialing")) {
        return res.status(400).json({
          errorCode: "NO_ACTIVE_MONTHLY_SUBSCRIPTION",
          error:
            "Nessun abbonamento mensile attivo trovato. Puoi inserire il codice promozionale durante il Checkout mensile.",
        });
      }

      const customerId =
        typeof liveSub.customer === "string" ? liveSub.customer : liveSub.customer?.id;
      if (
        !customerId ||
        (currentData?.stripeCustomerId && currentData.stripeCustomerId !== customerId) ||
        (liveSub.metadata?.userId && liveSub.metadata.userId !== userId)
      ) {
        return res.status(403).json({
          errorCode: "SUBSCRIPTION_OWNERSHIP_MISMATCH",
          error: "Verifica proprietà abbonamento fallita.",
        });
      }

      // Verifica reale del Price ID effettivo della subscription su Stripe (mai solo dal nome piano)
      const itemPrices = await getSubscriptionItemPrices(stripe, liveSub);
      const activePrice = itemPrices.length === 1 ? itemPrices[0] : null;
      const isMonthlyInterval =
        Boolean(activePrice) &&
        activePrice!.id !== PLAN_CONFIG.annual.priceId &&
        activePrice!.recurring?.interval === "month" &&
        (activePrice!.recurring?.interval_count ?? 1) === 1;
      const matchesConfiguredMonthlyPrice =
        Boolean(activePrice) && activePrice!.id === PLAN_CONFIG.monthly.priceId;

      if (!isMonthlyInterval || (isSingleUseMonthlyCode && !matchesConfiguredMonthlyPrice)) {
        return res.status(400).json({
          errorCode: "PROMO_PLAN_NOT_ELIGIBLE",
          error: isSingleUseMonthlyCode
            ? "Il codice promozionale LAPTGLUTENFREE è applicabile esclusivamente al piano mensile ufficiale (5,00 €/mese) e non al piano annuale."
            : "Il codice promozionale può essere applicato solo a un abbonamento mensile attivo.",
        });
      }

      if (liveSub.cancel_at_period_end) {
        return res.status(400).json({
          errorCode: "SUBSCRIPTION_CANCEL_AT_PERIOD_END",
          error:
            "Il rinnovo automatico del tuo abbonamento mensile è annullato. Non è presente una prossima fattura di rinnovo su cui applicare lo sconto.",
        });
      }

      let liveSchedule: Stripe.SubscriptionSchedule | null = null;
      const scheduleRef = (liveSub as any).schedule;
      const liveScheduleId =
        typeof scheduleRef === "string" ? scheduleRef : scheduleRef?.id || null;
      if (liveScheduleId && typeof stripe.subscriptionSchedules?.retrieve === "function") {
        try {
          liveSchedule = await stripe.subscriptionSchedules.retrieve(liveScheduleId);
        } catch {}
      }

      const hasScheduledAnnualPhase = Boolean(
        liveSchedule &&
          (liveSchedule.status === "active" || liveSchedule.status === "not_started") &&
          (liveSchedule.phases || []).some((p) => {
            const curEnd = liveSchedule?.current_phase?.end_date ?? 0;
            if (p.start_date < curEnd) return false;
            const phasePrice = p.items?.[0]?.price;
            const phasePriceId =
              typeof phasePrice === "string" ? phasePrice : phasePrice?.id;
            return phasePriceId === PLAN_CONFIG.annual.priceId || p.metadata?.plan === "annual";
          })
      );

      if ((currentData?.pendingPlan && currentData.pendingPlan !== "monthly") || hasScheduledAnnualPhase) {
        return res.status(400).json({
          errorCode: "PROMO_PLAN_NOT_ELIGIBLE",
          error:
            "Hai programmato un cambio verso il piano annuale alla scadenza. Il codice LAPTGLUTENFREE non è applicabile al piano annuale.",
        });
      }

      const promoLookup = await lookupActiveStripePromotionCode(
        stripe,
        isSingleUseMonthlyCode ? SINGLE_USE_PROMO_CODE : trimmedCode
      );
      if (!promoLookup) {
        return res.status(400).json({
          errorCode: "PROMO_INVALID_OR_INACTIVE",
          error: `Il codice promozionale ${normalizedCode} non è valido o non è attivo su Stripe.`,
        });
      }

      if (isSingleUseMonthlyCode) {
        const currentPromoState = await getPromoRedemptionState(SINGLE_USE_PROMO_CODE, userId);
        if (currentPromoState.status === "redeemed") {
          return res.status(409).json({
            errorCode: "PROMO_ALREADY_REDEEMED",
            error:
              "Il codice promozionale LAPTGLUTENFREE è già stato riscattato su questo account Echora e può essere utilizzato una sola volta per account.",
          });
        }

        const eligibility = await verifyCouponEligibilityForMonthlyPrice(
          stripe,
          promoLookup,
          PLAN_CONFIG.monthly.priceId,
          activePrice,
          customerId
        );
        if (!eligibility.ok) {
          return res.status(eligibility.statusCode ?? 422).json({
            errorCode: eligibility.errorCode,
            error: eligibility.error,
          });
        }
      }

      const rawExistingSubDiscounts = [
        ...(Array.isArray((liveSub as any).discounts) ? (liveSub as any).discounts : []),
        ...((liveSub as any).discount ? [(liveSub as any).discount] : []),
      ];
      const existingDiscounts = Array.from(
        new Set(
          rawExistingSubDiscounts
            .map((d: any) => (typeof d === "string" ? d : d?.id))
            .filter((id: any): id is string => typeof id === "string" && id.length > 0)
        )
      );

      const alreadyHasSamePromoOnSub = rawExistingSubDiscounts.some((d: any) => {
        if (!d || typeof d !== "object") return false;
        const pId =
          typeof d.promotion_code === "string"
            ? d.promotion_code
            : d.promotion_code?.id || null;
        const cRef = d.source?.coupon ?? d.coupon;
        const cId = typeof cRef === "string" ? cRef : cRef?.id || null;
        return (
          (promoLookup.promoCode.id && pId === promoLookup.promoCode.id) ||
          (promoLookup.couponId && cId === promoLookup.couponId)
        );
      });

      const nextDiscounts: Stripe.SubscriptionUpdateParams.Discount[] = alreadyHasSamePromoOnSub
        ? existingDiscounts.map((id) => ({ discount: id }))
        : [
            ...existingDiscounts.map((id) => ({ discount: id })),
            { promotion_code: promoLookup.promoCode.id },
          ];

      const previewSimulateDiscounts: Stripe.InvoiceCreatePreviewParams.Discount[] = nextDiscounts.map(
        (entry) =>
          entry.discount
            ? { discount: entry.discount }
            : { promotion_code: entry.promotion_code }
      );

      // 1. Simulazione preventiva tramite Stripe createPreview prima di modificare subscription o prenotare Firestore
      const preSimulation = await verifyStripeInvoicePreviewDiscount(stripe, {
        customerId,
        subscriptionId: liveSub.id,
        overrideDiscounts: previewSimulateDiscounts,
        promoCodeId: promoLookup.promoCode.id,
        couponId: promoLookup.couponId,
        expectedMinDiscountCents: isSingleUseMonthlyCode ? PLAN_CONFIG.monthly.amount : 1,
        requireSingleUseExact: isSingleUseMonthlyCode,
      });

      if (!preSimulation.ok) {
        return res.status(422).json({
          errorCode: preSimulation.errorCode,
          error: preSimulation.error,
          nextChargeAmount: preSimulation.amountDueCents,
          discountAppliedAmount: preSimulation.matchedDiscountCents,
        });
      }

      if (isSingleUseMonthlyCode) {
        reservation = await reservePromoRedemption(
          SINGLE_USE_PROMO_CODE,
          userId,
          "existing_subscription"
        );
      }

      let updatedSub: Stripe.Subscription = liveSub;
      let stripeUpdatedByThisCall = false;

      if (!alreadyHasSamePromoOnSub) {
        updatedSub = await stripe.subscriptions.update(liveSub.id, {
          discounts: nextDiscounts,
          proration_behavior: "none",
          expand: ["items.data.price", "discounts", "discounts.source.coupon"],
        });
        stripeUpdatedByThisCall = true;
      }

      // 2. Verifica reale post-update sullo stato effettivo della prossima fattura prima di marcare redeemed su Firestore
      const postVerification = await verifyStripeInvoicePreviewDiscount(stripe, {
        customerId,
        subscriptionId: updatedSub.id,
        promoCodeId: promoLookup.promoCode.id,
        couponId: promoLookup.couponId,
        expectedMinDiscountCents: isSingleUseMonthlyCode ? PLAN_CONFIG.monthly.amount : 1,
        requireSingleUseExact: isSingleUseMonthlyCode,
      });

      if (!postVerification.ok) {
        if (stripeUpdatedByThisCall) {
          try {
            await stripe.subscriptions.update(liveSub.id, {
              discounts:
                existingDiscounts.length > 0
                  ? existingDiscounts.map((id) => ({ discount: id }))
                  : "",
              proration_behavior: "none",
            });
          } catch (rollbackErr: any) {
            console.error(
              "Errore rollback discounts su Stripe dopo verifica fallita:",
              rollbackErr?.message || rollbackErr
            );
          }
        }
        if (reservation) {
          await releasePromoReservation(SINGLE_USE_PROMO_CODE, userId, reservation.ownerId);
          reservation = null;
        }
        return res.status(422).json({
          errorCode: postVerification.errorCode,
          error: postVerification.error,
          nextChargeAmount: postVerification.amountDueCents,
          discountAppliedAmount: postVerification.matchedDiscountCents,
        });
      }

      // 3. Registra il riscatto definitivo su Firestore SOLO dopo la conferma di Stripe del beneficio applicato
      if (isSingleUseMonthlyCode && reservation) {
        await finalizePromoRedemption({
          code: SINGLE_USE_PROMO_CODE,
          userId,
          flow: "existing_subscription",
          ownerId: reservation.ownerId,
          stripePromotionCodeId: promoLookup.promoCode.id,
          stripeCouponId: promoLookup.couponId,
          stripeCustomerId: customerId,
          stripeSubscriptionId: updatedSub.id,
        });
      }

      const startTs = getSubscriptionPeriodStartTs(updatedSub);
      const endTs = getSubscriptionPeriodEndTs(updatedSub);
      const periodStartIso = startTs
        ? new Date(startTs * 1000).toISOString()
        : (currentData?.subscriptionPeriodStart || null);
      const periodEndIso = endTs
        ? new Date(endTs * 1000).toISOString()
        : (currentData?.subscriptionPeriodEnd || null);

      const syncedInfo: Record<string, any> = {
        subscriptionStatus: updatedSub.status === "trialing" ? "trialing" : "active",
        subscriptionPlan: "monthly",
        subscriptionPeriodStart: periodStartIso,
        subscriptionPeriodEnd: periodEndIso,
        cancelAtPeriodEnd: Boolean(updatedSub.cancel_at_period_end),
        stripeCustomerId: customerId || currentData?.stripeCustomerId || null,
        stripeSubscriptionId: updatedSub.id,
        updatedAt: new Date().toISOString(),
      };
      await safeFirestoreSet(userId, syncedInfo, true);
      subscriptionsMap.set(userId, {
        ...(currentData || {}),
        ...syncedInfo,
      } as any);

      const verifiedAmountDue = postVerification.amountDueCents;
      const verifiedDiscountCents = postVerification.matchedDiscountCents;

      return res.json({
        applied: true,
        discountVerified: true,
        code: normalizedCode,
        subscriptionPlan: "monthly",
        subscriptionPeriodStart: periodStartIso,
        subscriptionPeriodEnd: periodEndIso,
        nextChargeDate: getNextChargeDate(
          periodEndIso,
          currentData?.pendingPlanStartsAt || null,
          Boolean(updatedSub.cancel_at_period_end),
          syncedInfo.subscriptionStatus
        ),
        nextChargeAmount: verifiedAmountDue,
        nextChargeAmountUncertain: false,
        discountAppliedAmount: verifiedDiscountCents,
        laptGlutenFreeRedeemed: isSingleUseMonthlyCode,
        message: isSingleUseMonthlyCode
          ? `Codice ${normalizedCode} applicato e verificato su Stripe: sconto effettivo di ${formatEuroFromCents(verifiedDiscountCents)} sul prossimo rinnovo mensile (importo previsto: ${formatEuroFromCents(verifiedAmountDue)}) senza modificare la scadenza attuale.`
          : `Codice ${normalizedCode} applicato e verificato su Stripe: sconto effettivo di ${formatEuroFromCents(postVerification.totalDiscountCents)} sul prossimo rinnovo mensile (importo previsto: ${formatEuroFromCents(verifiedAmountDue)}).`,
      });
    } catch (err: any) {
      if (reservation) {
        await releasePromoReservation(SINGLE_USE_PROMO_CODE, userId, reservation.ownerId);
      }
      if (err instanceof PromoCodeError || err instanceof FirestoreUnavailableError) {
        return res.status(err.statusCode).json({
          ...(err instanceof PromoCodeError ? { errorCode: err.errorCode } : {}),
          error: err.message,
        });
      }
      console.error("Errore applicazione codice promozionale:", err?.message || err);
      const statusCode =
        typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500
          ? err.statusCode
          : 400;
      return res.status(statusCode).json({
        errorCode: "STRIPE_PROMO_REJECTED",
        error:
          err?.message && statusCode < 500
            ? `Stripe ha rifiutato il codice promozionale: ${err.message}`
            : "Impossibile applicare il codice promozionale su Stripe al momento.",
      });
    }
  }
);

app.post(
  "/api/release-checkout-promo",
  verifySameOriginOnApi,
  apiSensitiveLimiter,
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const userId = req.user?.uid;
    if (!userId) {
      return res.status(401).json({ error: "Utente non autenticato." });
    }

    try {
      const state = await getPromoRedemptionState(SINGLE_USE_PROMO_CODE, userId);
      if (!state.exists || state.status !== "reserving" || state.flow !== "checkout") {
        return res.json({
          released: false,
          status: state.status || "none",
        });
      }

      const stripe = getStripe();
      if (stripe && state.checkoutSessionId) {
        try {
          const session = await stripe.checkout.sessions.retrieve(state.checkoutSessionId, {
            expand: [
              "total_details.breakdown.discounts.discount.promotion_code",
              "subscription",
              "subscription.items.data.price",
              "subscription.discounts",
            ],
          });
          if (
            session.payment_status === "paid" ||
            session.payment_status === "no_payment_required"
          ) {
            const expandedSub =
              session.subscription && typeof session.subscription === "object"
                ? (session.subscription as Stripe.Subscription)
                : null;
            const promoCheck = await verifySingleUsePromoAppliedInCheckout(
              stripe,
              session,
              expandedSub
            );
            if (promoCheck.used && promoCheck.isMonthly && promoCheck.discountVerified) {
              await finalizePromoRedemption({
                code: SINGLE_USE_PROMO_CODE,
                userId,
                flow: "checkout",
                checkoutSessionId: session.id,
                stripePromotionCodeId: promoCheck.promoCodeId,
                stripeCouponId: promoCheck.couponId,
                stripeCustomerId:
                  typeof session.customer === "string"
                    ? session.customer
                    : session.customer?.id || null,
                stripeSubscriptionId:
                  expandedSub?.id ||
                  (typeof session.subscription === "string" ? session.subscription : null),
              });
              return res.json({
                released: false,
                status: "redeemed",
              });
            }
          }
          if (
            session.status === "open" &&
            typeof (stripe.checkout.sessions as any)?.expire === "function"
          ) {
            await stripe.checkout.sessions.expire(state.checkoutSessionId);
          }
        } catch {}
      }

      const released = await releasePromoReservation(
        SINGLE_USE_PROMO_CODE,
        userId,
        undefined,
        state.checkoutSessionId
      );
      return res.json({
        released,
        status: "none",
      });
    } catch (err: any) {
      if (err instanceof FirestoreUnavailableError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return res.status(500).json({
        error: "Impossibile sbloccare il tentativo di checkout promozionale.",
      });
    }
  }
);

/* =========================================================
   CREATE CUSTOMER PORTAL SESSION
   ========================================================= */

app.post("/api/create-portal-session", verifySameOriginOnApi, apiSensitiveLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = req.user?.uid;

    if (!userId) {
      return res.status(401).json({
        error: "Utente non autenticato",
      });
    }

    if (
      req.body !== undefined &&
      (typeof req.body !== "object" || req.body === null || Array.isArray(req.body))
    ) {
      return res.status(400).json({
        error: "Corpo della richiesta non valido.",
      });
    }

    const rawFlow = req.body?.flow;
    if (rawFlow !== undefined && rawFlow !== "subscription_cancel") {
      return res.status(400).json({
        error: "Flusso del portale non valido.",
      });
    }
    const flowMode = rawFlow === "subscription_cancel" ? "subscription_cancel" : "default";

    const appUrl = getSafeAppUrl(req);
    const stripe = getStripe();

    if (!stripe) {
      return res.status(503).json({
        error: "Servizio pagamenti temporaneamente non configurato.",
      });
    }

    if (flowMode === "subscription_cancel") {
      if (isAuthorizedCoach(req.user?.email, req.user?.emailVerified)) {
        return res.status(400).json({
          error: "L'account Coach ha accesso illimitato gratuito senza abbonamento Stripe.",
        });
      }

      const currentData = await getSubscriptionData(userId);
      const liveSub = await findActiveStripeSubscriptionForUser(stripe, userId, currentData);

      if (!liveSub || (liveSub.status !== "active" && liveSub.status !== "trialing")) {
        return res.status(404).json({
          error: "Nessun abbonamento attivo trovato per questo account.",
        });
      }

      const subCustomerId =
        typeof liveSub.customer === "string" ? liveSub.customer : liveSub.customer?.id;

      if (!subCustomerId) {
        return res.status(404).json({
          error: "Cliente Stripe non trovato per questo abbonamento.",
        });
      }

      const ownership = await checkStripeCustomerOwnership(stripe, userId, subCustomerId);
      if (ownership.conflict || !ownership.validCustomerId) {
        return res.status(403).json({
          error: "Errore di sicurezza: l'account cliente Stripe risulta associato a un altro utente.",
        });
      }

      if (liveSub.metadata?.userId && liveSub.metadata.userId !== userId) {
        return res.status(403).json({
          error: "Verifica proprietà abbonamento fallita.",
        });
      }

      if (liveSub.cancel_at_period_end) {
        return res.status(400).json({
          error: "Il rinnovo automatico di questo abbonamento è già stato annullato.",
        });
      }

      const liveScheduleRef = (liveSub as any).schedule;
      if (liveScheduleRef || currentData?.pendingPlan) {
        return res.status(400).json({
          error:
            "Hai un cambio piano programmato attivo. Annulla prima il cambio programmato nella sezione Abbonamento prima di procedere con l'annullamento del rinnovo.",
        });
      }

      const customerId = ownership.validCustomerId;

      if (
        currentData?.stripeCustomerId !== customerId ||
        currentData?.stripeSubscriptionId !== liveSub.id
      ) {
        const linkSync = {
          stripeCustomerId: customerId,
          stripeSubscriptionId: liveSub.id,
          updatedAt: new Date().toISOString(),
        };
        await safeFirestoreSet(userId, linkSync, true);
        subscriptionsMap.set(userId, {
          ...(currentData || { subscriptionStatus: liveSub.status }),
          ...linkSync,
        } as any);
      }

      const currentPlan = derivePlanFromSubscription(liveSub) || currentData?.subscriptionPlan || null;
      const portalReturnUrl = `${appUrl}/#profile?portal_return=1`;

      // Retention coupon offer is strictly eligible ONLY for monthly plans (never annual/legacy)
      let verifiedMonthlyRetentionCouponId: string | null = null;
      const configuredRetentionCouponId = process.env.STRIPE_RETENTION_COUPON_ID?.trim() || "";
      const hasExistingDiscount =
        (Array.isArray((liveSub as any).discounts) && (liveSub as any).discounts.length > 0) ||
        Boolean((liveSub as any).discount);

      if (configuredRetentionCouponId && currentPlan === "monthly" && !hasExistingDiscount) {
        try {
          const coupon = await stripe.coupons.retrieve(configuredRetentionCouponId);
          const discountedMonthlyCents = applyCouponToCents(PLAN_CONFIG.monthly.amount, coupon);
          if (
            coupon &&
            coupon.valid !== false &&
            coupon.duration === "repeating" &&
            coupon.duration_in_months === 3 &&
            discountedMonthlyCents === 300
          ) {
            verifiedMonthlyRetentionCouponId = coupon.id;
          } else {
            console.warn(
              "STRIPE_RETENTION_COUPON_ID ignorato perché non corrisponde a 3,00 €/mese per 3 mesi sul piano mensile:",
              configuredRetentionCouponId
            );
          }
        } catch (couponErr: any) {
          console.warn(
            "Impossibile verificare STRIPE_RETENTION_COUPON_ID su Stripe:",
            couponErr?.message || couponErr
          );
        }
      }

      const cancelFlowParams: Stripe.BillingPortal.SessionCreateParams.FlowData.SubscriptionCancel = {
        subscription: liveSub.id,
        ...(verifiedMonthlyRetentionCouponId
          ? {
              retention: {
                type: "coupon_offer",
                coupon_offer: {
                  coupon: verifiedMonthlyRetentionCouponId,
                },
              },
            }
          : {}),
      };

      const portalParams: Stripe.BillingPortal.SessionCreateParams = {
        customer: customerId,
        return_url: portalReturnUrl,
        flow_data: {
          type: "subscription_cancel",
          subscription_cancel: cancelFlowParams,
          after_completion: {
            type: "redirect",
            redirect: {
              return_url: portalReturnUrl,
            },
          },
        },
      };

      let portalSession: Stripe.BillingPortal.Session;
      try {
        portalSession = await stripe.billingPortal.sessions.create(portalParams);
      } catch (portalErr: any) {
        const errMsg = String(portalErr?.message || "");
        if (
          verifiedMonthlyRetentionCouponId &&
          portalErr?.type === "StripeInvalidRequestError" &&
          /retention|coupon/i.test(errMsg)
        ) {
          console.warn(
            "Fallback apertura Customer Portal subscription_cancel senza override retention:",
            errMsg
          );
          portalSession = await stripe.billingPortal.sessions.create({
            customer: customerId,
            return_url: portalReturnUrl,
            flow_data: {
              type: "subscription_cancel",
              subscription_cancel: {
                subscription: liveSub.id,
              },
              after_completion: {
                type: "redirect",
                redirect: {
                  return_url: portalReturnUrl,
                },
              },
            },
          });
        } else {
          throw portalErr;
        }
      }

      return res.json({
        url: portalSession.url,
        flow: "subscription_cancel",
        subscriptionId: liveSub.id,
        subscriptionPlan: currentPlan,
      });
    }

    const currentData = await getSubscriptionData(userId);
    let customerId: string | undefined;

    if (currentData?.stripeCustomerId) {
      const ownership = await checkStripeCustomerOwnership(
        stripe,
        userId,
        currentData.stripeCustomerId
      );
      if (ownership.conflict) {
        return res.status(403).json({
          error: "Errore di sicurezza: l'account cliente Stripe risulta associato a un altro utente.",
        });
      }
      customerId = ownership.validCustomerId;
    }

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: req.user?.email || undefined,
        metadata: {
          userId,
        },
      });

      customerId = customer.id;

      const subInfo = {
        stripeCustomerId: customerId,
        updatedAt: new Date().toISOString(),
      };

      await safeFirestoreSet(userId, subInfo, true);

      subscriptionsMap.set(userId, {
        ...(currentData || { subscriptionStatus: "inactive" }),
        ...subInfo,
      } as any);
    }

    const portalSession =
      await stripe.billingPortal.sessions.create({
        customer: customerId,

        return_url:
          `${appUrl}/#profile`,
      });

    return res.json({
      url: portalSession.url,
    });
  } catch (err: any) {
    if (err instanceof FirestoreUnavailableError) {
      return res.status(err.statusCode).json({
        error: err.message,
      });
    }

    if (err?.type === "StripeInvalidRequestError") {
      console.error(
        "Errore configurazione/richiesta Stripe Portal Session:",
        err?.message || err
      );
      return res.status(400).json({
        error:
          "Il flusso di cancellazione nel Customer Portal Stripe non è al momento disponibile. Verifica la configurazione del Customer Portal nella dashboard Stripe.",
      });
    }

    console.error(
      "Errore creazione Stripe Portal Session:",
      err?.message || err
    );

    return res.status(500).json({
      error: "Impossibile accedere al portale di gestione abbonamento. Riprova tra qualche istante.",
    });
  }
});

/* =========================================================
   SCHEDULE FUTURE PLAN (STRIPE SUBSCRIPTION SCHEDULES)
   ========================================================= */

async function scheduleFuturePlan(
  stripe: Stripe,
  userId: string,
  subscription: Stripe.Subscription,
  newPlan: PaidPlan
) {
  const config = PLAN_CONFIG[newPlan];

  if (subscription.status !== "active" && subscription.status !== "trialing") {
    throw new PlanChangeError(
      400,
      "L'abbonamento attuale non è attivo. Regolarizza o riattiva l'abbonamento prima di cambiare piano."
    );
  }

  if (subscription.cancel_at_period_end) {
    throw new PlanChangeError(
      400,
      "Il rinnovo del tuo abbonamento è stato annullato alla scadenza. Non è possibile programmare un cambio piano su un abbonamento con rinnovo disattivato."
    );
  }

  const currentPlan = derivePlanFromSubscription(subscription);
  if (currentPlan === newPlan && (subscription.status === "active" || subscription.status === "trialing")) {
    throw new PlanChangeError(400, "Sei già abbonato a questo piano.");
  }

  const currentPeriodStartTs = getSubscriptionPeriodStartTs(subscription);
  const currentPeriodEndTs = getSubscriptionPeriodEndTs(subscription);
  if (!currentPeriodEndTs) {
    throw new Error("Impossibile determinare la fine del periodo attuale.");
  }

  let scheduleId: string | null = null;
  let createdNewSchedule = false;
  const existingScheduleRef = (subscription as any).schedule;

  if (existingScheduleRef) {
    const candidateId =
      typeof existingScheduleRef === "string"
        ? existingScheduleRef
        : existingScheduleRef.id;

    if (candidateId) {
      const existingSchedule = await stripe.subscriptionSchedules.retrieve(candidateId);
      if (existingSchedule.status === "active" || existingSchedule.status === "not_started") {
        const currentPhaseEnd = existingSchedule.current_phase?.end_date || currentPeriodEndTs;
        const futurePhases = (existingSchedule.phases || []).filter(
          (p) => p.start_date >= currentPhaseEnd
        );
        if (futurePhases.length > 0) {
          throw new PlanChangeError(
            409,
            "Esiste già un cambio piano programmato su Stripe. Annulla prima quello esistente se desideri cambiarlo."
          );
        }
        scheduleId = existingSchedule.id;
      }
    }
  }

  if (!scheduleId) {
    const createdSchedule = await stripe.subscriptionSchedules.create({
      from_subscription: subscription.id,
    });
    scheduleId = createdSchedule.id;
    createdNewSchedule = true;
  }

  try {
    const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
    const currentPhase = schedule.current_phase;

    if (!currentPhase) {
      throw new Error("Impossibile determinare la fase attuale della subscription.");
    }

    const currentPhaseStart = currentPhase.start_date;
    const currentPhaseEnd = currentPhase.end_date;
    const activePhase =
      (schedule.phases || []).find(
        (p) => p.start_date === currentPhaseStart && p.end_date === currentPhaseEnd
      ) || schedule.phases?.[schedule.phases.length - 1];

    const currentItem = activePhase?.items?.[0] || subscription.items?.data?.[0];
    const currentPrice = currentItem?.price;
    if (!currentPrice) {
      throw new Error("Impossibile determinare il prezzo attuale della subscription.");
    }

    const currentPriceId =
      typeof currentPrice === "string" ? currentPrice : currentPrice.id;
    const currentQuantity = currentItem?.quantity ?? 1;

    const subDiscountById = buildSubscriptionDiscountMap(subscription);
    const rawActiveDiscounts =
      Array.isArray((activePhase as any)?.discounts) && (activePhase as any).discounts.length > 0
        ? (activePhase as any).discounts
        : Array.isArray((subscription as any).discounts)
          ? (subscription as any).discounts
          : (subscription as any).discount
            ? [(subscription as any).discount]
            : [];

    const phase1Discounts: Stripe.SubscriptionScheduleUpdateParams.Phase.Discount[] = [];
    for (const raw of rawActiveDiscounts) {
      const info = await resolveDiscountDetails(stripe, raw, subDiscountById);
      if (info?.phase1Entry) {
        phase1Discounts.push(info.phase1Entry);
      }
    }

    // Phase 2 must NEVER re-apply `once` coupons consumed in Phase 1; preserve only `forever` or still-valid `repeating` discounts
    const excludeCouponIds = new Set<string>();
    if (newPlan === "annual") {
      try {
        const laptPromoLookup = await lookupActiveStripePromotionCode(stripe, SINGLE_USE_PROMO_CODE);
        if (laptPromoLookup?.couponId) {
          excludeCouponIds.add(laptPromoLookup.couponId);
        }
      } catch {}
    }

    const phase2Eval = await evaluateSchedulePhaseDiscounts(
      stripe,
      subscription,
      rawActiveDiscounts,
      currentPhaseEnd,
      { onceConsumed: true, targetPlan: newPlan, excludeCouponIds }
    );
    const phase2Discounts = phase2Eval.phaseDiscounts;
    const phase2Charge = computeDiscountedAmountFromCoupons(
      config.amount,
      phase2Eval.activeCoupons,
      phase2Eval.uncertain
    );

    const phases: Stripe.SubscriptionScheduleUpdateParams.Phase[] = [
      {
        start_date: currentPhaseStart,
        end_date: currentPhaseEnd,
        items: [
          {
            price: currentPriceId,
            quantity: currentQuantity,
          },
        ],
        ...(phase1Discounts.length > 0 ? { discounts: phase1Discounts } : {}),
        proration_behavior: "none",
        ...(activePhase?.trial_end ? { trial_end: activePhase.trial_end } : {}),
        metadata: {
          userId,
          ...(currentPlan ? { plan: currentPlan } : {}),
        },
      },
      {
        start_date: currentPhaseEnd,
        duration: {
          interval: config.interval,
          interval_count: config.intervalCount,
        },
        billing_cycle_anchor: "phase_start",
        items: [
          {
            price: config.priceId,
            quantity: 1,
          },
        ],
        ...(phase2Discounts.length > 0 ? { discounts: phase2Discounts } : {}),
        proration_behavior: "none",
        metadata: {
          userId,
          plan: newPlan,
          ...(currentPlan ? { scheduledFromPlan: currentPlan } : {}),
        },
      },
    ];

    await stripe.subscriptionSchedules.update(scheduleId, {
      phases,
      end_behavior: "release",
      proration_behavior: "none",
      metadata: {
        userId,
        scheduledPlan: newPlan,
        ...(currentPlan ? { previousPlan: currentPlan } : {}),
        subscriptionId: subscription.id,
      },
    });

    const periodStartIso = new Date((currentPeriodStartTs || currentPhaseStart) * 1000).toISOString();
    const startsAt = new Date(currentPhaseEnd * 1000).toISOString();
    const pendingData: Record<string, any> = {
      ...(currentPlan ? { subscriptionPlan: currentPlan } : {}),
      subscriptionPeriodStart: periodStartIso,
      subscriptionPeriodEnd: startsAt,
      pendingPlan: newPlan,
      pendingPlanAmount: phase2Charge.amount,
      pendingPlanPaymentIntentId: null,
      pendingPlanStartsAt: startsAt,
      pendingPlanInvoiceItemId: null,
      stripeScheduleId: scheduleId,
      updatedAt: new Date().toISOString(),
    };

    await safeFirestoreSet(userId, pendingData, true);

    subscriptionsMap.set(userId, {
      ...(subscriptionsMap.get(userId) || {
        subscriptionStatus: subscription.status,
        updatedAt: new Date().toISOString(),
      }),
      ...pendingData,
    } as any);

    return {
      scheduled: true,
      scheduleId,
      currentPlan: currentPlan || null,
      subscriptionPeriodStart: periodStartIso,
      subscriptionPeriodEnd: startsAt,
      pendingPlan: newPlan,
      pendingPlanAmount: phase2Charge.amount,
      pendingPlanStartsAt: startsAt,
      nextChargeDate: startsAt,
      nextChargeAmount: phase2Charge.amount,
      nextChargeAmountUncertain: phase2Charge.uncertain,
    };
  } catch (err) {
    if (createdNewSchedule && scheduleId) {
      try {
        await stripe.subscriptionSchedules.release(scheduleId);
      } catch {}
    }
    throw err;
  }
}

async function executeSchedulePlanChange(
  stripe: Stripe,
  userId: string,
  newPlan: PaidPlan
) {
  if (activePlanChangeUsers.has(userId)) {
    throw new PlanChangeError(
      409,
      "Un'operazione di cambio piano è già in corso. Attendi qualche secondo."
    );
  }

  activePlanChangeUsers.add(userId);
  try {
    const currentData = await getSubscriptionData(userId);
    if (!currentData?.stripeSubscriptionId) {
      throw new PlanChangeError(
        400,
        "Nessun abbonamento Stripe attivo trovato per questo account."
      );
    }

    if (currentData.pendingPlan) {
      throw new PlanChangeError(
        409,
        `Hai già programmato il passaggio al piano ${currentData.pendingPlan}. Annulla prima il cambio programmato se desideri selezionare un altro piano.`
      );
    }

    const subscription = await stripe.subscriptions.retrieve(
      currentData.stripeSubscriptionId,
      { expand: ["items.data.price", "discounts", "discounts.source.coupon"] }
    );

    const customerId =
      typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer?.id;

    if (
      (currentData.stripeCustomerId && customerId && currentData.stripeCustomerId !== customerId) ||
      (subscription.metadata?.userId && subscription.metadata.userId !== userId)
    ) {
      throw new PlanChangeError(
        403,
        "Verifica proprietà abbonamento fallita."
      );
    }

    return await scheduleFuturePlan(stripe, userId, subscription, newPlan);
  } finally {
    activePlanChangeUsers.delete(userId);
  }
}

/* =========================================================
   CANCEL / CLEAN FUTURE PLAN
   ========================================================= */

async function cancelPendingPlan(
  stripe: Stripe,
  userId: string,
  data: any,
  liveSubscription?: Stripe.Subscription | null,
  options?: { skipFirestoreWrite?: boolean }
) {
  const attachedScheduleRef = (liveSubscription as any)?.schedule;
  const attachedScheduleId =
    typeof attachedScheduleRef === "string"
      ? attachedScheduleRef
      : attachedScheduleRef?.id;

  const scheduleId = data?.stripeScheduleId || attachedScheduleId;

  if (!data?.pendingPlan && !scheduleId) {
    return;
  }

  // Legacy defensive cleanup only if an old upfront payment intent or invoice item existed
  if (data?.pendingPlanPaymentIntentId) {
    try {
      await stripe.refunds.create({
        payment_intent: data.pendingPlanPaymentIntentId,
      });
    } catch (refundError: any) {
      console.log(
        "Refund pending plan note:",
        refundError?.message || refundError
      );
    }
  }

  if (data?.pendingPlanInvoiceItemId) {
    try {
      await stripe.invoiceItems.del(data.pendingPlanInvoiceItemId);
    } catch (invoiceError: any) {
      console.log(
        "Delete pending invoice item note:",
        invoiceError?.message || invoiceError
      );
    }
  }

  // Release the Subscription Schedule without canceling the active subscription
  if (scheduleId) {
    try {
      const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
      if (schedule.status === "active" || schedule.status === "not_started") {
        await stripe.subscriptionSchedules.release(scheduleId);
      }
    } catch (scheduleError: any) {
      console.log(
        "Release schedule note:",
        scheduleError?.message || scheduleError
      );
    }
  }

  const clearData = {
    pendingPlan: null,
    pendingPlanAmount: null,
    pendingPlanPaymentIntentId: null,
    pendingPlanStartsAt: null,
    pendingPlanInvoiceItemId: null,
    stripeScheduleId: null,
    updatedAt: new Date().toISOString(),
  };

  if (!options?.skipFirestoreWrite) {
    await safeFirestoreSet(userId, clearData, true);

    const existing = subscriptionsMap.get(userId);
    if (existing) {
      subscriptionsMap.set(userId, {
        ...existing,
        ...clearData,
      } as any);
    }
  }
}

app.post(
  "/api/schedule-plan-change",
  verifySameOriginOnApi,
  apiSensitiveLimiter,
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user?.uid;
      if (!userId) {
        return res.status(401).json({ error: "Utente non autenticato" });
      }

      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
        return res.status(400).json({ error: "Corpo della richiesta non valido." });
      }

      const plan = req.body?.plan ?? req.body?.newPlan;
      if (!isPaidPlan(plan)) {
        return res.status(400).json({ error: "Piano non valido per il cambio programmato." });
      }

      const stripe = getStripe();
      if (!stripe) {
        return res.status(503).json({
          error: "Servizio pagamenti temporaneamente non configurato.",
        });
      }

      const result = await executeSchedulePlanChange(stripe, userId, plan);
      return res.json(result);
    } catch (err: any) {
      if (err instanceof PlanChangeError || err instanceof FirestoreUnavailableError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error("Errore programmazione cambio piano:", err?.message || err);
      return res.status(500).json({
        error: "Impossibile programmare il cambio piano al momento. Riprova tra qualche istante.",
      });
    }
  }
);

app.post(
  "/api/cancel-scheduled-plan-change",
  verifySameOriginOnApi,
  apiSensitiveLimiter,
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const userId = req.user?.uid;
    if (!userId) {
      return res.status(401).json({ error: "Utente non autenticato" });
    }

    if (activePlanChangeUsers.has(userId)) {
      return res.status(409).json({
        error: "Un'operazione di modifica piano è già in corso. Attendi qualche secondo.",
      });
    }

    activePlanChangeUsers.add(userId);
    try {
      const stripe = getStripe();
      if (!stripe) {
        return res.status(503).json({
          error: "Servizio pagamenti temporaneamente non configurato.",
        });
      }

      const currentData = await getSubscriptionData(userId);
      if (!currentData) {
        return res.status(404).json({ error: "Nessun dato abbonamento trovato." });
      }

      let liveSubscription: Stripe.Subscription | null = null;
      if (currentData.stripeSubscriptionId) {
        liveSubscription = await stripe.subscriptions.retrieve(
          currentData.stripeSubscriptionId,
          { expand: ["items.data.price", "discounts", "discounts.source.coupon"] }
        );
        const customerId =
          typeof liveSubscription.customer === "string"
            ? liveSubscription.customer
            : liveSubscription.customer?.id;
        if (
          (currentData.stripeCustomerId && customerId && currentData.stripeCustomerId !== customerId) ||
          (liveSubscription.metadata?.userId && liveSubscription.metadata.userId !== userId)
        ) {
          return res.status(403).json({ error: "Verifica proprietà abbonamento fallita." });
        }
      }

      const attachedSchedule = (liveSubscription as any)?.schedule;
      if (!currentData.pendingPlan && !currentData.stripeScheduleId && !attachedSchedule) {
        return res.status(400).json({
          error: "Non è presente alcun cambio piano programmato da annullare.",
        });
      }

      await cancelPendingPlan(stripe, userId, currentData, liveSubscription);

      const refreshed = await getSubscriptionData(userId);
      const currentPlan = liveSubscription
        ? derivePlanFromSubscription(liveSubscription) || refreshed?.subscriptionPlan || null
        : refreshed?.subscriptionPlan || null;

      const nextCharge = liveSubscription
        ? await resolveNextChargeForActiveSubscription(
            stripe,
            liveSubscription,
            currentPlan,
            null,
            null,
            null,
            Boolean(refreshed?.cancelAtPeriodEnd)
          )
        : {
            amount: getNextChargeAmount(
              currentPlan,
              null,
              null,
              Boolean(refreshed?.cancelAtPeriodEnd)
            ),
            uncertain: false,
          };

      return res.json({
        canceled: true,
        subscriptionStatus: liveSubscription?.status || refreshed?.subscriptionStatus || "active",
        subscriptionPlan: currentPlan,
        subscriptionPeriodStart: refreshed?.subscriptionPeriodStart || null,
        subscriptionPeriodEnd: refreshed?.subscriptionPeriodEnd || null,
        nextChargeDate: getNextChargeDate(
          refreshed?.subscriptionPeriodEnd,
          null,
          Boolean(refreshed?.cancelAtPeriodEnd),
          liveSubscription?.status || refreshed?.subscriptionStatus
        ),
        nextChargeAmount: nextCharge.amount,
        nextChargeAmountUncertain: nextCharge.uncertain,
        message: "Cambio piano programmato annullato. Il tuo abbonamento attuale rimane regolarmente attivo.",
      });
    } catch (err: any) {
      if (err instanceof FirestoreUnavailableError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error("Errore annullamento cambio piano:", err?.message || err);
      return res.status(500).json({
        error: "Impossibile annullare il cambio piano programmato. Riprova tra qualche istante.",
      });
    } finally {
      activePlanChangeUsers.delete(userId);
    }
  }
);

app.post(
  "/api/cancel-subscription-renewal",
  verifySameOriginOnApi,
  apiSensitiveLimiter,
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const userId = req.user?.uid;
    if (!userId) {
      return res.status(401).json({ error: "Utente non autenticato" });
    }

    if (isAuthorizedCoach(req.user?.email, req.user?.emailVerified)) {
      return res.status(400).json({
        error: "L'account Coach ha accesso illimitato gratuito senza abbonamento Stripe.",
      });
    }

    if (activePlanChangeUsers.has(userId)) {
      return res.status(409).json({
        error: "Un'operazione sull'abbonamento è già in corso. Attendi qualche secondo.",
      });
    }

    activePlanChangeUsers.add(userId);
    try {
      const stripe = getStripe();
      if (!stripe) {
        return res.status(503).json({
          error: "Servizio pagamenti temporaneamente non configurato.",
        });
      }

      const currentData = await getSubscriptionData(userId);
      const liveSub = await findActiveStripeSubscriptionForUser(stripe, userId, currentData);
      if (!liveSub) {
        return res.status(404).json({
          error: "Nessun abbonamento attivo trovato per questo account.",
        });
      }

      const customerId =
        typeof liveSub.customer === "string" ? liveSub.customer : liveSub.customer?.id;
      if (
        (currentData?.stripeCustomerId && customerId && currentData.stripeCustomerId !== customerId) ||
        (liveSub.metadata?.userId && liveSub.metadata.userId !== userId)
      ) {
        return res.status(403).json({ error: "Verifica proprietà abbonamento fallita." });
      }

      if (currentData?.pendingPlan || currentData?.stripeScheduleId || (liveSub as any).schedule) {
        await cancelPendingPlan(stripe, userId, currentData || {}, liveSub);
      }

      const updatedSub = await stripe.subscriptions.update(
        liveSub.id,
        {
          cancel_at_period_end: true,
          expand: ["items.data.price"],
        }
      );

      const startTs = getSubscriptionPeriodStartTs(updatedSub);
      const endTs = getSubscriptionPeriodEndTs(updatedSub);
      const periodStartIso = startTs ? new Date(startTs * 1000).toISOString() : (currentData?.subscriptionPeriodStart || null);
      const periodEndIso = endTs ? new Date(endTs * 1000).toISOString() : (currentData?.subscriptionPeriodEnd || null);
      const currentPlan = derivePlanFromSubscription(updatedSub) || currentData?.subscriptionPlan || null;

      const cancelUpdate: Record<string, any> = {
        subscriptionStatus: updatedSub.status === "trialing" ? "trialing" : "active",
        ...(currentPlan ? { subscriptionPlan: currentPlan } : {}),
        subscriptionPeriodStart: periodStartIso,
        subscriptionPeriodEnd: periodEndIso,
        cancelAtPeriodEnd: true,
        stripeCustomerId: customerId || currentData?.stripeCustomerId || null,
        stripeSubscriptionId: updatedSub.id,
        pendingPlan: null,
        pendingPlanAmount: null,
        pendingPlanPaymentIntentId: null,
        pendingPlanStartsAt: null,
        pendingPlanInvoiceItemId: null,
        stripeScheduleId: null,
        updatedAt: new Date().toISOString(),
      };

      await safeFirestoreSet(userId, cancelUpdate, true);
      subscriptionsMap.set(userId, {
        ...(currentData || {}),
        ...cancelUpdate,
      } as any);

      return res.json({
        canceledRenewal: true,
        cancelAtPeriodEnd: true,
        subscriptionStatus: cancelUpdate.subscriptionStatus,
        subscriptionPlan: currentPlan,
        subscriptionPeriodStart: periodStartIso,
        subscriptionPeriodEnd: periodEndIso,
        nextChargeDate: null,
        nextChargeAmount: 0,
        nextChargeAmountUncertain: false,
        message: periodEndIso
          ? `Rinnovo automatico annullato. Il tuo abbonamento rimane attivo fino al ${formatDateRomeIt(periodEndIso)} senza ulteriori addebiti.`
          : "Rinnovo automatico annullato. Nessun altro addebito verrà effettuato.",
      });
    } catch (err: any) {
      if (err instanceof FirestoreUnavailableError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      console.error("Errore annullamento rinnovo abbonamento:", err?.message || err);
      return res.status(500).json({
        error: "Impossibile annullare il rinnovo automatico al momento. Riprova tra qualche istante.",
      });
    } finally {
      activePlanChangeUsers.delete(userId);
    }
  }
);

app.get(
  "/api/verify-checkout-session",
  verifySameOriginOnApi,
  apiSensitiveLimiter,
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user?.uid;
      if (!userId) {
        return res.status(401).json({ error: "Utente non autenticato." });
      }

      const rawSessionId = typeof req.query.session_id === "string" ? req.query.session_id.trim() : "";
      if (!rawSessionId || rawSessionId.length > 255 || !/^cs_(test|live)_[a-zA-Z0-9]+$/.test(rawSessionId)) {
        return res.status(400).json({
          verified: false,
          errorCode: "INVALID_SESSION_ID",
          error: "Identificativo sessione Checkout non valido.",
        });
      }

      const stripe = getStripe();
      if (!stripe) {
        return res.status(503).json({
          verified: false,
          error: "Servizio pagamenti temporaneamente non configurato.",
        });
      }

      const session = await stripe.checkout.sessions.retrieve(rawSessionId, {
        expand: [
          "subscription",
          "subscription.items.data.price",
        ],
      });

      const refUid = session.client_reference_id || null;
      const metaUid = session.metadata?.userId || null;

      if (!refUid && !metaUid) {
        return res.status(403).json({
          verified: false,
          retryable: false,
          errorCode: "CHECKOUT_IDENTITY_MISSING",
          error: "Errore di sicurezza: sessione Checkout priva di identità associata.",
        });
      }

      if (
        (refUid && refUid !== userId) ||
        (metaUid && metaUid !== userId) ||
        (refUid && metaUid && refUid !== metaUid)
      ) {
        console.warn(
          `Security block CHECKOUT_IDENTITY_MISMATCH: authenticated=${userId}, client_reference_id=${refUid}, metadata.userId=${metaUid}`
        );
        return res.status(403).json({
          verified: false,
          retryable: false,
          errorCode: "CHECKOUT_IDENTITY_MISMATCH",
          error:
            "Errore di sicurezza: questa sessione di pagamento appartiene a un altro account e non corrisponde all'utente attualmente autenticato. Nessun abbonamento è stato associato.",
        });
      }

      const isPaymentSettled =
        session.payment_status === "paid" ||
        session.payment_status === "no_payment_required";

      const expandedSub =
        session.subscription && typeof session.subscription === "object"
          ? (session.subscription as Stripe.Subscription)
          : typeof session.subscription === "string"
            ? await stripe.subscriptions.retrieve(session.subscription, {
                expand: ["items.data.price"],
              })
            : null;

      if (expandedSub?.metadata?.userId && expandedSub.metadata.userId !== userId) {
        return res.status(403).json({
          verified: false,
          retryable: false,
          errorCode: "CHECKOUT_IDENTITY_MISMATCH",
          error:
            "Errore di sicurezza: la sottoscrizione Stripe risulta associata a un altro account.",
        });
      }

      const customerId =
        typeof session.customer === "string"
          ? session.customer
          : session.customer?.id ||
            (expandedSub
              ? typeof expandedSub.customer === "string"
                ? expandedSub.customer
                : expandedSub.customer?.id
              : undefined);

      if (customerId) {
        const ownership = await checkStripeCustomerOwnership(stripe, userId, customerId);
        if (ownership.conflict) {
          return res.status(403).json({
            verified: false,
            retryable: false,
            errorCode: "CHECKOUT_IDENTITY_MISMATCH",
            error:
              "Errore di sicurezza: il cliente Stripe della sessione è associato a un altro account Firebase.",
          });
        }
      }

      let syncedStatus = "incomplete";
      let syncedPlan = session.metadata?.plan || "monthly";
      let syncedPeriodStart: string | null = null;
      let syncedPeriodEnd: string | null = null;
      let cancelAtPeriodEnd = false;

      if (expandedSub) {
        syncedStatus = expandedSub.status;
        syncedPlan = derivePlanFromSubscription(expandedSub) || syncedPlan;
        const startTs = getSubscriptionPeriodStartTs(expandedSub);
        const endTs = getSubscriptionPeriodEndTs(expandedSub);
        syncedPeriodStart = startTs ? new Date(startTs * 1000).toISOString() : null;
        syncedPeriodEnd = endTs ? new Date(endTs * 1000).toISOString() : null;
        cancelAtPeriodEnd = Boolean(expandedSub.cancel_at_period_end);
      }

      const isActiveSubStatus = syncedStatus === "active" || syncedStatus === "trialing";

      if (!isPaymentSettled || !expandedSub || !isActiveSubStatus) {
        const isDefinitivelyFailed =
          session.status === "expired" ||
          syncedStatus === "canceled" ||
          syncedStatus === "incomplete_expired" ||
          (syncedStatus === "unpaid" && !isPaymentSettled);

        if (isDefinitivelyFailed) {
          return res.status(402).json({
            verified: false,
            retryable: false,
            errorCode: "PAYMENT_NOT_COMPLETED",
            paymentStatus: session.payment_status,
            subscriptionStatus: syncedStatus,
            error: "Il pagamento non risulta completato o la sessione è scaduta.",
          });
        }

        return res.status(202).json({
          verified: false,
          pending: true,
          retryable: true,
          paymentStatus: session.payment_status,
          subscriptionStatus: syncedStatus,
          error: "Conferma del pagamento ancora in corso.",
        });
      }

      const syncPayload: Record<string, any> = {
        subscriptionStatus: syncedStatus,
        subscriptionPlan: syncedPlan,
        subscriptionPeriodStart: syncedPeriodStart,
        subscriptionPeriodEnd: syncedPeriodEnd,
        cancelAtPeriodEnd,
        stripeCustomerId: customerId || null,
        stripeSubscriptionId: expandedSub.id,
        pendingPlan: null,
        pendingPlanAmount: null,
        pendingPlanPaymentIntentId: null,
        pendingPlanStartsAt: null,
        pendingPlanInvoiceItemId: null,
        stripeScheduleId: null,
        updatedAt: new Date().toISOString(),
      };

      await safeFirestoreSet(userId, syncPayload, true);
      subscriptionsMap.set(userId, {
        ...(subscriptionsMap.get(userId) || {}),
        ...syncPayload,
      } as any);

      // Isolated secondary promo detection/finalization — never compromises verified subscription activation
      try {
        let promoSession = session;
        let promoSub: Stripe.Subscription | null = expandedSub;
        if (typeof stripe.checkout?.sessions?.retrieve === "function") {
          try {
            const expandedPromoSession = await stripe.checkout.sessions.retrieve(rawSessionId, {
              expand: [
                "total_details.breakdown.discounts.discount.promotion_code",
                "subscription.items.data.price",
                "subscription.discounts",
              ],
            });
            promoSession = expandedPromoSession;
            if (
              expandedPromoSession.subscription &&
              typeof expandedPromoSession.subscription === "object"
            ) {
              promoSub = expandedPromoSession.subscription as Stripe.Subscription;
            }
          } catch {}
        }
        const promoCheck = await verifySingleUsePromoAppliedInCheckout(
          stripe,
          promoSession,
          promoSub
        );
        if (promoCheck.used && promoCheck.isMonthly && promoCheck.discountVerified) {
          await finalizePromoRedemption({
            code: SINGLE_USE_PROMO_CODE,
            userId,
            flow: "checkout",
            ownerId: session.metadata?.promoReservationOwnerId || null,
            checkoutSessionId: session.id,
            stripePromotionCodeId: promoCheck.promoCodeId,
            stripeCouponId: promoCheck.couponId,
            stripeCustomerId: customerId || null,
            stripeSubscriptionId: expandedSub.id,
          });
        } else if (normalizePromoCodeInput(promoSession.metadata?.promoCode) === SINGLE_USE_PROMO_CODE) {
          await releasePromoReservation(
            SINGLE_USE_PROMO_CODE,
            userId,
            promoSession.metadata?.promoReservationOwnerId || null,
            promoSession.id
          );
        }
      } catch (promoErr: any) {
        console.warn("Verify checkout promo finalization note:", promoErr?.message || promoErr);
      }

      // Isolated secondary next-charge preview — never blocks verified activation
      let nextCharge: { amount: number | null; uncertain: boolean } = {
        amount: getNextChargeAmount(syncedPlan, null, null, cancelAtPeriodEnd),
        uncertain: false,
      };
      try {
        let subForPreview: Stripe.Subscription = expandedSub;
        try {
          subForPreview = await stripe.subscriptions.retrieve(expandedSub.id, {
            expand: ["items.data.price", "discounts", "discounts.source.coupon"],
          });
        } catch {}
        nextCharge = await resolveNextChargeForActiveSubscription(
          stripe,
          subForPreview,
          syncedPlan,
          null,
          null,
          null,
          cancelAtPeriodEnd
        );
      } catch (previewErr: any) {
        console.warn("Verify checkout next charge preview note:", previewErr?.message || previewErr);
        nextCharge = {
          amount: getNextChargeAmount(syncedPlan, null, null, cancelAtPeriodEnd),
          uncertain: true,
        };
      }

      return res.json({
        verified: true,
        uid: userId,
        paymentStatus: session.payment_status,
        subscriptionStatus: syncedStatus,
        subscriptionPlan: syncedPlan,
        subscriptionPeriodStart: syncedPeriodStart,
        subscriptionPeriodEnd: syncedPeriodEnd,
        cancelAtPeriodEnd,
        nextChargeDate: getNextChargeDate(syncedPeriodEnd, null, cancelAtPeriodEnd, syncedStatus),
        nextChargeAmount: nextCharge.amount,
        nextChargeAmountUncertain: nextCharge.uncertain,
      });
    } catch (err: any) {
      if (err instanceof FirestoreUnavailableError) {
        return res.status(err.statusCode).json({
          verified: false,
          retryable: true,
          error: err.message,
        });
      }
      const statusCode = typeof err?.statusCode === "number" ? err.statusCode : null;
      const errType = typeof err?.type === "string" ? err.type : "";
      if (errType === "StripeInvalidRequestError" || statusCode === 400 || statusCode === 404) {
        console.warn("Errore richiesta verifica Checkout Session:", err?.message || err);
        return res.status(statusCode === 404 ? 404 : 400).json({
          verified: false,
          retryable: false,
          errorCode: "CHECKOUT_SESSION_INVALID",
          error: "Sessione di pagamento non valida o non trovata.",
        });
      }
      console.error("Errore verifica Checkout Session:", err?.message || err);
      return res.status(503).json({
        verified: false,
        retryable: true,
        error: "Verifica temporanea della sessione non riuscita.",
      });
    }
  }
);

/* =========================================================
   STRIPE WEBHOOK
   ========================================================= */

app.post("/api/webhook", async (req, res) => {
  const stripe = getStripe();
  if (!stripe) {
    console.error("Webhook Error: Stripe non è inizializzato sul server");
    return res.status(500).json({
      error: "Stripe non è inizializzato sul server.",
    });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error("Webhook Error: STRIPE_WEBHOOK_SECRET non configurato");
    return res.status(500).json({
      error: "Configurazione del server incompleta: STRIPE_WEBHOOK_SECRET mancante.",
    });
  }

  const signature = req.headers["stripe-signature"] as string;
  if (!signature || (typeof signature === "string" && !signature.trim())) {
    console.error("Webhook Error: Intestazione stripe-signature mancante");
    return res.status(400).json({
      error: "Intestazione stripe-signature mancante.",
    });
  }

  const payload: string | Buffer = (req as any).rawBody || req.body;
  if (!payload || (typeof payload !== "string" && !Buffer.isBuffer(payload))) {
    console.error("Webhook Error: Corpo raw della richiesta non disponibile per la verifica");
    return res.status(400).send(
      "Webhook Error: Impossibile verificare la firma Stripe. Corpo della richiesta raw mancante o non valido."
    );
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(
      payload,
      signature,
      webhookSecret
    );
  } catch (err: any) {
    console.error(
      `Webhook Signature Error: ${err.message}`
    );

    return res
      .status(400)
      .send(
        `Webhook Error: ${err.message}`
      );
  }

  let lock: StripeEventLockResult = {
    acquired: false,
    alreadyProcessed: false,
    inProgress: false,
    ownerId: null,
    acquiredFirestoreLock: false,
    attempt: 0,
  };
  try {
    // 1. Atomic lease + owner-fenced replay / race-safe deduplication protection
    lock = await acquireStripeEventLock(event);
    if (lock.alreadyProcessed) {
      return res.json({ received: true, duplicate: true });
    }
    if (!lock.acquired || lock.inProgress) {
      return res.status(409).json({
        received: false,
        inProgress: true,
        error: "Evento webhook già in elaborazione.",
      });
    }

    /* =====================================================
       CHECKOUT COMPLETED
       ===================================================== */

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;

      const refUserId = session.client_reference_id || undefined;
      const metaUserId = session.metadata?.userId || undefined;
      if (refUserId && metaUserId && refUserId !== metaUserId) {
        console.warn(
          `Webhook Security block: mismatch client_reference_id (${refUserId}) vs metadata.userId (${metaUserId}).`
        );
        await markStripeEventProcessed(event, lock, { securityBlocked: true });
        return res.json({ received: true });
      }

      const userId = refUserId || metaUserId;
      const plan = session.metadata?.plan;

      // Ignore legacy scheduled_plan_change one-time checkout if any old link completes
      if (session.metadata?.changeType === "scheduled_plan_change") {
        await markStripeEventProcessed(event, lock);
        return res.json({ received: true });
      }

      // Standard checkout flow
      if (userId) {
        const existing = await getSubscriptionData(userId);
        if (
          existing?.lastStripeEventCreated &&
          event.created < existing.lastStripeEventCreated
        ) {
          console.warn("Ignorato checkout.session.completed obsoleto:", event.id);
          await markStripeEventProcessed(event, lock, { staleSkipped: true });
          return res.json({ received: true, stale: true });
        }

        let normalPlan = plan || "monthly";

        const customerId =
          typeof session.customer === "string"
            ? session.customer
            : session.customer?.id;

        if (customerId) {
          const customerOwnership = await checkStripeCustomerOwnership(stripe, userId, customerId);
          if (customerOwnership.conflict) {
            console.warn(
              `Webhook Security block: checkout customer ${customerId} appartiene a un altro UID rispetto a ${userId}.`
            );
            await markStripeEventProcessed(event, lock, { securityBlocked: true });
            return res.json({ received: true });
          }
        }

        const subscriptionId =
          typeof session.subscription === "string"
            ? session.subscription
            : session.subscription?.id;

        if (normalPlan === "test") {
          await markStripeEventProcessed(event, lock);
          return res.json({ received: true });
        }

        const isPaymentSettled =
          session.payment_status === "paid" ||
          session.payment_status === "no_payment_required";

        let subscriptionStatus = isPaymentSettled
          ? (normalPlan === "trial" ? "trialing" : "active")
          : "incomplete";

        let periodStart: string | undefined;
        let periodEnd: string | undefined;
        let cancelAtPeriodEnd = false;

        if (subscriptionId) {
          try {
            const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
              expand: ["items.data.price"],
            });

            if (subscription.metadata?.userId && subscription.metadata.userId !== userId) {
              console.warn(
                `Webhook Security block: subscription ${subscriptionId} metadata.userId (${subscription.metadata.userId}) != checkout userId (${userId}).`
              );
              await markStripeEventProcessed(event, lock, { securityBlocked: true });
              return res.json({ received: true });
            }

            if (
              subscription.status === "trialing" ||
              subscription.status === "active" ||
              subscription.status === "past_due" ||
              subscription.status === "incomplete" ||
              subscription.status === "canceled" ||
              subscription.status === "unpaid"
            ) {
              subscriptionStatus = subscription.status;
            }

            const derivedFromSub = derivePlanFromSubscription(subscription);
            if (derivedFromSub) {
              normalPlan = derivedFromSub;
            }

            const periodStartTs = getSubscriptionPeriodStartTs(subscription);
            const periodEndTs = getSubscriptionPeriodEndTs(subscription);

            if (periodStartTs) {
              periodStart = new Date(periodStartTs * 1000).toISOString();
            }
            if (periodEndTs) {
              periodEnd = new Date(periodEndTs * 1000).toISOString();
            }
            cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);
          } catch (e: any) {
            console.warn("Subscription retrieve note:", e?.message || e);
          }
        }

        if (!periodStart && (subscriptionStatus === "active" || subscriptionStatus === "trialing")) {
          periodStart = new Date((event.created || Math.floor(Date.now() / 1000)) * 1000).toISOString();
        }

        if (!periodEnd && (subscriptionStatus === "active" || subscriptionStatus === "trialing")) {
          const periodDays =
            normalPlan === "trial"
              ? 7
              : normalPlan === "monthly"
                ? 30
                : normalPlan === "quarterly"
                  ? 90
                  : 365;

          periodEnd = new Date(Date.now() + periodDays * 86400000).toISOString();
        }

        const subInfo: Record<string, any> = {
          subscriptionStatus,
          subscriptionPlan: normalPlan,
          subscriptionPeriodStart: periodStart || null,
          subscriptionPeriodEnd: periodEnd || null,
          cancelAtPeriodEnd,
          stripeCustomerId: customerId || null,
          stripeSubscriptionId: subscriptionId || null,
          pendingPlan: null,
          pendingPlanAmount: null,
          pendingPlanPaymentIntentId: null,
          pendingPlanStartsAt: null,
          pendingPlanInvoiceItemId: null,
          stripeScheduleId: null,
          lastStripeEventCreated: event.created,
          updatedAt: new Date().toISOString(),
        };

        const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, subInfo);

        if (isPaymentSettled) {
          try {
            let expandedSessionForPromo = session;
            if (typeof stripe.checkout?.sessions?.retrieve === "function") {
              try {
                expandedSessionForPromo = await stripe.checkout.sessions.retrieve(session.id, {
                  expand: [
                    "total_details.breakdown.discounts.discount.promotion_code",
                    "subscription.items.data.price",
                    "subscription.discounts",
                  ],
                });
              } catch {}
            }
            const expandedSubForPromo =
              expandedSessionForPromo.subscription &&
              typeof expandedSessionForPromo.subscription === "object"
                ? (expandedSessionForPromo.subscription as Stripe.Subscription)
                : null;
            const promoCheck = await verifySingleUsePromoAppliedInCheckout(
              stripe,
              expandedSessionForPromo,
              expandedSubForPromo
            );
            if (promoCheck.used && promoCheck.isMonthly && promoCheck.discountVerified) {
              await finalizePromoRedemption({
                code: SINGLE_USE_PROMO_CODE,
                userId,
                flow: "checkout",
                ownerId: session.metadata?.promoReservationOwnerId || null,
                checkoutSessionId: session.id,
                stripePromotionCodeId: promoCheck.promoCodeId,
                stripeCouponId: promoCheck.couponId,
                stripeCustomerId: customerId || null,
                stripeSubscriptionId: subscriptionId || null,
              });
            } else if (normalizePromoCodeInput(session.metadata?.promoCode) === SINGLE_USE_PROMO_CODE) {
              await releasePromoReservation(
                SINGLE_USE_PROMO_CODE,
                userId,
                session.metadata?.promoReservationOwnerId || null,
                session.id
              );
            }
          } catch (promoErr: any) {
            console.warn("Webhook promo finalization note:", promoErr?.message || promoErr);
          }
        }

        return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
      }

      await markStripeEventProcessed(event, lock);
      return res.json({ received: true });
    }

    if (event.type === "checkout.session.expired") {
      const session = event.data.object as Stripe.Checkout.Session;
      const userId = session.client_reference_id || session.metadata?.userId;
      if (
        userId &&
        normalizePromoCodeInput(session.metadata?.promoCode) === SINGLE_USE_PROMO_CODE
      ) {
        await releasePromoReservation(
          SINGLE_USE_PROMO_CODE,
          userId,
          session.metadata?.promoReservationOwnerId || null,
          session.id
        );
      }
      await markStripeEventProcessed(event, lock);
      return res.json({ received: true });
    }

    /* =====================================================
       SUBSCRIPTION CREATED & UPDATED
       ===================================================== */

    if (
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.updated"
    ) {
      const subscription = event.data.object as Stripe.Subscription;

      const customerId =
        typeof subscription.customer === "string"
          ? subscription.customer
          : subscription.customer?.id;

      const subscriptionId = subscription.id;

      const userId = await resolveStrictUserIdForSubscription(
        subscription.metadata?.userId,
        customerId,
        stripe
      );

      if (!userId) {
        console.warn("Webhook subscription update senza userId valido/coerente:", subscriptionId);
        await markStripeEventProcessed(event, lock);
        return res.json({ received: true });
      }

      const existing = await getSubscriptionData(userId);
      if (
        existing?.lastStripeEventCreated &&
        event.created < existing.lastStripeEventCreated
      ) {
        console.warn("Ignorato evento Stripe obsoleto:", event.id);
        await markStripeEventProcessed(event, lock, { staleSkipped: true });
        return res.json({ received: true, stale: true });
      }

      const rawStatus = subscription.status;
      const status =
        rawStatus === "active" ||
        rawStatus === "trialing" ||
        rawStatus === "past_due" ||
        rawStatus === "incomplete" ||
        rawStatus === "unpaid"
          ? rawStatus
          : "canceled";

      if (status === "canceled") {
        const subCanceled: Record<string, any> = {
          subscriptionStatus: "canceled",
          subscriptionPlan: null,
          subscriptionPeriodStart: null,
          subscriptionPeriodEnd: null,
          cancelAtPeriodEnd: false,
          stripeSubscriptionId: null,
          pendingPlan: null,
          pendingPlanAmount: null,
          pendingPlanPaymentIntentId: null,
          pendingPlanStartsAt: null,
          pendingPlanInvoiceItemId: null,
          stripeScheduleId: null,
          lastStripeEventCreated: event.created,
          updatedAt: new Date().toISOString(),
        };
        const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, subCanceled);
        return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
      }

      const periodStartTs = getSubscriptionPeriodStartTs(subscription);
      const periodEndTs = getSubscriptionPeriodEndTs(subscription);

      const periodStart = periodStartTs
        ? new Date(periodStartTs * 1000).toISOString()
        : existing?.subscriptionPeriodStart || null;
      const periodEnd = periodEndTs
        ? new Date(periodEndTs * 1000).toISOString()
        : null;

      const cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);

      const derivedPlan = derivePlanFromSubscription(subscription);
      let planToStore = derivedPlan || existing?.subscriptionPlan || subscription.metadata?.plan;
      let pendingPlan: string | null | undefined = existing?.pendingPlan;
      const scheduleRef = (subscription as any).schedule;
      const attachedScheduleId =
        typeof scheduleRef === "string" ? scheduleRef : scheduleRef?.id || null;

      const subUpdate: Record<string, any> = {
        subscriptionStatus: status,
        subscriptionPeriodStart: periodStart,
        subscriptionPeriodEnd: periodEnd,
        cancelAtPeriodEnd,
        stripeCustomerId: customerId || null,
        stripeSubscriptionId: subscriptionId,
        lastStripeEventCreated: event.created,
        updatedAt: new Date().toISOString(),
      };

      if (
        existing?.pendingPlan &&
        derivedPlan === existing.pendingPlan &&
        (status === "active" || status === "trialing")
      ) {
        planToStore = existing.pendingPlan;
        pendingPlan = null;
        subUpdate.pendingPlan = null;
        subUpdate.pendingPlanAmount = null;
        subUpdate.pendingPlanPaymentIntentId = null;
        subUpdate.pendingPlanStartsAt = null;
        subUpdate.pendingPlanInvoiceItemId = null;
        subUpdate.stripeScheduleId = attachedScheduleId;
      } else if (
        existing?.pendingPlan &&
        derivedPlan === existing.pendingPlan &&
        (status === "past_due" || status === "incomplete" || status === "unpaid")
      ) {
        // Payment failed right when the scheduled transition occurred; keep pendingPlan info visible until invoice is paid
        planToStore = existing.subscriptionPlan || derivedPlan;
      }

      if (cancelAtPeriodEnd && existing?.pendingPlan) {
        await assertWebhookLockStillOwned(event.id, lock);
        await cancelPendingPlan(stripe, userId, existing, subscription, { skipFirestoreWrite: true });
        pendingPlan = null;
        subUpdate.pendingPlan = null;
        subUpdate.pendingPlanAmount = null;
        subUpdate.pendingPlanPaymentIntentId = null;
        subUpdate.pendingPlanStartsAt = null;
        subUpdate.pendingPlanInvoiceItemId = null;
        subUpdate.stripeScheduleId = null;
      }

      if (planToStore) {
        subUpdate.subscriptionPlan = planToStore;
      }

      if (pendingPlan !== undefined) {
        subUpdate.pendingPlan = pendingPlan || null;
      }

      const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, subUpdate);
      return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
    }

    /* =====================================================
       SUBSCRIPTION SCHEDULES
       ===================================================== */

    if (
      event.type === "subscription_schedule.created" ||
      event.type === "subscription_schedule.updated" ||
      event.type === "subscription_schedule.released" ||
      event.type === "subscription_schedule.canceled" ||
      event.type === "subscription_schedule.completed"
    ) {
      const schedule = event.data.object as Stripe.SubscriptionSchedule;
      const customerId =
        typeof schedule.customer === "string"
          ? schedule.customer
          : schedule.customer?.id;

      const userId = await resolveStrictUserIdForSubscription(
        schedule.metadata?.userId,
        customerId,
        stripe
      );

      if (!userId) {
        await markStripeEventProcessed(event, lock);
        return res.json({ received: true });
      }

      const existing = await getSubscriptionData(userId);
      if (
        existing?.lastStripeEventCreated &&
        event.created < existing.lastStripeEventCreated
      ) {
        console.warn("Ignorato evento subscription_schedule obsoleto:", event.id);
        await markStripeEventProcessed(event, lock, { staleSkipped: true });
        return res.json({ received: true, stale: true });
      }

      const linkedSubId =
        (typeof (schedule as any).released_subscription === "string"
          ? (schedule as any).released_subscription
          : (schedule as any).released_subscription?.id) ||
        (typeof schedule.subscription === "string"
          ? schedule.subscription
          : schedule.subscription?.id) ||
        existing?.stripeSubscriptionId;

      let liveSub: Stripe.Subscription | null = null;
      if (linkedSubId) {
        try {
          liveSub = await stripe.subscriptions.retrieve(linkedSubId, {
            expand: ["items.data.price", "discounts", "discounts.source.coupon"],
          });
        } catch {}
      }

      if (
        event.type === "subscription_schedule.released" ||
        event.type === "subscription_schedule.canceled" ||
        event.type === "subscription_schedule.completed" ||
        schedule.status === "released" ||
        schedule.status === "canceled" ||
        schedule.status === "completed"
      ) {
        const livePlan = liveSub
          ? derivePlanFromSubscription(liveSub) || existing?.subscriptionPlan
          : existing?.subscriptionPlan;
        const livePeriodStartTs = liveSub ? getSubscriptionPeriodStartTs(liveSub) : undefined;
        const livePeriodEndTs = liveSub ? getSubscriptionPeriodEndTs(liveSub) : undefined;
        const liveStatus = liveSub?.status;

        const scheduleClearUpdate: Record<string, any> = {
          ...(livePlan ? { subscriptionPlan: livePlan } : {}),
          ...(livePeriodStartTs
            ? { subscriptionPeriodStart: new Date(livePeriodStartTs * 1000).toISOString() }
            : {}),
          ...(livePeriodEndTs
            ? { subscriptionPeriodEnd: new Date(livePeriodEndTs * 1000).toISOString() }
            : {}),
          ...(liveStatus ? { subscriptionStatus: liveStatus } : {}),
          pendingPlan: null,
          pendingPlanAmount: null,
          pendingPlanPaymentIntentId: null,
          pendingPlanStartsAt: null,
          pendingPlanInvoiceItemId: null,
          stripeScheduleId: null,
          lastStripeEventCreated: event.created,
          updatedAt: new Date().toISOString(),
        };

        const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, scheduleClearUpdate);
        return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
      }

      // Active / updated schedule: check if a future phase exists beyond current_phase
      const currentPhase = schedule.current_phase;
      const nextPhase = currentPhase
        ? (schedule.phases || []).find((p) => p.start_date >= currentPhase.end_date)
        : undefined;

      if (nextPhase) {
        const nextPlanFromMeta = nextPhase.metadata?.plan;
        const nextPrice = nextPhase.items?.[0]?.price;
        let nextPlan: PaidPlan | undefined = isPaidPlan(nextPlanFromMeta)
          ? nextPlanFromMeta
          : undefined;
        if (!nextPlan && typeof nextPrice === "string") {
          try {
            const retrievedPrice = await stripe.prices.retrieve(nextPrice);
            nextPlan = derivePlanFromPrice(retrievedPrice);
          } catch {}
        } else if (!nextPlan && nextPrice && typeof nextPrice === "object") {
          nextPlan = derivePlanFromPrice(nextPrice as Stripe.Price);
        }

        if (nextPlan) {
          const startsAt = new Date(nextPhase.start_date * 1000).toISOString();
          const currentPlan = liveSub
            ? derivePlanFromSubscription(liveSub) || existing?.subscriptionPlan
            : existing?.subscriptionPlan;
          let computedPendingAmount: number | null = PLAN_CONFIG[nextPlan].amount;
          const rawNextDiscounts = Array.isArray((nextPhase as any).discounts)
            ? (nextPhase as any).discounts
            : [];
          if (rawNextDiscounts.length > 0 && liveSub) {
            const evaluated = await evaluateSchedulePhaseDiscounts(
              stripe,
              liveSub,
              rawNextDiscounts,
              nextPhase.start_date,
              { onceConsumed: false }
            );
            computedPendingAmount = computeDiscountedAmountFromCoupons(
              PLAN_CONFIG[nextPlan].amount,
              evaluated.activeCoupons,
              evaluated.uncertain
            ).amount;
          } else if (rawNextDiscounts.length > 0) {
            computedPendingAmount = null;
          }

          const scheduleActiveUpdate: Record<string, any> = {
            ...(currentPlan ? { subscriptionPlan: currentPlan } : {}),
            pendingPlan: nextPlan,
            pendingPlanAmount: computedPendingAmount,
            pendingPlanPaymentIntentId: null,
            pendingPlanStartsAt: startsAt,
            pendingPlanInvoiceItemId: null,
            stripeScheduleId: schedule.id,
            lastStripeEventCreated: event.created,
            updatedAt: new Date().toISOString(),
          };
          const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, scheduleActiveUpdate);
          return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
        }
      } else if (liveSub) {
        // Schedule has entered its final phase
        const livePlan = derivePlanFromSubscription(liveSub);
        if (
          livePlan &&
          existing?.pendingPlan === livePlan &&
          (liveSub.status === "active" || liveSub.status === "trialing")
        ) {
          const livePeriodStartTs = getSubscriptionPeriodStartTs(liveSub);
          const livePeriodEndTs = getSubscriptionPeriodEndTs(liveSub);
          const transitionUpdate: Record<string, any> = {
            subscriptionStatus: liveSub.status,
            subscriptionPlan: livePlan,
            ...(livePeriodStartTs
              ? { subscriptionPeriodStart: new Date(livePeriodStartTs * 1000).toISOString() }
              : {}),
            ...(livePeriodEndTs
              ? { subscriptionPeriodEnd: new Date(livePeriodEndTs * 1000).toISOString() }
              : {}),
            pendingPlan: null,
            pendingPlanAmount: null,
            pendingPlanPaymentIntentId: null,
            pendingPlanStartsAt: null,
            pendingPlanInvoiceItemId: null,
            stripeScheduleId: schedule.id,
            lastStripeEventCreated: event.created,
            updatedAt: new Date().toISOString(),
          };
          const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, transitionUpdate);
          return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
        }
      }

      await markStripeEventProcessed(event, lock);
      return res.json({ received: true });
    }

    /* =====================================================
       SUBSCRIPTION DELETED
       ===================================================== */

    if (event.type === "customer.subscription.deleted") {
      const subscription = event.data.object as Stripe.Subscription;

      const customerId =
        typeof subscription.customer === "string"
          ? subscription.customer
          : subscription.customer?.id;

      const userId = await resolveStrictUserIdForSubscription(
        subscription.metadata?.userId,
        customerId,
        stripe
      );

      if (!userId) {
        await markStripeEventProcessed(event, lock);
        return res.json({ received: true });
      }

      const existing = await getSubscriptionData(userId);
      if (
        existing?.lastStripeEventCreated &&
        event.created < existing.lastStripeEventCreated
      ) {
        await markStripeEventProcessed(event, lock, { staleSkipped: true });
        return res.json({ received: true, stale: true });
      }

      if (existing?.pendingPlan || existing?.stripeScheduleId) {
        await assertWebhookLockStillOwned(event.id, lock);
        await cancelPendingPlan(stripe, userId, existing, undefined, { skipFirestoreWrite: true });
      }

      const subDelete = {
        subscriptionStatus: "canceled",
        subscriptionPlan: null,
        subscriptionPeriodStart: null,
        subscriptionPeriodEnd: null,
        cancelAtPeriodEnd: false,
        stripeSubscriptionId: null,
        pendingPlan: null,
        pendingPlanAmount: null,
        pendingPlanPaymentIntentId: null,
        pendingPlanStartsAt: null,
        pendingPlanInvoiceItemId: null,
        stripeScheduleId: null,
        lastStripeEventCreated: event.created,
        updatedAt: new Date().toISOString(),
      };

      const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, subDelete);
      return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
    }

    /* =====================================================
       INVOICE PAID / PAYMENT SUCCEEDED & FAILED
       ===================================================== */

    if (
      event.type === "invoice.paid" ||
      event.type === "invoice.payment_succeeded" ||
      event.type === "invoice.payment_failed"
    ) {
      const invoice = event.data.object as Stripe.Invoice;
      const customerId =
        typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;
      const invoiceSub = (invoice as any).subscription;
      const subscriptionId =
        typeof invoiceSub === "string" ? invoiceSub : invoiceSub?.id;

      let retrievedSubscription: Stripe.Subscription | null = null;
      if (subscriptionId) {
        try {
          retrievedSubscription = await stripe.subscriptions.retrieve(subscriptionId, {
            expand: ["items.data.price"],
          });
        } catch (subErr: any) {
          console.warn("Invoice subscription retrieve note:", subErr?.message || subErr);
        }
      }

      const invoiceMetaUserId =
        retrievedSubscription?.metadata?.userId ||
        (invoice as any).subscription_details?.metadata?.userId ||
        (invoice as any).parent?.subscription_details?.metadata?.userId;

      const userId = await resolveStrictUserIdForSubscription(
        invoiceMetaUserId,
        customerId,
        stripe
      );

      if (!userId) {
        console.warn("Webhook invoice senza userId valido/coerente:", subscriptionId || invoice.id);
        await markStripeEventProcessed(event, lock);
        return res.json({ received: true });
      }

      if (
        retrievedSubscription?.metadata?.userId &&
        retrievedSubscription.metadata.userId !== userId
      ) {
        console.warn(
          `Webhook Security block: invoice subscription ${subscriptionId} appartiene a ${retrievedSubscription.metadata.userId}, non a ${userId}.`
        );
        await markStripeEventProcessed(event, lock, { securityBlocked: true });
        return res.json({ received: true });
      }

      const existing = await getSubscriptionData(userId);
      if (
        existing?.lastStripeEventCreated &&
        event.created < existing.lastStripeEventCreated
      ) {
        await markStripeEventProcessed(event, lock, { staleSkipped: true });
        return res.json({ received: true, stale: true });
      }

      if (event.type === "invoice.payment_failed") {
        const failedUpdate = {
          subscriptionStatus: "past_due",
          lastStripeEventCreated: event.created,
          updatedAt: new Date().toISOString(),
        };
        const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, failedUpdate);
        return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
      }

      if (retrievedSubscription) {
        const subscription = retrievedSubscription;

        const periodStartTs = getSubscriptionPeriodStartTs(subscription);
        const periodEndTs = getSubscriptionPeriodEndTs(subscription);
        const periodStart = periodStartTs
          ? new Date(periodStartTs * 1000).toISOString()
          : existing?.subscriptionPeriodStart || null;
        const periodEnd = periodEndTs
          ? new Date(periodEndTs * 1000).toISOString()
          : existing?.subscriptionPeriodEnd || null;

        const livePlan = derivePlanFromSubscription(subscription);
        const scheduleRef = (subscription as any).schedule;
        const attachedScheduleId =
          typeof scheduleRef === "string" ? scheduleRef : scheduleRef?.id || null;

        const paidUpdate: Record<string, any> = {
          subscriptionStatus: subscription.status === "trialing" ? "trialing" : "active",
          subscriptionPeriodStart: periodStart,
          subscriptionPeriodEnd: periodEnd,
          cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
          stripeCustomerId: customerId || null,
          stripeSubscriptionId: subscriptionId,
          lastStripeEventCreated: event.created,
          updatedAt: new Date().toISOString(),
        };

        if (livePlan) {
          paidUpdate.subscriptionPlan = livePlan;
        }

        if (existing?.pendingPlan && livePlan === existing.pendingPlan) {
          paidUpdate.pendingPlan = null;
          paidUpdate.pendingPlanAmount = null;
          paidUpdate.pendingPlanPaymentIntentId = null;
          paidUpdate.pendingPlanStartsAt = null;
          paidUpdate.pendingPlanInvoiceItemId = null;
          paidUpdate.stripeScheduleId = attachedScheduleId;
        } else if (!attachedScheduleId && existing?.stripeScheduleId) {
          paidUpdate.stripeScheduleId = null;
        }

        const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, paidUpdate);
        return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
      }

      await markStripeEventProcessed(event, lock);
      return res.json({ received: true });
    }

    /* =====================================================
       CHARGE REFUNDED
       ===================================================== */

    if (event.type === "charge.refunded") {
      const charge = event.data.object as Stripe.Charge;
      const customerId =
        typeof charge.customer === "string" ? charge.customer : charge.customer?.id;
      const paymentIntentId =
        typeof charge.payment_intent === "string"
          ? charge.payment_intent
          : charge.payment_intent?.id;

      const userId = await findUserIdByStripeCustomerId(customerId, stripe);
      if (userId) {
        const existing = await getSubscriptionData(userId);
        if (
          existing?.lastStripeEventCreated &&
          event.created < existing.lastStripeEventCreated
        ) {
          await markStripeEventProcessed(event, lock, { staleSkipped: true });
          return res.json({ received: true, stale: true });
        }

        if (
          existing?.pendingPlanPaymentIntentId &&
          paymentIntentId &&
          existing.pendingPlanPaymentIntentId === paymentIntentId
        ) {
          await assertWebhookLockStillOwned(event.id, lock);
          await cancelPendingPlan(
            stripe,
            userId,
            {
              ...existing,
              pendingPlanPaymentIntentId: null,
            },
            undefined,
            { skipFirestoreWrite: true }
          );
          const clearRefundUpdate = {
            pendingPlan: null,
            pendingPlanAmount: null,
            pendingPlanPaymentIntentId: null,
            pendingPlanStartsAt: null,
            pendingPlanInvoiceItemId: null,
            stripeScheduleId: null,
            lastStripeEventCreated: event.created,
            updatedAt: new Date().toISOString(),
          };
          const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, clearRefundUpdate);
          return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
        } else if (charge.refunded && existing?.stripeSubscriptionId) {
          try {
            const subscription = await stripe.subscriptions.retrieve(existing.stripeSubscriptionId);
            const refundUpdate = {
              subscriptionStatus:
                subscription.status === "active" || subscription.status === "trialing"
                  ? subscription.status
                  : "canceled",
              lastStripeEventCreated: event.created,
              updatedAt: new Date().toISOString(),
            };
            const commitRes = await commitWebhookUserUpdateAndMarkProcessed(userId, event, lock, refundUpdate);
            return res.json(commitRes.stale ? { received: true, stale: true } : { received: true });
          } catch {}
        }
      }

      await markStripeEventProcessed(event, lock);
      return res.json({ received: true });
    }

    /* =====================================================
       ALTRI EVENTI
       ===================================================== */

    await markStripeEventProcessed(event, lock);
    return res.json({ received: true });
  } catch (err: any) {
    if (err instanceof WebhookLockLostError) {
      console.warn("Webhook lock lost during execution:", err.message);
      return res.status(409).json({
        error: err.message,
        lockLost: true,
      });
    }

    await releaseStripeEventLockOnError(event.id, lock);

    if (err instanceof FirestoreUnavailableError) {
      console.error("Webhook Firestore error:", err.message);
      return res.status(err.statusCode).json({
        error: err.message,
      });
    }

    console.error(
      "Errore elaborazione webhook Stripe:",
      err?.message || err
    );

    return res.status(500).json({
      error: "Errore interno durante elaborazione webhook",
    });
  }
});

/* =========================================================
   SUBSCRIPTION STATUS & COACH AUTHORIZATION
   ========================================================= */

app.get(
  "/api/auth/verify-coach",
  verifySameOriginOnApi,
  requireAuth,
  (req: AuthenticatedRequest, res) => {
    const isCoach = isAuthorizedCoach(req.user?.email, req.user?.emailVerified);
    if (!isCoach) {
      return res.json({
        isCoach: false,
        role: "student",
        email: req.user?.email || null,
      });
    }

    return res.json({
      isCoach: true,
      role: "coach",
      email: req.user?.email,
      uid: req.user?.uid,
      permissions: {
        unlimitedAccess: true,
        manageExercises: true,
        manageDemoAudios: true,
        manageRoutines: true,
        bypassSubscription: true,
      },
    });
  }
);

app.get(
  "/api/subscription-status",
  verifySameOriginOnApi,
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    try {
      const userId = req.user?.uid;
      const userEmail = req.user?.email;

      if (!userId) {
        return res.status(401).json({
          error: "Utente non autenticato",
        });
      }

      // Check if user is the cryptographically verified authorized Coach
      if (isAuthorizedCoach(userEmail, req.user?.emailVerified)) {
        return res.json({
          subscriptionStatus: "active",
          isPremium: true,
          role: "coach",
          isCoach: true,
          subscriptionPlan: "coach_unlimited",
          subscriptionPeriodEnd: "2099-12-31T23:59:59.000Z",
          cancelAtPeriodEnd: false,
          pendingPlan: null,
          pendingPlanAmount: null,
          pendingPlanStartsAt: null,
          nextChargeDate: null,
          nextChargeAmount: null,
          laptGlutenFreeRedeemed: false,
          laptGlutenFreePendingCheckout: false,
          email: userEmail,
        });
      }

      // Normal student verification (ignores any client query/body userId)
      let data = await getSubscriptionData(userId);
      let status = data?.subscriptionStatus || "inactive";

      // Check Stripe state whenever active subscription exists (to verify discounts, expiration, and pending schedules)
      const periodEndMs = data?.subscriptionPeriodEnd
        ? new Date(data.subscriptionPeriodEnd).getTime()
        : null;
      const isExpiredLocally = Boolean(
        periodEndMs && !Number.isNaN(periodEndMs) && periodEndMs < Date.now()
      );
      const pendingStartsMs = data?.pendingPlanStartsAt
        ? new Date(data.pendingPlanStartsAt).getTime()
        : null;
      const isPendingStartsPassed = Boolean(
        pendingStartsMs && !Number.isNaN(pendingStartsMs) && pendingStartsMs <= Date.now()
      );

      let verifiedLiveSub: Stripe.Subscription | null = null;
      let verifiedLiveSchedule: Stripe.SubscriptionSchedule | null = null;
      let stripeLookupFailed = false;

      if (
        data?.stripeSubscriptionId &&
        (status === "active" ||
          status === "trialing" ||
          !data?.subscriptionPeriodStart ||
          isExpiredLocally ||
          isPendingStartsPassed ||
          status === "past_due" ||
          status === "incomplete" ||
          Boolean(data?.pendingPlan))
      ) {
        const stripe = getStripe();
        if (stripe) {
          try {
            const liveSub = await stripe.subscriptions.retrieve(data.stripeSubscriptionId, {
              expand: ["items.data.price", "discounts", "discounts.source.coupon"],
            });
            verifiedLiveSub = liveSub;
            const liveStartTs = getSubscriptionPeriodStartTs(liveSub);
            const liveEndTs = getSubscriptionPeriodEndTs(liveSub);
            const liveStartIso = liveStartTs
              ? new Date(liveStartTs * 1000).toISOString()
              : data.subscriptionPeriodStart;
            const liveEndIso = liveEndTs
              ? new Date(liveEndTs * 1000).toISOString()
              : data.subscriptionPeriodEnd;
            const liveStatus =
              liveSub.status === "active" ||
              liveSub.status === "trialing" ||
              liveSub.status === "past_due" ||
              liveSub.status === "incomplete" ||
              liveSub.status === "unpaid"
                ? liveSub.status
                : "canceled";

            const livePlan = derivePlanFromSubscription(liveSub) || data.subscriptionPlan;
            const scheduleRef = (liveSub as any).schedule;
            const liveScheduleId =
              typeof scheduleRef === "string" ? scheduleRef : scheduleRef?.id || null;

            const synced: Record<string, any> = liveStatus === "canceled"
              ? {
                  subscriptionStatus: "canceled",
                  subscriptionPlan: null,
                  subscriptionPeriodStart: null,
                  subscriptionPeriodEnd: null,
                  cancelAtPeriodEnd: false,
                  stripeSubscriptionId: null,
                  pendingPlan: null,
                  pendingPlanAmount: null,
                  pendingPlanStartsAt: null,
                  pendingPlanPaymentIntentId: null,
                  pendingPlanInvoiceItemId: null,
                  stripeScheduleId: null,
                  updatedAt: new Date().toISOString(),
                }
              : {
                  subscriptionStatus: liveStatus,
                  subscriptionPeriodStart: liveStartIso || null,
                  subscriptionPeriodEnd: liveEndIso || null,
                  cancelAtPeriodEnd: Boolean(liveSub.cancel_at_period_end),
                  updatedAt: new Date().toISOString(),
                };

            if (liveStatus !== "canceled" && liveScheduleId) {
              try {
                const liveSchedule = await stripe.subscriptionSchedules.retrieve(liveScheduleId);
                verifiedLiveSchedule = liveSchedule;
                const curPhase = liveSchedule.current_phase;
                const nextPhase = curPhase
                  ? (liveSchedule.phases || []).find((p) => p.start_date >= curPhase.end_date)
                  : undefined;

                if (
                  (liveSchedule.status === "active" || liveSchedule.status === "not_started") &&
                  nextPhase
                ) {
                  let nextPlan: PaidPlan | undefined = isPaidPlan(nextPhase.metadata?.plan)
                    ? nextPhase.metadata?.plan
                    : undefined;
                  const nextPrice = nextPhase.items?.[0]?.price;
                  if (!nextPlan && typeof nextPrice === "string") {
                    const p = await stripe.prices.retrieve(nextPrice);
                    nextPlan = derivePlanFromPrice(p);
                  } else if (!nextPlan && nextPrice && typeof nextPrice === "object") {
                    nextPlan = derivePlanFromPrice(nextPrice as Stripe.Price);
                  }
                  if (nextPlan) {
                    const rawNextDiscounts = Array.isArray((nextPhase as any).discounts)
                      ? (nextPhase as any).discounts
                      : [];
                    let computedPendingAmount: number | null = PLAN_CONFIG[nextPlan].amount;
                    if (rawNextDiscounts.length > 0) {
                      const evaluated = await evaluateSchedulePhaseDiscounts(
                        stripe,
                        liveSub,
                        rawNextDiscounts,
                        nextPhase.start_date,
                        { onceConsumed: false }
                      );
                      computedPendingAmount = computeDiscountedAmountFromCoupons(
                        PLAN_CONFIG[nextPlan].amount,
                        evaluated.activeCoupons,
                        evaluated.uncertain
                      ).amount;
                    }
                    if (livePlan) synced.subscriptionPlan = livePlan;
                    synced.pendingPlan = nextPlan;
                    synced.pendingPlanAmount = computedPendingAmount;
                    synced.pendingPlanStartsAt = new Date(nextPhase.start_date * 1000).toISOString();
                    synced.stripeScheduleId = liveSchedule.id;
                  }
                } else {
                  if (livePlan && (liveStatus === "active" || liveStatus === "trialing")) {
                    synced.subscriptionPlan = livePlan;
                    synced.pendingPlan = null;
                    synced.pendingPlanAmount = null;
                    synced.pendingPlanStartsAt = null;
                    synced.pendingPlanPaymentIntentId = null;
                    synced.pendingPlanInvoiceItemId = null;
                  }
                  synced.stripeScheduleId =
                    liveSchedule.status === "active" ? liveSchedule.id : null;
                }
              } catch {}
            } else if (liveStatus !== "canceled") {
              if (livePlan && (liveStatus === "active" || liveStatus === "trialing")) {
                synced.subscriptionPlan = livePlan;
              }
              if (
                (data.pendingPlan || data.stripeScheduleId) &&
                (liveStatus === "active" || liveStatus === "trialing")
              ) {
                synced.pendingPlan = null;
                synced.pendingPlanAmount = null;
                synced.pendingPlanStartsAt = null;
                synced.pendingPlanPaymentIntentId = null;
                synced.pendingPlanInvoiceItemId = null;
                synced.stripeScheduleId = null;
              }
            }

            data = { ...data, ...synced } as any;
            await safeFirestoreSet(userId, synced, true);
            subscriptionsMap.set(userId, data!);
            status = liveStatus;
          } catch (syncErr) {
            if (syncErr instanceof FirestoreUnavailableError) {
              throw syncErr;
            }
            stripeLookupFailed = true;
            console.warn("Live Stripe sync check note:", (syncErr as any)?.message || syncErr);
          }
        }
      }

      const finalPeriodEndMs = data?.subscriptionPeriodEnd
        ? new Date(data.subscriptionPeriodEnd).getTime()
        : null;
      const isNotExpired =
        !finalPeriodEndMs || Number.isNaN(finalPeriodEndMs) || finalPeriodEndMs >= Date.now();

      const isPremium =
        (status === "active" || status === "trialing") && isNotExpired;

      const effectiveStatus = isPremium
        ? status
        : status === "active" || status === "trialing"
          ? "expired"
          : status;

      const cancelAtPeriodEnd = Boolean(data?.cancelAtPeriodEnd);
      const pendingPlan = isPremium ? (data?.pendingPlan || null) : null;
      const pendingPlanAmount =
        pendingPlan && typeof data?.pendingPlanAmount === "number"
          ? data.pendingPlanAmount
          : null;
      const pendingPlanStartsAt = pendingPlan ? (data?.pendingPlanStartsAt || null) : null;

      let nextChargeAmount: number | null = null;
      let nextChargeAmountUncertain = false;

      if (isPremium) {
        if (cancelAtPeriodEnd) {
          nextChargeAmount = 0;
          nextChargeAmountUncertain = false;
        } else if (verifiedLiveSub && getStripe()) {
          const resolved = await resolveNextChargeForActiveSubscription(
            getStripe()!,
            verifiedLiveSub,
            data?.subscriptionPlan,
            pendingPlan,
            pendingPlanAmount,
            verifiedLiveSchedule,
            cancelAtPeriodEnd
          );
          nextChargeAmount = resolved.amount;
          nextChargeAmountUncertain = resolved.uncertain;
        } else if (stripeLookupFailed) {
          nextChargeAmount = null;
          nextChargeAmountUncertain = true;
        } else if (pendingPlan) {
          if (typeof pendingPlanAmount === "number") {
            nextChargeAmount = pendingPlanAmount;
            nextChargeAmountUncertain = false;
          } else {
            nextChargeAmount = null;
            nextChargeAmountUncertain = true;
          }
        } else {
          nextChargeAmount = getNextChargeAmount(
            data?.subscriptionPlan,
            pendingPlan,
            pendingPlanAmount,
            cancelAtPeriodEnd
          );
          nextChargeAmountUncertain = nextChargeAmount === null;
        }
      }

      const nextChargeDate = isPremium
        ? getNextChargeDate(
            data?.subscriptionPeriodEnd,
            pendingPlanStartsAt,
            cancelAtPeriodEnd,
            effectiveStatus
          )
        : null;

      const laptPromoState = await getPromoRedemptionState(SINGLE_USE_PROMO_CODE, userId);
      const laptGlutenFreeRedeemed = laptPromoState.status === "redeemed";
      const laptGlutenFreePendingCheckout =
        laptPromoState.status === "reserving" &&
        laptPromoState.flow === "checkout" &&
        laptPromoState.leaseExpiresAtMs > Date.now();

      let hasActiveDiscount = false;
      let activeDiscountCouponId: string | null = null;
      if (isPremium && !cancelAtPeriodEnd && verifiedLiveSub && getStripe()) {
        const stripeClient = getStripe()!;
        const rawSubDiscounts = [
          ...(Array.isArray((verifiedLiveSub as any).discounts) ? (verifiedLiveSub as any).discounts : []),
          ...((verifiedLiveSub as any).discount ? [(verifiedLiveSub as any).discount] : []),
        ].filter(Boolean);

        if (rawSubDiscounts.length > 0) {
          const nextBillingTs =
            getSubscriptionPeriodEndTs(verifiedLiveSub) || Math.floor(Date.now() / 1000) + 1;
          const currentPeriodStartTs = getSubscriptionPeriodStartTs(verifiedLiveSub);
          const subDiscountById = buildSubscriptionDiscountMap(verifiedLiveSub);

          for (const rawDiscount of rawSubDiscounts) {
            try {
              const info = await resolveDiscountDetails(stripeClient, rawDiscount, subDiscountById);
              if (!info?.coupon) continue;
              const onceAddedMidCycle =
                Boolean(verifiedLiveSub.latest_invoice) &&
                typeof info.startTs === "number" &&
                typeof currentPeriodStartTs === "number" &&
                info.startTs > currentPeriodStartTs + 5;
              const decision = isDiscountActiveForPhaseAt(info, nextBillingTs, {
                onceConsumed: Boolean(verifiedLiveSub.latest_invoice) && !onceAddedMidCycle,
              });
              if (decision === "include") {
                hasActiveDiscount = true;
                activeDiscountCouponId = info.coupon.id || info.couponId || null;
                break;
              }
            } catch {}
          }
        }
      }

      return res.json({
        subscriptionStatus: effectiveStatus,
        subscriptionPlan: effectiveStatus === "canceled" ? null : (data?.subscriptionPlan || null),
        subscriptionPeriodStart: effectiveStatus === "canceled" ? null : (data?.subscriptionPeriodStart || null),
        subscriptionPeriodEnd: effectiveStatus === "canceled" ? null : (data?.subscriptionPeriodEnd || null),
        cancelAtPeriodEnd: effectiveStatus === "canceled" ? false : cancelAtPeriodEnd,
        pendingPlan,
        pendingPlanAmount,
        pendingPlanStartsAt,
        nextChargeDate,
        nextChargeAmount,
        nextChargeAmountUncertain,
        hasActiveDiscount,
        activeDiscountCouponId,
        laptGlutenFreeRedeemed,
        laptGlutenFreePendingCheckout,
        isPremium,
        stripeVerified: Boolean(verifiedLiveSub),
        role: "student",
        isCoach: false,
      });
    } catch (err: any) {
      if (err instanceof FirestoreUnavailableError) {
        return res.status(err.statusCode).json({
          error: err.message,
        });
      }

      console.error(
        "Subscription status error:",
        err?.message || err
      );

      // Fail-closed: never pretend 200 OK when verification fails
      return res.status(500).json({
        error: "Impossibile verificare lo stato dell'abbonamento.",
      });
    }
  }
);

/* =========================================================
   DEMO AUDIO FOR EXERCISES
   ========================================================= */

const DEMO_AUDIO_DIR = path.resolve(process.cwd(), "public", "audio", "demos");
const DEMO_MANIFEST_PATH = path.resolve(DEMO_AUDIO_DIR, "manifest.json");

function resolveSafeDemoPath(filename: string): string | null {
  const base = path.basename(filename);
  if (!base || base !== filename || base.includes("..")) {
    return null;
  }
  const resolved = path.resolve(DEMO_AUDIO_DIR, base);
  if (!resolved.startsWith(DEMO_AUDIO_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

function ensureDemoDirExists() {
  if (!fs.existsSync(DEMO_AUDIO_DIR)) {
    fs.mkdirSync(DEMO_AUDIO_DIR, { recursive: true });
  }
}

function readDemoManifest(): Record<string, { url: string; filename: string; updatedAt: number }> {
  ensureDemoDirExists();
  let manifest: Record<string, { url: string; filename: string; updatedAt: number }> = {};
  let hadInvalidEntries = false;

  if (fs.existsSync(DEMO_MANIFEST_PATH)) {
    try {
      const raw = fs.readFileSync(DEMO_MANIFEST_PATH, "utf-8");
      const parsed = JSON.parse(raw);
      for (const [key, item] of Object.entries(parsed)) {
        if (item && typeof item === "object" && typeof (item as any).filename === "string") {
          const filePath = resolveSafeDemoPath((item as any).filename);
          if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).size > 100) {
            manifest[key] = item as any;
          } else {
            hadInvalidEntries = true;
          }
        }
      }
    } catch {
      manifest = {};
    }
  }

  // Scan DEMO_AUDIO_DIR to auto-discover any audio files present on disk
  try {
    const files = fs.readdirSync(DEMO_AUDIO_DIR);
    for (const file of files) {
      if (file.endsWith(".mp3") || file.endsWith(".webm") || file.endsWith(".wav") || file.endsWith(".ogg") || file.endsWith(".m4a")) {
        const id = file.replace(/\.[^/.]+$/, "");
        if (!manifest[id]) {
          manifest[id] = {
            url: `/audio/demos/${file}`,
            filename: file,
            updatedAt: Date.now(),
          };
        }
      }
    }
  } catch {}

  // Explicit Voce Mista / Warm-up alias links to confirmed disk files
  if (manifest["vocalizzo_mam_fissa"]) {
    manifest["mix_mam_fissa"] = manifest["vocalizzo_mam_fissa"];
    manifest["mix_mam_fissa__fixed_5_notes"] = manifest["vocalizzo_mam_fissa"];
  }
  if (manifest["vocalizzo_mee_151__gliss_1_5_1"]) {
    manifest["vocalizzo_mee_151"] = manifest["vocalizzo_mee_151__gliss_1_5_1"];
    manifest["mix_mee_gliss_151"] = manifest["vocalizzo_mee_151__gliss_1_5_1"];
    manifest["mix_mee_gliss_151__gliss_1_5_1"] = manifest["vocalizzo_mee_151__gliss_1_5_1"];
  }
  if (manifest["lip_thrill_warmup"]) {
    manifest["sovt_lip_trill"] = manifest["lip_thrill_warmup"];
  }
  if (manifest["lip_thrill_warmup__five_notes"]) {
    manifest["sovt_lip_trill__five_notes"] = manifest["lip_thrill_warmup__five_notes"];
  }

  if (hadInvalidEntries) {
    try {
      fs.writeFileSync(DEMO_MANIFEST_PATH, JSON.stringify(manifest, null, 2), "utf-8");
    } catch {}
  }

  return manifest;
}

function writeDemoManifest(data: Record<string, { url: string; filename: string; updatedAt: number }>) {
  ensureDemoDirExists();
  fs.writeFileSync(DEMO_MANIFEST_PATH, JSON.stringify(data, null, 2), "utf-8");
}

// Public: Get all registered demo audios
app.get("/api/demo-audio-manifest", (_req, res) => {
  const manifest = readDemoManifest();
  res.json({ demos: manifest });
});

// Admin/Coach: Save an audio demo directly to public/audio/demos
app.post("/api/admin/save-demo-audio", verifySameOriginOnApi, apiSensitiveLimiter, requireCoachAuth, (req: AuthenticatedRequest, res) => {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return res.status(400).json({ error: "Corpo della richiesta non valido." });
  }

  const { exerciseId, base64Data, extension = "webm" } = req.body;

  if (typeof exerciseId !== "string" || !ALLOWED_EXERCISE_ID_REGEX.test(exerciseId.trim())) {
    return res.status(400).json({ error: "Identificativo esercizio non valido." });
  }

  if (typeof extension !== "string" || !ALLOWED_AUDIO_EXTENSIONS.has(extension.trim().toLowerCase())) {
    return res.status(400).json({ error: "Estensione file audio non supportata." });
  }

  if (typeof base64Data !== "string" || !base64Data.trim()) {
    return res.status(400).json({ error: "Dati audio mancanti o non validi." });
  }

  if (base64Data.startsWith("data:") && !/^data:(audio\/[a-zA-Z0-9.+-]+|application\/octet-stream)(;[^,]*)?,/.test(base64Data)) {
    return res.status(400).json({ error: "Formato dati audio non valido." });
  }

  try {
    ensureDemoDirExists();

    const cleanBase64 = base64Data.includes(",") ? base64Data.split(",")[1] : base64Data;
    const buffer = Buffer.from(cleanBase64.trim(), "base64");

    if (buffer.length < 100 || buffer.length > MAX_DEMO_AUDIO_BYTES) {
      return res.status(400).json({ error: "Dimensione file audio non valida (consentito fino a 10 MB)." });
    }

    const safeId = exerciseId.trim();
    const safeExt = extension.trim().toLowerCase();

    const rawFilename = `${safeId}_raw.${safeExt}`;
    const rawFilePath = resolveSafeDemoPath(rawFilename);
    const mp3Filename = `${safeId}.mp3`;
    const mp3FilePath = resolveSafeDemoPath(mp3Filename);

    if (!rawFilePath || !mp3FilePath) {
      return res.status(400).json({ error: "Percorso file non consentito." });
    }

    fs.writeFileSync(rawFilePath, buffer);

    let finalFilename = `${safeId}.${safeExt}`;
    let isMp3Converted = false;

    // Transcode safely without shell interpolation (prevents command injection)
    try {
      execFileSync(
        "ffmpeg",
        ["-y", "-i", rawFilePath, "-c:a", "libmp3lame", "-b:a", "128k", mp3FilePath],
        {
          stdio: "ignore",
          timeout: 15000,
          shell: false,
        }
      );

      if (fs.existsSync(mp3FilePath) && fs.statSync(mp3FilePath).size > 100) {
        finalFilename = mp3Filename;
        isMp3Converted = true;
        try {
          fs.unlinkSync(rawFilePath);
        } catch {}
      }
    } catch (ffmpegErr) {
      console.warn("FFmpeg conversion fallback to original file format:", ffmpegErr);
      const fallbackPath = resolveSafeDemoPath(finalFilename);
      if (fallbackPath) {
        fs.renameSync(rawFilePath, fallbackPath);
      }
    }

    const manifest = readDemoManifest();
    const publicUrl = `/audio/demos/${finalFilename}`;
    manifest[safeId] = {
      url: publicUrl,
      filename: finalFilename,
      updatedAt: Date.now(),
    };

    writeDemoManifest(manifest);

    try {
      const distAudioDir = path.resolve(process.cwd(), "dist", "audio", "demos");
      if (fs.existsSync(path.resolve(process.cwd(), "dist"))) {
        if (!fs.existsSync(distAudioDir)) {
          fs.mkdirSync(distAudioDir, { recursive: true });
        }
        const srcFile = resolveSafeDemoPath(finalFilename);
        const dstFile = path.resolve(distAudioDir, finalFilename);
        if (srcFile && dstFile.startsWith(distAudioDir + path.sep) && fs.existsSync(srcFile)) {
          fs.copyFileSync(srcFile, dstFile);
        }
        fs.writeFileSync(path.resolve(distAudioDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
      }
    } catch {}

    return res.json({
      success: true,
      url: publicUrl,
      exerciseId: safeId,
      size: isMp3Converted ? fs.statSync(mp3FilePath).size : buffer.length,
      format: isMp3Converted ? "mp3" : safeExt,
    });
  } catch (err: any) {
    console.error("Errore salvataggio audio demo:", err?.message || err);
    return res.status(500).json({ error: "Errore nel salvataggio dell'audio demo sul server." });
  }
});

// Admin/Coach: Delete an audio demo
app.delete("/api/admin/delete-demo-audio/:exerciseId", verifySameOriginOnApi, apiSensitiveLimiter, requireCoachAuth, (req: AuthenticatedRequest, res) => {
  const { exerciseId } = req.params;
  if (typeof exerciseId !== "string" || !ALLOWED_EXERCISE_ID_REGEX.test(exerciseId.trim())) {
    return res.status(400).json({ error: "Identificativo esercizio non valido." });
  }

  const safeId = exerciseId.trim();

  try {
    const manifest = readDemoManifest();
    const existing = manifest[safeId];
    if (existing && existing.filename) {
      const filePath = resolveSafeDemoPath(existing.filename);
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }

    for (const ext of ALLOWED_AUDIO_EXTENSIONS) {
      const variantPath = resolveSafeDemoPath(`${safeId}.${ext}`);
      if (variantPath && fs.existsSync(variantPath)) {
        try { fs.unlinkSync(variantPath); } catch {}
      }
    }

    delete manifest[safeId];
    writeDemoManifest(manifest);
    return res.json({ success: true });
  } catch (err: any) {
    console.error("Errore eliminazione audio demo:", err?.message || err);
    return res.status(500).json({ error: "Errore durante l'eliminazione dell'audio demo." });
  }
});

/* =========================================================
   START EXPRESS + VITE
   ========================================================= */

async function startServer() {
  if (
    process.env.NODE_ENV !==
    "production"
  ) {
    const { createServer: createViteServer } = await import("vite");
    const vite =
      await createViteServer({
        server: {
          middlewareMode: true,
        },

        appType: "spa",
      });

    app.use(
      vite.middlewares
    );
  } else {
    const distPath =
      path.join(
        process.cwd(),
        "dist"
      );

    app.use(
      express.static(
        distPath
      )
    );

    app.get(
      "*",
      (_req, res) => {
        res.sendFile(
          path.join(
            distPath,
            "index.html"
          )
        );
      }
    );
  }

  app.listen(
    PORT,
    "0.0.0.0",
    () => {
      console.log(
        `Server Vocalis attivo su http://localhost:${PORT}`
      );
    }
  );
}

export default app;

if (
  process.env.VERCEL !== "1" &&
  process.env.ECHORA_TEST_NO_LISTEN !== "1"
) {
  startServer();
}

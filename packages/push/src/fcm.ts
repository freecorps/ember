/**
 * Direct FCM sender (HTTP v1 API), written for Ember from Google's documentation ("Authorize send requests",
 * "Using OAuth 2.0 for Server to Server Applications", "FCM HTTP v1 API" and its `FcmError` codes). Behaviour matches
 * Freecorps Brigade's relay as its README describes it (access token kept until 5 minutes before it expires and
 * refetched on a 401; `UNREGISTERED` drops the device, `SENDER_ID_MISMATCH` does not; data-only messages for sealed
 * pushes); no code is taken from the relay (AGPL).
 *
 * FCM speaks HTTP/1.1, so unlike APNs this also works from local workerd (`ember dev`).
 */
import {
  DEFAULT_PUSH_FALLBACK,
  MAX_PUSH_CONCURRENCY,
  byteLength,
  sharedPushLimiter,
  deadlineSignal,
  soundName,
  directFetch,
  fetchWithRetry,
  limitedFetch,
  PushRedirected,
  mapLimit,
  resolveTtlSeconds,
  resolveUrgency,
  untilAborted,
  type PushLimiter,
  type RetryOptions,
} from "./delivery.ts";
import { isExpoPushToken } from "./expo.ts";
import { importSigningKey, signJwt } from "./jwt.ts";
import type { AddressedPushMessage, PushErrorCode, PushFallback, PushProvider, PushTicket } from "./types.ts";

export const FCM_SEND_URL = (projectId: string) => `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
/** FCM's own limits: 4096 bytes of message payload, TTL at most 28 days. */
export const FCM_MAX_PAYLOAD = 4096;
export const FCM_MAX_TTL_SECONDS = 28 * 24 * 3600;
/** An access token is refetched this long before it expires. */
export const FCM_TOKEN_MARGIN_MS = 5 * 60_000;
/**
 * The longest a token exchange may take, retries included. It is shared by every send waiting for it, so it has its
 * own limit, never a caller's `timeoutMs` or `signal` (a caller with a short deadline only stops its own wait).
 */
export const FCM_EXCHANGE_TIMEOUT_MS = 30_000;

/** The fields of a Google service-account JSON key that sending needs. */
export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
}

export interface FcmOptions extends RetryOptions {
  /** The service account's JSON key: the file's text (as kept in a secret) or the parsed object. */
  serviceAccount: string | ServiceAccount;
  /** Endpoint overrides (tests, proxies). The token URL defaults to the key's `token_uri`. */
  sendUrl?: string;
  tokenUrl?: string;
  /** Text shown for sealed pushes when the app cannot decrypt (sent in clear as `fallbackTitle`/`fallbackBody`). */
  fallback?: PushFallback;
  /** Requests in flight at once (default and most `MAX_PUSH_CONCURRENCY`, 5; `limiter` caps it too). */
  concurrency?: number;
  /** The slots this send's requests (and its token exchange) take (default `sharedPushLimiter`; see `ApnsOptions.limiter`). */
  limiter?: PushLimiter;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Parses and checks a service-account key; throws a message naming what is missing (never echoing the key). */
export function parseServiceAccount(value: string | ServiceAccount): ServiceAccount {
  let sa: unknown = value;
  if (typeof value === "string") {
    try {
      sa = JSON.parse(value);
    } catch {
      throw new Error("FCM service account is not valid JSON (expected the key file's contents)");
    }
  }
  const o = sa as Record<string, unknown>;
  const missing = ["project_id", "client_email", "private_key"].filter((k) => typeof o?.[k] !== "string" || !o[k]);
  if (missing.length) throw new Error(`FCM service account is missing ${missing.join(", ")}`);
  return o as unknown as ServiceAccount;
}

/** A registration token as `getDevicePushTokenAsync` returns it on Android. */
export function isFcmToken(token: unknown): token is string {
  return typeof token === "string" && /^[\w\-:.]{20,4096}$/.test(token) && !isExpoPushToken(token);
}

/** FCM's error codes (`google.firebase.fcm.v1.FcmError`, falling back to the HTTP status) → Ember's codes. */
export function fcmErrorCode(status: number, errorCode: string | undefined): PushErrorCode {
  switch (errorCode) {
    case "UNREGISTERED":
      return "DeviceNotRegistered";
    case "SENDER_ID_MISMATCH":
      return "MismatchSenderId";
    case "QUOTA_EXCEEDED":
      return "MessageRateExceeded";
    case "THIRD_PARTY_AUTH_ERROR":
      return "InvalidCredentials";
    case "INVALID_ARGUMENT":
      // Also a malformed token, but just as often a bad payload: never prune on it.
      return "InvalidArgument";
  }
  if (status === 401 || status === 403) return "InvalidCredentials";
  if (status === 429) return "MessageRateExceeded";
  return "RequestFailed";
}

const accessTokens = new Map<string, { token: string; expiresAt: number }>();

/**
 * Exchanges under way, shared by the sends of one `sendFcm` call (one request): never across calls. In workerd a
 * request that awaited another request's exchange would resume in that request's I/O context (`Cannot perform I/O on
 * behalf of a different request` on its next fetch) and hang if that request ended first. Across calls only the
 * resolved token is shared (`accessTokens`, per isolate).
 */
export type FcmExchanges = Map<string, Promise<string>>;

/** Forgets cached access tokens (tests; after rotating a key). */
export function clearFcmTokenCache(): void {
  accessTokens.clear();
}

/**
 * An OAuth access token for the service account (scope `firebase.messaging`): an RS256 assertion exchanged at the
 * token endpoint, cached per isolate until `FCM_TOKEN_MARGIN_MS` before it expires. `force` exchanges again: `true`
 * always; a token string only if the cache still holds that token (after FCM answered 401 to it, so concurrent sends
 * that saw the same refused token exchange once, and a token another send already replaced is used as is).
 * Concurrent callers passing the same `exchanges` (the sends of one `sendFcm`) share one exchange; without it the call
 * exchanges on its own. `signal` (default: `o.signal` and `o.timeoutMs`) bounds this caller's wait only; the shared
 * exchange runs under its own `FCM_EXCHANGE_TIMEOUT_MS`, whoever started it.
 */
export async function fcmAccessToken(
  o: FcmOptions,
  force: boolean | string = false,
  signal: AbortSignal | undefined = deadlineSignal(o),
  exchanges: FcmExchanges = new Map(),
): Promise<string> {
  const sa = parseServiceAccount(o.serviceAccount);
  const now = (o.now ?? Date.now)();
  const tokenUrl = o.tokenUrl ?? sa.token_uri ?? GOOGLE_TOKEN_URL;
  const cacheKey = `${sa.client_email}\u0000${sa.private_key_id ?? ""}\u0000${tokenUrl}`;
  const hit = accessTokens.get(cacheKey);
  const fresh = !!hit && now < hit.expiresAt - FCM_TOKEN_MARGIN_MS;
  const refresh = force === true || (typeof force === "string" && hit?.token === force);
  if (fresh && !refresh) return hit!.token;
  // Concurrent sends of this call share one exchange instead of each fetching a token.
  let p = exchanges.get(cacheKey);
  if (!p) {
    // Never the starter's deadline: other sends wait on this exchange too.
    const started = exchange(o, sa, tokenUrl, now, AbortSignal.timeout(FCM_EXCHANGE_TIMEOUT_MS)).then((t) => {
      accessTokens.set(cacheKey, t);
      return t.token;
    });
    p = started;
    exchanges.set(cacheKey, started);
    started.then(
      () => exchanges.delete(cacheKey),
      () => exchanges.delete(cacheKey),
    );
  }
  return untilAborted(p, signal);
}

async function exchange(o: FcmOptions, sa: ServiceAccount, tokenUrl: string, now: number, signal: AbortSignal): Promise<{ token: string; expiresAt: number }> {
  const key = await importSigningKey(sa.private_key, "RS256");
  const iat = Math.floor(now / 1000);
  const assertion = await signJwt("RS256", key, { iss: sa.client_email, scope: FCM_SCOPE, aud: tokenUrl, iat, exp: iat + 3600 }, sa.private_key_id ? { kid: sa.private_key_id } : {});
  const fetchFn = directFetch(o.fetch, "Google");
  const res = await fetchWithRetry(
    fetchFn,
    tokenUrl,
    () => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    }),
    o,
    signal,
  ).catch((e: unknown) => {
    throw e instanceof PushRedirected ? new Error(`Google token endpoint: ${e.message}`) : e;
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    throw Object.assign(new Error(`Google token endpoint: ${res.status} ${body.error ?? ""} ${body.error_description ?? ""}`.trim()), { credentials: res.status === 400 || res.status === 401 });
  }
  return { token: body.access_token, expiresAt: now + (body.expires_in ?? 3600) * 1000 };
}

/**
 * The v1 `message` for one push. In clear: a `notification` (title/body; the system shows it while the app is in the
 * background) and `data.body` = JSON of `data`, where expo-notifications reads it on Android. Sealed: a data-only
 * message, `{ ember: <envelope JSON>, fallbackTitle, fallbackBody, channelId?, tag? }`, which the app's background
 * task decrypts and shows (`@freecorps/ember-expo-push`). Background (`contentAvailable` with nothing to show): data only.
 */
export function fcmMessage(m: AddressedPushMessage, fallback: PushFallback = DEFAULT_PUSH_FALLBACK): Record<string, unknown> {
  const urgency = resolveUrgency(m);
  const ttl = Math.min(FCM_MAX_TTL_SECONDS, resolveTtlSeconds(m));
  const android: Record<string, unknown> = { priority: urgency === "low" ? "NORMAL" : "HIGH", ttl: `${ttl}s` };
  if (m.collapseId) android.collapse_key = m.collapseId;
  const message: Record<string, unknown> = { token: m.to, android };
  // The app built its own data message (its envelope, its keys): sent as given, with Ember's priority, TTL and collapse key.
  if (m.payload?.fcmData) {
    message.data = m.payload.fcmData;
    return message;
  }
  if (m.sealed) {
    const data: Record<string, string> = { ember: JSON.stringify(m.sealed), urgency };
    if (fallback.title) data.fallbackTitle = fallback.title;
    if (fallback.body) data.fallbackBody = fallback.body;
    if (m.channelId) data.channelId = m.channelId;
    if (m.collapseId) data.tag = m.collapseId;
    message.data = data;
    return message;
  }
  if (m.title || m.body) {
    const notification: Record<string, string> = {};
    if (m.title) notification.title = m.title;
    if (m.body) notification.body = m.body;
    message.notification = notification;
    const an: Record<string, unknown> = {};
    if (m.channelId) an.channel_id = m.channelId;
    const sound = soundName(m.sound);
    if (sound) an.sound = sound;
    if (m.collapseId) an.tag = m.collapseId;
    if (m.badge !== undefined) an.notification_count = m.badge;
    if (Object.keys(an).length) android.notification = an;
  }
  if (m.data) message.data = { body: JSON.stringify(m.data) };
  return message;
}

/**
 * Sends each message as its own v1 request, `concurrency` at a time. Never throws for message failures: they come
 * back as error tickets (`DeviceNotRegistered` for `UNREGISTERED`, which callers prune). A broken service account
 * fails every message with `InvalidCredentials`.
 */
export async function sendFcm(messages: AddressedPushMessage[], o: FcmOptions): Promise<PushTicket[]> {
  // Sends and the token exchange share the limiter's slots. The exchange gets this fetch as is (`parsed.fetch`, never
  // wrapped again): one slot per request, taken while no send of this call holds one waiting on the token.
  const fetchFn = limitedFetch(directFetch(o.fetch, "Google"), o.limiter ?? sharedPushLimiter);
  let sa: ServiceAccount;
  try {
    sa = parseServiceAccount(o.serviceAccount);
  } catch (e) {
    return messages.map((m) => ({ token: String(m.to), status: "error", error: "InvalidCredentials", message: (e as Error).message }));
  }
  const url = o.sendUrl ?? FCM_SEND_URL(sa.project_id);
  // The key's JSON is parsed once per call: every message's `fcmAccessToken` gets the parsed object.
  const parsed: FcmOptions = { ...o, serviceAccount: sa, fetch: fetchFn };
  // This call's token exchanges: its sends share one, other calls (requests) never wait on it.
  const exchanges: FcmExchanges = new Map();

  const sendOne = async (m: AddressedPushMessage): Promise<PushTicket> => {
    if (!isFcmToken(m.to)) return { token: String(m.to), status: "error", error: "InvalidToken", message: "not an FCM registration token" };
    const own = m.payload?.fcmData;
    if (own && Object.values(own).some((x) => typeof x !== "string")) {
      return { token: m.to, status: "error", error: "InvalidArgument", message: "payload.fcmData values must be strings (FCM data messages)" };
    }
    const message = fcmMessage(m, o.fallback);
    if (byteLength(JSON.stringify({ n: message.notification, d: message.data })) > FCM_MAX_PAYLOAD) {
      return { token: m.to, status: "error", error: "MessageTooBig", message: `FCM payload over ${FCM_MAX_PAYLOAD} bytes` };
    }
    // Stringified once (after the size check), and the same string goes out on every try.
    const body = JSON.stringify({ message });
    // One deadline for the whole send: the access token and every try.
    const signal = deadlineSignal(o);
    let refused: string | undefined;
    try {
      for (;;) {
        const access = await fcmAccessToken(parsed, refused ?? false, signal, exchanges);
        const res = await fetchWithRetry(fetchFn, url, () => ({ method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${access}` }, body }), o, signal);
        const json = (await res.json().catch(() => ({}))) as { name?: string; error?: { status?: string; message?: string; details?: Array<{ "@type"?: string; errorCode?: string }> } };
        if (res.ok) return { token: m.to, status: "ok", id: json.name ?? "" };
        if (res.status === 401 && refused === undefined) {
          // A new token, unless another send already replaced this one; never this refused one again.
          refused = access;
          continue;
        }
        const errorCode = json.error?.details?.find((d) => d.errorCode)?.errorCode ?? json.error?.status;
        return {
          token: m.to,
          status: "error",
          error: fcmErrorCode(res.status, errorCode),
          message: `FCM ${res.status} ${errorCode ?? ""}: ${json.error?.message ?? ""}`.trim(),
          ...(errorCode ? { reason: errorCode } : {}),
          httpStatus: res.status,
        };
      }
    } catch (e) {
      const err = e as Error & { credentials?: boolean };
      if (e instanceof PushRedirected) return { token: m.to, status: "error", error: "RequestFailed", message: `FCM: ${e.message}`, ...(e.httpStatus ? { httpStatus: e.httpStatus } : {}) };
      const message = err.message.startsWith("Google") ? err.message : err.credentials ? `FCM service account key: ${err.message}` : `FCM unreachable: ${err.message}`;
      return { token: m.to, status: "error", error: err.credentials ? "InvalidCredentials" : "RequestFailed", message };
    }
  };

  return mapLimit(messages, Math.min(o.concurrency ?? MAX_PUSH_CONCURRENCY, MAX_PUSH_CONCURRENCY), sendOne);
}

/** Direct FCM as a `PushProvider`. No receipts: FCM answers each request synchronously. */
export function fcmPushProvider(o: FcmOptions): PushProvider {
  return { name: "fcm", isToken: isFcmToken, send: (messages) => sendFcm(messages, o) };
}

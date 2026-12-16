import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { adminCreateDocIfAbsent, isFirestoreAdminConfigured } from './firestoreAdmin.ts';

export const ECOSYSTEM_API_VERSION = 'v1';
export const ECOSYSTEM_CONTRACT_VERSION = 'v1.1';
export const BUILD_BUDS_SERVICE_ID = 'build-buds';
export const JAYSTARBLISS_SERVICE_ID = 'jaystarbliss-studios';
export const DEFAULT_TIMESTAMP_SKEW_SECONDS = 300; // 5-minute replay window
export const DEFAULT_PRODUCTION_ORIGIN = 'https://buildbuds.jaystarblissstudios.com';

export const DEFAULT_OUTBOUND_KEY_ID = 'jbs-bb-k1';
export const DEFAULT_INBOUND_WEBHOOK_KEY_ID = 'jbs-wh-k1';

// Canonical V1.1 shared HMAC test vector — Outbound Service Requests (7-line payload + v1=<hex>)
export const CANONICAL_HMAC_TEST_VECTOR = {
  secret: 'jbs-v1-test-vector-secret-2026',
  serviceId: BUILD_BUDS_SERVICE_ID,
  keyId: DEFAULT_OUTBOUND_KEY_ID,
  timestamp: '1765450000',
  nonce: '0123456789abcdef0123456789abcdef',
  method: 'POST',
  path: '/api/v1/integrations/build-buds/students/authorize-post',
  rawBody: '{"jaystarblissStudentId":"stu_001","buildBudsUid":"jbs_uid_001","action":"publish_post"}',
} as const;

// Canonical V1.1 shared HMAC test vector — Dedicated Inbound Webhooks (6-line payload + v1=<hex>)
export const CANONICAL_WEBHOOK_TEST_VECTOR = {
  secret: 'jbs-v1-webhook-vector-secret-2026',
  serviceId: JAYSTARBLISS_SERVICE_ID,
  keyId: DEFAULT_INBOUND_WEBHOOK_KEY_ID,
  timestamp: '1765450000',
  nonce: 'fedcba9876543210fedcba9876543210',
  eventId: 'evt_vector_school_001',
  deliveryId: 'dlv_vector_001',
  rawBody:
    '{"apiVersion":"v1","eventId":"evt_vector_school_001","eventType":"school.approved","payload":{"id":"sch_001","name":"Sunrise STEM Academy"}}',
} as const;

// Bounded in-memory replay nonce store (nonce -> expiresAtMs)
const replayNonceCache = new Map<string, number>();
const MAX_NONCE_CACHE_SIZE = 10_000;

// Bounded in-memory sliding-window rate limiter (bucketKey -> timestamps[])
const rateLimitBuckets = new Map<string, number[]>();
const MAX_RATE_BUCKETS = 5_000;

export function getBuildBudsServiceId(): string {
  return (
    (process.env.JBS_INTEGRATION_SERVICE_ID || BUILD_BUDS_SERVICE_ID).trim().toLowerCase() ||
    BUILD_BUDS_SERVICE_ID
  );
}

export interface DirectionalHmacConfig {
  primarySecret: string;
  previousSecret: string;
  primaryKeyId: string;
  previousKeyId: string;
}

/**
 * Outbound Build Buds -> Jaystarbliss service-request credentials.
 * Never falls back to inbound webhook credentials.
 */
export function getOutboundHmacConfig(): DirectionalHmacConfig {
  return {
    primarySecret: (process.env.JBS_OUTBOUND_HMAC_SECRET || '').trim(),
    previousSecret: (process.env.JBS_OUTBOUND_HMAC_SECRET_PREVIOUS || '').trim(),
    primaryKeyId: (process.env.JBS_OUTBOUND_KEY_ID || DEFAULT_OUTBOUND_KEY_ID).trim() || DEFAULT_OUTBOUND_KEY_ID,
    previousKeyId: (process.env.JBS_OUTBOUND_KEY_ID_PREVIOUS || '').trim(),
  };
}

/**
 * Inbound Jaystarbliss -> Build Buds webhook verification credentials.
 * Never falls back to outbound service-request credentials.
 */
export function getInboundWebhookHmacConfig(): DirectionalHmacConfig {
  return {
    primarySecret: (process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET || '').trim(),
    previousSecret: (process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET_PREVIOUS || '').trim(),
    primaryKeyId:
      (process.env.JBS_INBOUND_WEBHOOK_KEY_ID || DEFAULT_INBOUND_WEBHOOK_KEY_ID).trim() ||
      DEFAULT_INBOUND_WEBHOOK_KEY_ID,
    previousKeyId: (process.env.JBS_INBOUND_WEBHOOK_KEY_ID_PREVIOUS || '').trim(),
  };
}

/**
 * Inbound Jaystarbliss -> Build Buds service-request verification credentials
 * (e.g. community-statistics). Supports optional JBS_INBOUND_SERVICE_* overrides
 * or uses the Jaystarbliss->BuildBuds inbound webhook credential set; never falls
 * back to outbound credentials.
 */
export function getInboundServiceHmacConfig(): DirectionalHmacConfig {
  const webhookCfg = getInboundWebhookHmacConfig();
  return {
    primarySecret: (
      process.env.JBS_INBOUND_SERVICE_HMAC_SECRET || webhookCfg.primarySecret
    ).trim(),
    previousSecret: (
      process.env.JBS_INBOUND_SERVICE_HMAC_SECRET_PREVIOUS || webhookCfg.previousSecret
    ).trim(),
    primaryKeyId: (
      process.env.JBS_INBOUND_SERVICE_KEY_ID || webhookCfg.primaryKeyId
    ).trim() || DEFAULT_INBOUND_WEBHOOK_KEY_ID,
    previousKeyId: (
      process.env.JBS_INBOUND_SERVICE_KEY_ID_PREVIOUS || webhookCfg.previousKeyId
    ).trim(),
  };
}

export function getOutboundKeyId(): string {
  return getOutboundHmacConfig().primaryKeyId;
}

export function getInboundWebhookKeyId(): string {
  return getInboundWebhookHmacConfig().primaryKeyId;
}

export function getExplicitInboundExpectedKeyId(): string {
  return getInboundWebhookHmacConfig().primaryKeyId;
}

export function getInboundKeyIdDisplay(): string {
  return getInboundWebhookHmacConfig().primaryKeyId;
}

export function computeBodySha256(rawBody: string | Buffer): string {
  return crypto.createHash('sha256').update(rawBody || '').digest('hex').toLowerCase();
}

/**
 * Canonical V1.1 7-line Service-Request signing payload:
 *   METHOD
 *   CANONICAL_PATH
 *   TIMESTAMP
 *   NONCE
 *   SHA256_OF_EXACT_RAW_BODY
 *   SERVICE_ID
 *   KEY_ID
 */
export function buildCanonicalSignaturePayload(params: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  bodySha256: string;
  serviceId: string;
  keyId: string;
}): string {
  const cleanMethod = String(params.method || 'GET').trim().toUpperCase();
  const cleanPath = String(params.path || '/').split('?')[0].trim() || '/';
  return [
    cleanMethod,
    cleanPath,
    String(params.timestamp || '').trim(),
    String(params.nonce || '').trim(),
    String(params.bodySha256 || '').trim().toLowerCase(),
    String(params.serviceId || '').trim().toLowerCase(),
    String(params.keyId || '').trim(),
  ].join('\n');
}

/**
 * Canonical V1.1 6-line Dedicated Webhook signing payload:
 *   TIMESTAMP
 *   NONCE
 *   EVENT_ID
 *   SERVICE_ID
 *   KEY_ID
 *   SHA256_OF_EXACT_RAW_BODY
 */
export function buildCanonicalWebhookPayload(params: {
  timestamp: string;
  nonce: string;
  eventId: string;
  serviceId: string;
  keyId: string;
  bodySha256: string;
}): string {
  return [
    String(params.timestamp || '').trim(),
    String(params.nonce || '').trim(),
    String(params.eventId || '').trim(),
    String(params.serviceId || '').trim().toLowerCase(),
    String(params.keyId || '').trim(),
    String(params.bodySha256 || '').trim().toLowerCase(),
  ].join('\n');
}

export function computeHmacSha256Hex(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex').toLowerCase();
}

export function formatV1Signature(hmacHex: string): string {
  return `v1=${String(hmacHex || '').trim().toLowerCase()}`;
}

export function isValidV1SignatureFormat(headerVal: string): boolean {
  return /^v1=[0-9a-f]{64}$/.test(String(headerVal || '').trim());
}

export function safeTimingEqualHex(a: string, b: string): boolean {
  const normA = String(a || '').trim();
  const normB = String(b || '').trim();
  if (!normA || !normB || normA.length !== normB.length) {
    return false;
  }
  try {
    const bufA = Buffer.from(normA, 'utf8');
    const bufB = Buffer.from(normB, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function signServiceRequest(params: {
  method: string;
  path: string;
  body?: string;
  secret: string;
  serviceId?: string;
  keyId?: string;
  timestamp?: string;
  nonce?: string;
}): {
  'X-JBS-API-Version': string;
  'X-JBS-Service-Id': string;
  'X-JBS-Key-Id': string;
  'X-JBS-Timestamp': string;
  'X-JBS-Nonce': string;
  'X-JBS-Signature': string;
} {
  const serviceId = (params.serviceId || getBuildBudsServiceId()).trim().toLowerCase();
  const keyId = (params.keyId || getOutboundKeyId()).trim();
  const timestamp = params.timestamp || String(Math.floor(Date.now() / 1000));
  const nonce = params.nonce || crypto.randomBytes(16).toString('hex');
  const bodySha256 = computeBodySha256(params.body || '');
  const canonical = buildCanonicalSignaturePayload({
    method: params.method,
    path: params.path,
    timestamp,
    nonce,
    bodySha256,
    serviceId,
    keyId,
  });
  const signature = formatV1Signature(computeHmacSha256Hex(canonical, params.secret));
  return {
    'X-JBS-API-Version': ECOSYSTEM_API_VERSION,
    'X-JBS-Service-Id': serviceId,
    'X-JBS-Key-Id': keyId,
    'X-JBS-Timestamp': timestamp,
    'X-JBS-Nonce': nonce,
    'X-JBS-Signature': signature,
  };
}

export function signWebhookRequest(params: {
  eventId: string;
  deliveryId?: string;
  body: string;
  secret: string;
  serviceId?: string;
  keyId?: string;
  timestamp?: string;
  nonce?: string;
}): {
  'X-JBS-API-Version': string;
  'X-JBS-Service-Id': string;
  'X-JBS-Key-Id': string;
  'X-JBS-Timestamp': string;
  'X-JBS-Nonce': string;
  'X-JBS-Event-Id': string;
  'X-JBS-Delivery-Id': string;
  'X-JBS-Signature': string;
} {
  const serviceId = (params.serviceId || JAYSTARBLISS_SERVICE_ID).trim().toLowerCase();
  const keyId = (params.keyId || getInboundKeyIdDisplay()).trim();
  const timestamp = params.timestamp || String(Math.floor(Date.now() / 1000));
  const nonce = params.nonce || crypto.randomBytes(16).toString('hex');
  const deliveryId = (params.deliveryId || `dlv_${crypto.randomBytes(12).toString('hex')}`).trim();
  const bodySha256 = computeBodySha256(params.body || '');
  const canonical = buildCanonicalWebhookPayload({
    timestamp,
    nonce,
    eventId: params.eventId,
    serviceId,
    keyId,
    bodySha256,
  });
  const signature = formatV1Signature(computeHmacSha256Hex(canonical, params.secret));
  return {
    'X-JBS-API-Version': ECOSYSTEM_API_VERSION,
    'X-JBS-Service-Id': serviceId,
    'X-JBS-Key-Id': keyId,
    'X-JBS-Timestamp': timestamp,
    'X-JBS-Nonce': nonce,
    'X-JBS-Event-Id': params.eventId.trim(),
    'X-JBS-Delivery-Id': deliveryId,
    'X-JBS-Signature': signature,
  };
}

function pruneExpiredNonces(nowMs: number): void {
  if (replayNonceCache.size < 256) return;
  for (const [key, exp] of replayNonceCache.entries()) {
    if (exp <= nowMs) {
      replayNonceCache.delete(key);
    }
  }
  if (replayNonceCache.size > MAX_NONCE_CACHE_SIZE) {
    const excess = replayNonceCache.size - MAX_NONCE_CACHE_SIZE;
    let removed = 0;
    for (const key of replayNonceCache.keys()) {
      replayNonceCache.delete(key);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

/**
 * Checks whether a nonce has already been used within its TTL window in local memory
 * and records it atomically. Returns `true` if fresh, `false` if replayed.
 */
export function consumeReplayNonce(
  namespace: string,
  nonce: string,
  ttlSeconds = DEFAULT_TIMESTAMP_SKEW_SECONDS * 2,
  nowMs = Date.now()
): boolean {
  const cleanNonce = String(nonce || '').trim();
  if (!cleanNonce || cleanNonce.length < 8 || cleanNonce.length > 128) {
    return false;
  }
  pruneExpiredNonces(nowMs);
  const key = `${namespace}:${cleanNonce}`;
  const existingExp = replayNonceCache.get(key);
  if (existingExp && existingExp > nowMs) {
    return false;
  }
  replayNonceCache.set(key, nowMs + ttlSeconds * 1000);
  return true;
}

export function clearReplayNonceCacheForTests(): void {
  replayNonceCache.clear();
}

export function getHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return String(v[0] || '').trim();
      return String(v || '').trim();
    }
  }
  return '';
}

export interface HmacVerificationResult {
  valid: boolean;
  error?: string;
  serviceId?: string;
  keyId?: string;
  usedPreviousSecret?: boolean;
  nonce?: string;
  timestamp?: number;
  eventId?: string;
  deliveryId?: string;
}

function verifyCommonHmacHeaders(params: {
  headers: Record<string, string | string[] | undefined>;
  direction: 'inbound_webhook' | 'inbound_service';
  expectedServiceId?: string;
  expectedKeyId?: string;
  previousKeyId?: string;
  primarySecret?: string;
  previousSecret?: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
}): {
  ok: true;
  selectedSecret: string;
  usedPreviousSecret: boolean;
  versionHeader: string;
  serviceIdHeader: string;
  keyIdHeader: string;
  timestampHeader: string;
  parsedTs: number;
  nonceHeader: string;
  signatureHeader: string;
  nowSec: number;
  maxSkew: number;
} | { ok: false; error: string } {
  const envCfg =
    params.direction === 'inbound_webhook'
      ? getInboundWebhookHmacConfig()
      : getInboundServiceHmacConfig();
  const primary = (params.primarySecret ?? envCfg.primarySecret).trim();
  const previous = (
    params.previousSecret ?? (params.primarySecret !== undefined ? '' : envCfg.previousSecret)
  ).trim();
  const expectedPrimaryKeyId = (params.expectedKeyId ?? envCfg.primaryKeyId).trim();
  const expectedPreviousKeyId = (
    params.previousKeyId ?? (params.primarySecret !== undefined ? '' : envCfg.previousKeyId)
  ).trim();

  if (!primary) {
    return {
      ok: false,
      error:
        params.direction === 'inbound_webhook'
          ? 'Inbound webhook HMAC secret (JBS_INBOUND_WEBHOOK_HMAC_SECRET) is not configured on this server.'
          : 'Inbound service HMAC secret is not configured on this server.',
    };
  }

  const versionHeader = getHeaderValue(params.headers, 'x-jbs-api-version');
  const serviceIdHeader = getHeaderValue(params.headers, 'x-jbs-service-id').toLowerCase();
  const keyIdHeader = getHeaderValue(params.headers, 'x-jbs-key-id');
  const timestampHeader = getHeaderValue(params.headers, 'x-jbs-timestamp');
  const nonceHeader = getHeaderValue(params.headers, 'x-jbs-nonce');
  const signatureHeader = getHeaderValue(params.headers, 'x-jbs-signature');

  if (
    !versionHeader ||
    !serviceIdHeader ||
    !keyIdHeader ||
    !timestampHeader ||
    !nonceHeader ||
    !signatureHeader
  ) {
    return {
      ok: false,
      error:
        'Missing required authentication headers (X-JBS-API-Version, X-JBS-Service-Id, X-JBS-Key-Id, X-JBS-Timestamp, X-JBS-Nonce, X-JBS-Signature).',
    };
  }

  if (versionHeader !== ECOSYSTEM_API_VERSION) {
    return {
      ok: false,
      error: `Unsupported X-JBS-API-Version "${versionHeader}". Expected "${ECOSYSTEM_API_VERSION}".`,
    };
  }

  const expectedService = (params.expectedServiceId || JAYSTARBLISS_SERVICE_ID)
    .trim()
    .toLowerCase();
  if (serviceIdHeader !== expectedService) {
    return {
      ok: false,
      error: `Unauthorized X-JBS-Service-Id "${serviceIdHeader}". Expected "${expectedService}".`,
    };
  }

  // Match incoming X-JBS-Key-Id strictly to its exact key slot before HMAC comparison
  let selectedSecret = '';
  let usedPreviousSecret = false;
  if (expectedPrimaryKeyId && keyIdHeader === expectedPrimaryKeyId) {
    selectedSecret = primary;
    usedPreviousSecret = false;
  } else if (expectedPreviousKeyId && keyIdHeader === expectedPreviousKeyId) {
    if (!previous) {
      return {
        ok: false,
        error: `Previous X-JBS-Key-Id "${keyIdHeader}" was presented, but the corresponding previous HMAC secret is not configured.`,
      };
    }
    selectedSecret = previous;
    usedPreviousSecret = true;
  } else {
    return {
      ok: false,
      error: `Unauthorized X-JBS-Key-Id "${keyIdHeader}". Expected "${expectedPrimaryKeyId}"${
        expectedPreviousKeyId ? ` or "${expectedPreviousKeyId}"` : ''
      }.`,
    };
  }

  const parsedTs = Number(timestampHeader);
  if (!Number.isFinite(parsedTs) || parsedTs <= 0 || !Number.isInteger(parsedTs)) {
    return { ok: false, error: 'Invalid X-JBS-Timestamp header.' };
  }

  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = params.maxSkewSeconds ?? DEFAULT_TIMESTAMP_SKEW_SECONDS;
  if (Math.abs(nowSec - parsedTs) > maxSkew) {
    return {
      ok: false,
      error: 'Request timestamp is outside the permitted freshness window.',
    };
  }

  if (nonceHeader.length < 8 || nonceHeader.length > 128) {
    return { ok: false, error: 'Invalid X-JBS-Nonce header.' };
  }

  if (!isValidV1SignatureFormat(signatureHeader)) {
    return {
      ok: false,
      error: 'Invalid X-JBS-Signature format. Expected v1=<64-char-lowercase-hex>.',
    };
  }

  return {
    ok: true,
    selectedSecret,
    usedPreviousSecret,
    versionHeader,
    serviceIdHeader,
    keyIdHeader,
    timestampHeader,
    parsedTs,
    nonceHeader,
    signatureHeader,
    nowSec,
    maxSkew,
  };
}

/**
 * Verifies an incoming canonical V1.1 HMAC-SHA256 service-to-service request (7-line payload + v1=<hex>).
 */
export function verifyServiceRequestSignature(params: {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
  rawBody: string;
  expectedServiceId?: string;
  expectedKeyId?: string;
  previousKeyId?: string;
  primarySecret?: string;
  previousSecret?: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
  replayNamespace?: string;
  skipReplayCheck?: boolean;
}): HmacVerificationResult {
  const common = verifyCommonHmacHeaders({
    ...params,
    direction: 'inbound_service',
  });
  if (!common.ok) {
    return { valid: false, error: common.error };
  }

  const bodySha256 = computeBodySha256(params.rawBody || '');
  const canonical = buildCanonicalSignaturePayload({
    method: params.method,
    path: params.path,
    timestamp: common.timestampHeader,
    nonce: common.nonceHeader,
    bodySha256,
    serviceId: common.serviceIdHeader,
    keyId: common.keyIdHeader,
  });

  const expectedSignature = formatV1Signature(computeHmacSha256Hex(canonical, common.selectedSecret));
  if (!safeTimingEqualHex(common.signatureHeader, expectedSignature)) {
    return { valid: false, error: 'Invalid HMAC signature.' };
  }

  if (!params.skipReplayCheck) {
    const fresh = consumeReplayNonce(
      params.replayNamespace || 'jbs_hmac',
      common.nonceHeader,
      common.maxSkew * 2,
      common.nowSec * 1000
    );
    if (!fresh) {
      return {
        valid: false,
        error: 'Replay detected: request nonce has already been used.',
      };
    }
  }

  return {
    valid: true,
    serviceId: common.serviceIdHeader,
    keyId: common.keyIdHeader,
    usedPreviousSecret: common.usedPreviousSecret,
    nonce: common.nonceHeader,
    timestamp: common.parsedTs,
  };
}

/**
 * Verifies an incoming canonical V1.1 dedicated webhook request (6-line payload + v1=<hex>).
 * Requires `X-JBS-Event-Id` and `X-JBS-Delivery-Id`.
 */
export function verifyWebhookSignature(params: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  expectedServiceId?: string;
  expectedKeyId?: string;
  previousKeyId?: string;
  expectedEventId?: string;
  primarySecret?: string;
  previousSecret?: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
  replayNamespace?: string;
  skipReplayCheck?: boolean;
}): HmacVerificationResult {
  const common = verifyCommonHmacHeaders({
    ...params,
    direction: 'inbound_webhook',
  });
  if (!common.ok) {
    return { valid: false, error: common.error };
  }

  const eventIdHeader = getHeaderValue(params.headers, 'x-jbs-event-id');
  const deliveryIdHeader = getHeaderValue(params.headers, 'x-jbs-delivery-id');

  if (!eventIdHeader) {
    return { valid: false, error: 'Missing required webhook header X-JBS-Event-Id.' };
  }
  if (!deliveryIdHeader) {
    return { valid: false, error: 'Missing required webhook header X-JBS-Delivery-Id.' };
  }
  if (params.expectedEventId && eventIdHeader !== params.expectedEventId.trim()) {
    return {
      valid: false,
      error: `X-JBS-Event-Id "${eventIdHeader}" does not match payload eventId "${params.expectedEventId}".`,
    };
  }

  const bodySha256 = computeBodySha256(params.rawBody || '');
  const canonical = buildCanonicalWebhookPayload({
    timestamp: common.timestampHeader,
    nonce: common.nonceHeader,
    eventId: eventIdHeader,
    serviceId: common.serviceIdHeader,
    keyId: common.keyIdHeader,
    bodySha256,
  });

  const expectedSignature = formatV1Signature(computeHmacSha256Hex(canonical, common.selectedSecret));
  if (!safeTimingEqualHex(common.signatureHeader, expectedSignature)) {
    return { valid: false, error: 'Invalid webhook HMAC signature.' };
  }

  if (!params.skipReplayCheck) {
    const fresh = consumeReplayNonce(
      params.replayNamespace || 'jbs_webhook',
      common.nonceHeader,
      common.maxSkew * 2,
      common.nowSec * 1000
    );
    if (!fresh) {
      return {
        valid: false,
        error: 'Replay detected: webhook nonce has already been used.',
      };
    }
  }

  return {
    valid: true,
    serviceId: common.serviceIdHeader,
    keyId: common.keyIdHeader,
    usedPreviousSecret: common.usedPreviousSecret,
    nonce: common.nonceHeader,
    timestamp: common.parsedTs,
    eventId: eventIdHeader,
    deliveryId: deliveryIdHeader,
  };
}

async function persistReplayNonceResult(params: {
  result: HmacVerificationResult;
  replayNamespace?: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
  persistReplayFn?: (docId: string, data: Record<string, unknown>) => Promise<{ created: boolean }>;
}): Promise<HmacVerificationResult> {
  const { result } = params;
  if (!result.valid || !result.nonce) {
    return result;
  }

  const namespace = (params.replayNamespace || 'jbs_hmac').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeNonce = result.nonce.replace(/[^a-zA-Z0-9_-]/g, '_');
  const docId = `${namespace}_${safeNonce}`;
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = params.maxSkewSeconds ?? DEFAULT_TIMESTAMP_SKEW_SECONDS;
  const nonceRecord = {
    namespace,
    nonce: result.nonce,
    serviceId: result.serviceId || JAYSTARBLISS_SERVICE_ID,
    keyId: result.keyId || 'unknown',
    ...(result.eventId ? { eventId: result.eventId } : {}),
    ...(result.deliveryId ? { deliveryId: result.deliveryId } : {}),
    createdAt: new Date(nowSec * 1000).toISOString(),
    expiresAt: new Date((nowSec + maxSkew * 2) * 1000).toISOString(),
  };

  if (params.persistReplayFn) {
    const persisted = await params.persistReplayFn(docId, nonceRecord);
    if (!persisted.created) {
      return {
        valid: false,
        error: 'Replay detected: request nonce has already been consumed across instances.',
      };
    }
    return result;
  }

  if (isFirestoreAdminConfigured()) {
    const persisted = await adminCreateDocIfAbsent(
      `integrationReplayNonces/${docId}`,
      nonceRecord
    );
    if (!persisted.created) {
      return {
        valid: false,
        error: 'Replay detected: request nonce has already been consumed across instances.',
      };
    }
  }

  return result;
}

/**
 * Verifies canonical V1.1 service-request HMAC signature AND enforces persistent cross-instance replay protection.
 */
export async function verifyServiceRequestSignaturePersistent(params: {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
  rawBody: string;
  expectedServiceId?: string;
  expectedKeyId?: string;
  previousKeyId?: string;
  primarySecret?: string;
  previousSecret?: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
  replayNamespace?: string;
  persistReplayFn?: (docId: string, data: Record<string, unknown>) => Promise<{ created: boolean }>;
}): Promise<HmacVerificationResult> {
  const result = verifyServiceRequestSignature({
    ...params,
    skipReplayCheck: false,
  });
  return persistReplayNonceResult({
    result,
    replayNamespace: params.replayNamespace || 'jbs_hmac',
    maxSkewSeconds: params.maxSkewSeconds,
    nowSeconds: params.nowSeconds,
    persistReplayFn: params.persistReplayFn,
  });
}

/**
 * Verifies canonical V1.1 dedicated 6-line webhook HMAC signature AND enforces persistent cross-instance replay protection.
 */
export async function verifyWebhookSignaturePersistent(params: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  expectedServiceId?: string;
  expectedKeyId?: string;
  previousKeyId?: string;
  expectedEventId?: string;
  primarySecret?: string;
  previousSecret?: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
  replayNamespace?: string;
  persistReplayFn?: (docId: string, data: Record<string, unknown>) => Promise<{ created: boolean }>;
}): Promise<HmacVerificationResult> {
  const result = verifyWebhookSignature({
    ...params,
    skipReplayCheck: false,
  });
  return persistReplayNonceResult({
    result,
    replayNamespace: params.replayNamespace || 'jbs_webhook',
    maxSkewSeconds: params.maxSkewSeconds,
    nowSeconds: params.nowSeconds,
    persistReplayFn: params.persistReplayFn,
  });
}

/**
 * Sliding-window in-memory rate limiter for API endpoints.
 */
export function checkRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number,
  nowMs = Date.now()
): { allowed: boolean; remaining: number; resetAtMs: number } {
  const cutoff = nowMs - windowMs;
  const existing = (rateLimitBuckets.get(bucketKey) || []).filter((ts) => ts > cutoff);

  if (rateLimitBuckets.size > MAX_RATE_BUCKETS) {
    rateLimitBuckets.clear();
  }

  if (existing.length >= maxRequests) {
    rateLimitBuckets.set(bucketKey, existing);
    return {
      allowed: false,
      remaining: 0,
      resetAtMs: existing[0] + windowMs,
    };
  }

  existing.push(nowMs);
  rateLimitBuckets.set(bucketKey, existing);
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - existing.length),
    resetAtMs: nowMs + windowMs,
  };
}

export function clearRateLimitBucketsForTests(): void {
  rateLimitBuckets.clear();
}

/**
 * Enforces HTTPS for all external integration URLs (allows http://localhost only in local development).
 */
export function isSecureHttpsUrl(rawUrl: string, allowLocalhostInDev = false): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (
      allowLocalhostInDev &&
      process.env.NODE_ENV !== 'production' &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function getAllowedCorsOrigins(): string[] {
  const origins = new Set<string>([DEFAULT_PRODUCTION_ORIGIN]);

  const configuredSingle = [
    process.env.BUILDBUDS_APP_URL,
    process.env.APP_URL,
    process.env.URL,
    process.env.DEPLOY_PRIME_URL,
  ];
  for (const raw of configuredSingle) {
    if (!raw) continue;
    try {
      const u = new URL(raw.trim());
      origins.add(u.origin);
    } catch {
      // Ignore malformed env
    }
  }

  const configuredList = (process.env.BUILDBUDS_ALLOWED_ORIGINS || '').split(',');
  for (const raw of configuredList) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const u = new URL(trimmed);
      origins.add(u.origin);
    } catch {
      // Ignore malformed origin
    }
  }

  if (process.env.NODE_ENV !== 'production') {
    origins.add('http://localhost:3000');
    origins.add('http://127.0.0.1:3000');
    origins.add('http://localhost:8888');
  }

  return Array.from(origins);
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  const allowed = getAllowedCorsOrigins();
  return allowed.includes(origin);
}

export function applyStrictCorsHeaders(
  req: ApiRequest,
  res: ApiResponse,
  methods = 'GET, POST, OPTIONS'
): boolean {
  const origin = getHeaderValue(req.headers, 'origin');
  if (origin) {
    if (!isAllowedOrigin(origin)) {
      return false;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Idempotency-Key, X-JBS-Timestamp, X-JBS-Nonce, X-JBS-Signature, X-JBS-Key-Id, X-JBS-Service-Id, X-JBS-API-Version, X-JBS-Delivery-Id, X-JBS-Event-Id'
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  return true;
}

/**
 * Validates that an SSO redirect URI matches Build Buds' strict callback route and allowed origin.
 */
export function validateStrictSsoRedirectUri(redirectUri: string): {
  valid: boolean;
  normalized?: string;
  error?: string;
} {
  try {
    const parsed = new URL(redirectUri);
    const isDevLocal =
      process.env.NODE_ENV !== 'production' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

    if (parsed.protocol !== 'https:' && !isDevLocal) {
      return { valid: false, error: 'SSO redirect URI must use HTTPS.' };
    }
    if (parsed.pathname !== '/auth/jaystarbliss/callback') {
      return { valid: false, error: 'SSO redirect URI must target /auth/jaystarbliss/callback.' };
    }
    const allowedOrigins = getAllowedCorsOrigins();
    if (!allowedOrigins.includes(parsed.origin)) {
      return {
        valid: false,
        error: `SSO redirect origin "${parsed.origin}" is not in the authorized Build Buds origin list.`,
      };
    }
    return { valid: true, normalized: `${parsed.origin}${parsed.pathname}` };
  } catch {
    return { valid: false, error: 'Malformed SSO redirect URI.' };
  }
}

export interface SignedSsoStatePayload {
  nonce: string;
  returnTo: string;
  redirectUri: string;
  iat: number;
  exp: number;
}

export function isSsoStateSecretConfigured(): boolean {
  return Boolean((process.env.JBS_SSO_STATE_SECRET || '').trim());
}

function getSsoStateSecret(): string {
  const secret = (process.env.JBS_SSO_STATE_SECRET || '').trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JBS_SSO_STATE_SECRET must be configured independently in production.');
  }
  return 'dev-ephemeral-sso-state-secret-do-not-use-in-prod';
}

export function createSignedSsoStateToken(params: {
  nonce: string;
  returnTo: string;
  redirectUri: string;
  ttlSeconds?: number;
  secret?: string;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const safeReturnTo =
    params.returnTo.startsWith('/') && !params.returnTo.startsWith('//')
      ? params.returnTo
      : '/community';
  const payload: SignedSsoStatePayload = {
    nonce: params.nonce,
    returnTo: safeReturnTo,
    redirectUri: params.redirectUri,
    iat: nowSec,
    exp: nowSec + (params.ttlSeconds ?? 300),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = computeHmacSha256Hex(encoded, params.secret || getSsoStateSecret());
  return `${encoded}.${sig}`;
}

export function verifySignedSsoStateToken(
  token: string,
  options?: { secret?: string; nowSeconds?: number; consumeNonce?: boolean }
): { valid: boolean; payload?: SignedSsoStatePayload; error?: string } {
  const raw = String(token || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 2) {
    return { valid: false, error: 'Malformed SSO state parameter.' };
  }
  const [encoded, sig] = parts;
  let secret = '';
  try {
    secret = options?.secret || getSsoStateSecret();
  } catch {
    return {
      valid: false,
      error: 'SSO state signing secret (JBS_SSO_STATE_SECRET) is not configured on this server.',
    };
  }
  const expectedSig = computeHmacSha256Hex(encoded, secret);
  if (!safeTimingEqualHex(sig, expectedSig)) {
    return { valid: false, error: 'Invalid SSO state signature.' };
  }
  try {
    const payload = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as SignedSsoStatePayload;
    const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (!payload.nonce || !payload.exp || payload.exp < nowSec) {
      return { valid: false, error: 'SSO state has expired. Please start sign-in again.' };
    }
    if (options?.consumeNonce !== false) {
      const fresh = consumeReplayNonce('sso_state_nonce', payload.nonce, 600, nowSec * 1000);
      if (!fresh) {
        return { valid: false, error: 'SSO state nonce has already been used (replay blocked).' };
      }
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, error: 'Could not decode SSO state payload.' };
  }
}

export function extractRawBodyString(req: ApiRequest): string {
  if (typeof req.body === 'string') return req.body;
  if (req.body && typeof req.body === 'object') {
    return JSON.stringify(req.body);
  }
  return '';
}

export function buildDeterministicForwardIdempotencyKey(projectId: string): string {
  const cleanId = String(projectId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  return `bb-showcase-forward:v1:${cleanId}`;
}

export function sanitizePlainText(value: unknown, maxLength = 500): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, Math.max(0, maxLength));
}

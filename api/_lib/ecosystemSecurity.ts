import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { adminCreateDocIfAbsent, isFirestoreAdminConfigured } from './firestoreAdmin.ts';

export const ECOSYSTEM_API_VERSION = 'v1';
export const ECOSYSTEM_CONTRACT_VERSION = 'v1.1';
export const BUILD_BUDS_SERVICE_ID = 'build-buds';
export const JAYSTARBLISS_SERVICE_ID = 'jaystarbliss-studios';
export const DEFAULT_TIMESTAMP_SKEW_SECONDS = 300; // 5-minute replay window
export const DEFAULT_PRODUCTION_ORIGIN = 'https://buildbuds.jaystarblissstudios.com';

// Canonical V1.1 shared HMAC test vector (documented in docs/BUILD-BUDS-ECOSYSTEM-INTEGRATION.md)
export const CANONICAL_HMAC_TEST_VECTOR = {
  secret: 'jbs-v1-test-vector-secret-2026',
  serviceId: BUILD_BUDS_SERVICE_ID,
  keyId: 'bb-v1',
  timestamp: '1765450000',
  nonce: '0123456789abcdef0123456789abcdef',
  method: 'POST',
  path: '/api/v1/integrations/build-buds/students/authorize-post',
  rawBody: '{"jaystarblissStudentId":"stu_001","buildBudsUid":"jbs_uid_001","action":"publish_post"}',
} as const;

// Bounded in-memory replay nonce store (nonce -> expiresAtMs)
const replayNonceCache = new Map<string, number>();
const MAX_NONCE_CACHE_SIZE = 10_000;

// Bounded in-memory sliding-window rate limiter (bucketKey -> timestamps[])
const rateLimitBuckets = new Map<string, number[]>();
const MAX_RATE_BUCKETS = 5_000;

export function getBuildBudsServiceId(): string {
  return (process.env.JBS_INTEGRATION_SERVICE_ID || BUILD_BUDS_SERVICE_ID).trim() || BUILD_BUDS_SERVICE_ID;
}

export function computeBodySha256(rawBody: string | Buffer): string {
  return crypto.createHash('sha256').update(rawBody || '').digest('hex');
}

/**
 * Canonical V1.1 8-field newline-delimited signing payload:
 *   v1\n<serviceId>\n<keyId>\n<timestamp>\n<nonce>\n<METHOD>\n<path>\n<bodySha256>
 */
export function buildCanonicalSignaturePayload(params: {
  serviceId: string;
  keyId: string;
  timestamp: string;
  nonce: string;
  method: string;
  path: string;
  bodySha256: string;
  apiVersion?: string;
}): string {
  const version = String(params.apiVersion || ECOSYSTEM_API_VERSION).trim();
  const cleanMethod = String(params.method || 'GET').toUpperCase();
  const cleanPath = String(params.path || '/').split('?')[0];
  return [
    version,
    params.serviceId.trim(),
    params.keyId.trim(),
    params.timestamp.trim(),
    params.nonce.trim(),
    cleanMethod,
    cleanPath,
    params.bodySha256.toLowerCase(),
  ].join('\n');
}

export function computeHmacSha256Hex(payload: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function safeTimingEqualHex(a: string, b: string): boolean {
  const normA = String(a || '').trim().toLowerCase();
  const normB = String(b || '').trim().toLowerCase();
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
  const serviceId = (params.serviceId || getBuildBudsServiceId()).trim();
  const keyId = (params.keyId || process.env.JBS_INTEGRATION_KEY_ID || 'bb-v1').trim();
  const timestamp = params.timestamp || String(Math.floor(Date.now() / 1000));
  const nonce = params.nonce || crypto.randomBytes(16).toString('hex');
  const bodySha256 = computeBodySha256(params.body || '');
  const canonical = buildCanonicalSignaturePayload({
    apiVersion: ECOSYSTEM_API_VERSION,
    serviceId,
    keyId,
    timestamp,
    nonce,
    method: params.method,
    path: params.path,
    bodySha256,
  });
  const signature = computeHmacSha256Hex(canonical, params.secret);
  return {
    'X-JBS-API-Version': ECOSYSTEM_API_VERSION,
    'X-JBS-Service-Id': serviceId,
    'X-JBS-Key-Id': keyId,
    'X-JBS-Timestamp': timestamp,
    'X-JBS-Nonce': nonce,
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
}

/**
 * Verifies an incoming canonical V1.1 HMAC-SHA256 service-to-service or webhook request.
 * Enforces:
 *  - X-JBS-API-Version === 'v1'
 *  - X-JBS-Service-Id === expectedServiceId (defaults to 'jaystarbliss-studios')
 *  - X-JBS-Key-Id present
 *  - Timestamp freshness within ±300s
 *  - Constant-time HMAC verification (primary + previous rotation secret)
 *  - In-memory replay nonce protection
 */
export function verifyServiceRequestSignature(params: {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
  rawBody: string;
  expectedServiceId?: string;
  primarySecret?: string;
  previousSecret?: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
  replayNamespace?: string;
  skipReplayCheck?: boolean;
}): HmacVerificationResult {
  const primary = (params.primarySecret ?? process.env.JBS_INTEGRATION_HMAC_SECRET ?? '').trim();
  const previous = (
    params.previousSecret ??
    process.env.JBS_INTEGRATION_HMAC_SECRET_PREVIOUS ??
    ''
  ).trim();

  if (!primary) {
    return {
      valid: false,
      error: 'Integration HMAC signing secret is not configured on this server.',
    };
  }

  const versionHeader = getHeaderValue(params.headers, 'x-jbs-api-version');
  const serviceIdHeader = getHeaderValue(params.headers, 'x-jbs-service-id');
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
      valid: false,
      error:
        'Missing required authentication headers (X-JBS-API-Version, X-JBS-Service-Id, X-JBS-Key-Id, X-JBS-Timestamp, X-JBS-Nonce, X-JBS-Signature).',
    };
  }

  if (versionHeader !== ECOSYSTEM_API_VERSION) {
    return {
      valid: false,
      error: `Unsupported X-JBS-API-Version "${versionHeader}". Expected "${ECOSYSTEM_API_VERSION}".`,
    };
  }

  const expectedService = (params.expectedServiceId || JAYSTARBLISS_SERVICE_ID).trim();
  if (serviceIdHeader !== expectedService) {
    return {
      valid: false,
      error: `Unauthorized X-JBS-Service-Id "${serviceIdHeader}". Expected "${expectedService}".`,
    };
  }

  const parsedTs = Number(timestampHeader);
  if (!Number.isFinite(parsedTs) || parsedTs <= 0 || !Number.isInteger(parsedTs)) {
    return { valid: false, error: 'Invalid X-JBS-Timestamp header.' };
  }

  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = params.maxSkewSeconds ?? DEFAULT_TIMESTAMP_SKEW_SECONDS;
  if (Math.abs(nowSec - parsedTs) > maxSkew) {
    return {
      valid: false,
      error: 'Request timestamp is outside the permitted freshness window.',
    };
  }

  if (nonceHeader.length < 8 || nonceHeader.length > 128) {
    return { valid: false, error: 'Invalid X-JBS-Nonce header.' };
  }

  const bodySha256 = computeBodySha256(params.rawBody || '');
  const canonical = buildCanonicalSignaturePayload({
    apiVersion: versionHeader,
    serviceId: serviceIdHeader,
    keyId: keyIdHeader,
    timestamp: timestampHeader,
    nonce: nonceHeader,
    method: params.method,
    path: params.path,
    bodySha256,
  });

  const expectedPrimary = computeHmacSha256Hex(canonical, primary);
  let matched = safeTimingEqualHex(signatureHeader, expectedPrimary);
  let usedPreviousSecret = false;

  if (!matched && previous) {
    const expectedPrevious = computeHmacSha256Hex(canonical, previous);
    if (safeTimingEqualHex(signatureHeader, expectedPrevious)) {
      matched = true;
      usedPreviousSecret = true;
    }
  }

  if (!matched) {
    return { valid: false, error: 'Invalid HMAC signature.' };
  }

  if (!params.skipReplayCheck) {
    const fresh = consumeReplayNonce(
      params.replayNamespace || 'jbs_hmac',
      nonceHeader,
      maxSkew * 2,
      nowSec * 1000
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
    serviceId: serviceIdHeader,
    keyId: keyIdHeader,
    usedPreviousSecret,
    nonce: nonceHeader,
    timestamp: parsedTs,
  };
}

/**
 * Verifies canonical V1.1 HMAC signature AND enforces persistent cross-instance replay protection
 * via Firestore `integrationReplayNonces/{namespace}_{nonce}` atomic create-if-absent.
 */
export async function verifyServiceRequestSignaturePersistent(params: {
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
  rawBody: string;
  expectedServiceId?: string;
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
    'Content-Type, Authorization, Idempotency-Key, X-JBS-Timestamp, X-JBS-Nonce, X-JBS-Signature, X-JBS-Key-Id, X-JBS-Service-Id, X-JBS-API-Version'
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

function getSsoStateSecret(): string {
  const secret = (
    process.env.JBS_SSO_STATE_SECRET ||
    process.env.JBS_INTEGRATION_HMAC_SECRET ||
    ''
  ).trim();
  if (secret) return secret;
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
  const secret = options?.secret || getSsoStateSecret();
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

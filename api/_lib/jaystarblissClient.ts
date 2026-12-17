import crypto from 'node:crypto';
import {
  BUILD_BUDS_SERVICE_ID,
  ECOSYSTEM_API_VERSION,
  getBuildBudsServiceId,
  getInboundWebhookHmacConfig,
  getOutboundHmacConfig,
  isSecureHttpsUrl,
  isSsoStateSecretConfigured,
  signServiceRequest,
} from './ecosystemSecurity.ts';
import {
  adminGetDoc,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from './firestoreAdmin.ts';
import type {
  IntegrationDiagnosticCategory,
  IntegrationDiagnosticEvent,
  IntegrationDiagnosticOutcome,
  OfficialAffiliatedSchool,
  PublicityAttributionPreference,
  PublicityConsentEvidence,
  PublicityPermissionStatus,
  ShowcaseForwardMediaRef,
  ShowcaseForwardStatus,
  StudentEntitlementState,
} from '../../src/types/ecosystem.ts';

// In-memory diagnostics ring buffer (fallback & fast read alongside Firestore)
const recentDiagnosticsBuffer: IntegrationDiagnosticEvent[] = [];
const MAX_BUFFER_EVENTS = 100;

export function getRecentInMemoryDiagnostics(): IntegrationDiagnosticEvent[] {
  return [...recentDiagnosticsBuffer];
}

export async function recordIntegrationDiagnostic(params: {
  category: IntegrationDiagnosticCategory;
  action: string;
  status: IntegrationDiagnosticOutcome;
  httpStatus?: number;
  retryCount?: number;
  message: string;
  actorUid?: string;
  correlationId?: string;
}): Promise<IntegrationDiagnosticEvent> {
  const nowIso = new Date().toISOString();
  const id = `diag_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const event: IntegrationDiagnosticEvent = {
    id,
    category: params.category,
    action: params.action,
    status: params.status,
    ...(typeof params.httpStatus === 'number' ? { httpStatus: params.httpStatus } : {}),
    ...(typeof params.retryCount === 'number' ? { retryCount: params.retryCount } : {}),
    message: params.message.slice(0, 500),
    ...(params.actorUid ? { actorUid: params.actorUid } : {}),
    ...(params.correlationId ? { correlationId: params.correlationId } : {}),
    createdAt: nowIso,
  };

  recentDiagnosticsBuffer.unshift(event);
  if (recentDiagnosticsBuffer.length > MAX_BUFFER_EVENTS) {
    recentDiagnosticsBuffer.length = MAX_BUFFER_EVENTS;
  }

  if (isFirestoreAdminConfigured()) {
    try {
      await adminSetDoc(`integrationDiagnostics/${id}`, event as unknown as Record<string, unknown>);
    } catch {
      // Never fail primary flow due to diagnostic logging failure
    }
  }

  return event;
}

/**
 * Records verified authenticated communication with Jaystarbliss Studios in Firestore
 * so Admin Center health status only reports `connected` after real verified traffic.
 */
export async function markVerifiedJaystarblissCommunication(
  extraFields?: Record<string, unknown>
): Promise<void> {
  if (!isFirestoreAdminConfigured()) return;
  const nowIso = new Date().toISOString();
  try {
    await adminSetDoc(
      'integrationStatus/jaystarbliss',
      {
        lastVerifiedCommunicationAt: nowIso,
        updatedAt: nowIso,
        ...(extraFields || {}),
      },
      { merge: true }
    );
  } catch {
    // Non-fatal metadata update
  }
}

/**
 * Increments a numeric integration counter and persists optional error/status fields
 * on `integrationStatus/jaystarbliss`. Never throws so primary handlers remain reliable.
 */
export async function recordIntegrationFailureCounter(params: {
  counterField:
    | 'failedWebhookCount'
    | 'failedEntitlementCount'
    | 'failedSchoolSyncCount'
    | 'failedSsoCount'
    | 'failedIdentitySyncCount';
  extraFields?: Record<string, unknown>;
}): Promise<void> {
  if (!isFirestoreAdminConfigured()) return;
  const nowIso = new Date().toISOString();
  try {
    const snap = await adminGetDoc('integrationStatus/jaystarbliss');
    const prevVal = snap.exists && snap.data ? Number(snap.data[params.counterField]) || 0 : 0;
    await adminSetDoc(
      'integrationStatus/jaystarbliss',
      {
        [params.counterField]: prevVal + 1,
        updatedAt: nowIso,
        ...(params.extraFields || {}),
      },
      { merge: true }
    );
  } catch {
    // Non-fatal metric update
  }
}

export function maskEmailAddress(rawEmail?: string | null): string {
  const clean = String(rawEmail || '').trim().toLowerCase();
  const atIndex = clean.indexOf('@');
  if (atIndex <= 0) return '';
  const local = clean.slice(0, atIndex);
  const domain = clean.slice(atIndex + 1);
  if (!domain) return '';
  if (local.length <= 2) {
    return `${local[0] || '*'}***@${domain}`;
  }
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

export interface JaystarblissConfigState {
  configured: boolean;
  outboundConfigured: boolean;
  inboundWebhookConfigured: boolean;
  serviceId: string;
  outboundKeyId: string;
  outboundKeyIdPrevious: string;
  inboundKeyId: string;
  inboundWebhookKeyId: string;
  inboundWebhookKeyIdPrevious: string;
  inboundKeyIdStrict: boolean;
  outboundKeyConfigured: boolean;
  inboundKeyConfigured: boolean;
  baseUrl: string;
  baseHost: string | null;
  hmacSecretConfigured: boolean;
  rotationSecretConfigured: boolean;
  outboundRotationConfigured: boolean;
  inboundWebhookRotationConfigured: boolean;
  ssoStateSecretConfigured: boolean;
  ssoAuthorizeUrl: string;
  ssoConfigured: boolean;
}

export function getJaystarblissConfigState(): JaystarblissConfigState {
  const rawBaseUrl = (process.env.JBS_INTEGRATION_API_BASE_URL || '').trim().replace(/\/+$/, '');
  const outboundCfg = getOutboundHmacConfig();
  const inboundCfg = getInboundWebhookHmacConfig();
  const ssoStateSecretConfigured = isSsoStateSecretConfigured();

  // Canonical V1.1 Jaystarbliss SSO portal handoff page
  const ssoAuthorizeUrl = (
    process.env.JBS_SSO_AUTHORIZE_URL ||
    (rawBaseUrl ? `${rawBaseUrl}/sso/build-buds` : '')
  ).trim();

  const validBaseUrl = Boolean(rawBaseUrl && isSecureHttpsUrl(rawBaseUrl, true));
  let baseHost: string | null = null;
  if (validBaseUrl) {
    try {
      baseHost = new URL(rawBaseUrl).host;
    } catch {
      baseHost = null;
    }
  }

  const outboundKeyConfigured = Boolean(outboundCfg.primarySecret && outboundCfg.primaryKeyId);
  const inboundKeyConfigured = Boolean(inboundCfg.primarySecret && inboundCfg.primaryKeyId);
  const outboundConfigured = validBaseUrl && outboundKeyConfigured;
  const inboundWebhookConfigured = inboundKeyConfigured;
  const configured = outboundConfigured && inboundWebhookConfigured;
  const ssoConfigured =
    outboundConfigured &&
    ssoStateSecretConfigured &&
    Boolean(ssoAuthorizeUrl && isSecureHttpsUrl(ssoAuthorizeUrl, true));

  return {
    configured,
    outboundConfigured,
    inboundWebhookConfigured,
    serviceId: getBuildBudsServiceId(),
    outboundKeyId: outboundCfg.primaryKeyId,
    outboundKeyIdPrevious: outboundCfg.previousKeyId,
    inboundKeyId: inboundCfg.primaryKeyId,
    inboundWebhookKeyId: inboundCfg.primaryKeyId,
    inboundWebhookKeyIdPrevious: inboundCfg.previousKeyId,
    inboundKeyIdStrict: true,
    outboundKeyConfigured,
    inboundKeyConfigured,
    baseUrl: validBaseUrl ? rawBaseUrl : '',
    baseHost,
    hmacSecretConfigured: outboundKeyConfigured && inboundKeyConfigured,
    rotationSecretConfigured: Boolean(outboundCfg.previousSecret || inboundCfg.previousSecret),
    outboundRotationConfigured: Boolean(outboundCfg.previousSecret && outboundCfg.previousKeyId),
    inboundWebhookRotationConfigured: Boolean(inboundCfg.previousSecret && inboundCfg.previousKeyId),
    ssoStateSecretConfigured,
    ssoAuthorizeUrl,
    ssoConfigured,
  };
}

export interface JaystarblissApiResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  notConfigured?: boolean;
  retriesUsed: number;
}

function shouldRetryStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function jaystarblissSignedRequest<T>(params: {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: string;
  body?: Record<string, unknown>;
  idempotencyKey?: string;
  maxRetries?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<T>> {
  const cfg = getJaystarblissConfigState();
  const outboundCfg = getOutboundHmacConfig();
  if (!cfg.outboundConfigured || !outboundCfg.primarySecret) {
    return {
      ok: false,
      status: 503,
      notConfigured: true,
      retriesUsed: 0,
      error:
        'Jaystarbliss Studios Outbound Integration API is not yet configured (missing JBS_INTEGRATION_API_BASE_URL or JBS_OUTBOUND_HMAC_SECRET).',
    };
  }

  const secret = outboundCfg.primarySecret;
  const maxRetries = Math.min(Math.max(params.maxRetries ?? 2, 0), 3);
  const timeoutMs = params.timeoutMs ?? 10_000;
  const fetcher = params.fetchImpl || fetch;
  const serializedBody = params.body ? JSON.stringify(params.body) : '';
  const targetUrl = `${cfg.baseUrl}${params.path}`;

  if (!isSecureHttpsUrl(targetUrl, true)) {
    return {
      ok: false,
      status: 400,
      retriesUsed: 0,
      error: 'Integration API calls must use HTTPS.',
    };
  }

  let retriesUsed = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const signedHeaders = signServiceRequest({
      method: params.method,
      path: params.path,
      body: serializedBody,
      secret,
      serviceId: cfg.serviceId || BUILD_BUDS_SERVICE_ID,
      keyId: cfg.outboundKeyId,
    });

    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...signedHeaders,
    };
    if (serializedBody) {
      headers['Content-Type'] = 'application/json';
    }
    if (params.idempotencyKey) {
      headers['Idempotency-Key'] = params.idempotencyKey;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetcher(targetUrl, {
        method: params.method,
        headers,
        body: serializedBody || undefined,
        signal: controller.signal,
      });
      clearTimeout(timer);

      const parsed = (await response.json().catch(() => ({}))) as T & {
        error?: string;
        message?: string;
      };

      if (response.ok) {
        if (!params.fetchImpl) {
          await markVerifiedJaystarblissCommunication();
        }
        return {
          ok: true,
          status: response.status,
          data: parsed,
          retriesUsed,
        };
      }

      if (attempt < maxRetries && shouldRetryStatus(response.status)) {
        retriesUsed += 1;
        await sleep(250 * Math.pow(3, attempt));
        continue;
      }

      return {
        ok: false,
        status: response.status,
        data: parsed,
        retriesUsed,
        error:
          parsed?.error ||
          parsed?.message ||
          `Jaystarbliss API returned HTTP ${response.status}`,
      };
    } catch (err) {
      clearTimeout(timer);
      if (attempt < maxRetries) {
        retriesUsed += 1;
        await sleep(250 * Math.pow(3, attempt));
        continue;
      }
      return {
        ok: false,
        status: 502,
        retriesUsed,
        error:
          err instanceof Error
            ? `Unable to reach Jaystarbliss Integration API: ${err.message}`
            : 'Unable to reach Jaystarbliss Integration API.',
      };
    }
  }

  return {
    ok: false,
    status: 502,
    retriesUsed,
    error: 'Jaystarbliss Integration API request failed after retries.',
  };
}

export interface JaystarblissSsoExchangeResponse {
  jaystarblissStudentId: string;
  displayName?: string;
  approvedPublicityPreference?: PublicityAttributionPreference;
  email?: string;
  schoolId?: string;
  schoolName?: string;
  identityStatus: StudentEntitlementState;
  privateHubAccess: boolean;
  explicitPrivateHubGrant?: boolean;
  schoolAffiliationOnly?: boolean;
  publicityPermission?: PublicityPermissionStatus;
  publicityConsentEvidence?: PublicityConsentEvidence;
  verifiedAt?: string;
  entitlementLastUpdatedAt?: string;
}

export async function exchangeJaystarblissSsoCode(params: {
  code: string;
  redirectUri: string;
  state: string;
  nonce: string;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissSsoExchangeResponse>> {
  return jaystarblissSignedRequest<JaystarblissSsoExchangeResponse>({
    method: 'POST',
    path: `/api/${ECOSYSTEM_API_VERSION}/integrations/build-buds/sso/exchange`,
    body: {
      code: params.code,
      redirectUri: params.redirectUri,
      state: params.state,
      nonce: params.nonce,
    },
    maxRetries: 0, // Authorization codes are single-use (60s); never retry code exchange
    fetchImpl: params.fetchImpl,
  });
}

export interface JaystarblissAuthorizePostResponse {
  authorized: boolean;
  jaystarblissStudentId: string;
  identityStatus: StudentEntitlementState;
  privateHubAccess: boolean;
  explicitPrivateHubGrant?: boolean;
  schoolAffiliationOnly?: boolean;
  schoolId?: string;
  schoolName?: string;
  publicityPermission?: PublicityPermissionStatus;
  approvedPublicityPreference?: PublicityAttributionPreference;
  publicityConsentEvidence?: PublicityConsentEvidence;
  entitlementLastUpdatedAt?: string;
  reason?: string;
}

/**
 * Performs a fresh, authoritative Private Hub posting eligibility check with Jaystarbliss Studios.
 * Strictly requires `authorized === true`, `privateHubAccess === true`,
 * `identityStatus === 'active_private_hub'`, and denies school-affiliation-only accounts.
 */
export async function authorizeStudentPostWithJaystarbliss(params: {
  jaystarblissStudentId: string;
  buildBudsUid: string;
  action: 'publish_post' | 'submit_showcase' | 'upload_student_media';
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissAuthorizePostResponse>> {
  const res = await jaystarblissSignedRequest<JaystarblissAuthorizePostResponse>({
    method: 'POST',
    path: `/api/${ECOSYSTEM_API_VERSION}/integrations/build-buds/students/authorize-post`,
    body: {
      jaystarblissStudentId: params.jaystarblissStudentId,
      buildBudsUid: params.buildBudsUid,
      action: params.action,
    },
    maxRetries: 1,
    fetchImpl: params.fetchImpl,
  });

  if (res.ok && res.data) {
    // Enforce strict 4-state entitlement rule + explicit Private Hub grant invariant
    const strictlyAuthorized =
      res.data.authorized === true &&
      res.data.privateHubAccess === true &&
      res.data.identityStatus === 'active_private_hub' &&
      res.data.explicitPrivateHubGrant !== false &&
      res.data.schoolAffiliationOnly !== true;

    res.data = {
      ...res.data,
      authorized: strictlyAuthorized,
      privateHubAccess: strictlyAuthorized,
      ...(!strictlyAuthorized && !res.data.reason
        ? {
            reason:
              res.data.schoolAffiliationOnly === true || res.data.explicitPrivateHubGrant === false
                ? 'Official school affiliation alone does not grant Build Buds Private Hub access.'
                : 'Active Jaystarbliss Private Hub entitlement is required.',
          }
        : {}),
    };
  }

  return res;
}

export interface JaystarblissSchoolsSyncResponse {
  schools: Array<{
    id?: string;
    name?: string;
    schoolId?: string;
    schoolName?: string;
    logoUrl?: string | null;
    location?: string | { address?: string | null; city?: string | null; state?: string | null };
    affiliationStatus?: string;
    updatedAt?: string;
    sourceSystem?: string;
  }>;
  pagination?: { limit: number; hasMore: boolean; nextCursor: string | null; returnedCount: number };
  syncMeta?: { updatedSince: string | null; includeInactive: boolean; generatedAt: string };
  // Legacy response fields remain optional during staged rollout.
  syncedAt?: string;
  hasMore?: boolean;
  nextCursor?: string | null;
}

export async function fetchOfficialSchoolsFromJaystarbliss(params?: {
  since?: string;
  cursor?: string;
  limit?: number;
  includeInactive?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissSchoolsSyncResponse>> {
  const qs = new URLSearchParams();
  if (params?.since) qs.set('updatedSince', params.since);
  if (params?.cursor) qs.set('cursor', params.cursor);
  if (typeof params?.limit === 'number' && params.limit > 0) {
    qs.set('limit', String(Math.min(Math.floor(params.limit), 100)));
  }
  qs.set('includeInactive', String(params?.includeInactive !== false));
  const query = qs.toString() ? '?' + qs.toString() : '';
  return jaystarblissSignedRequest<JaystarblissSchoolsSyncResponse>({
    method: 'GET',
    path: '/api/' + ECOSYSTEM_API_VERSION + '/integrations/build-buds/schools' + query,
    maxRetries: 2,
    fetchImpl: params?.fetchImpl,
  });
}

export function normalizeOfficialSchoolRecord(raw: {
  id?: string;
  name?: string;
  schoolId?: string;
  schoolName?: string;
  logoUrl?: string | null;
  location?: string | { address?: string | null; city?: string | null; state?: string | null };
  affiliationStatus?: string;
  updatedAt?: string;
}): OfficialAffiliatedSchool | null {
  const id = String(raw.schoolId || raw.id || '').trim();
  const name = String(raw.schoolName || raw.name || '').trim().replace(/\\s+/g, ' ');
  if (!id || !name) return null;

  const statusRaw = String(raw.affiliationStatus || 'active').trim().toLowerCase();
  const affiliationStatus: OfficialAffiliatedSchool['affiliationStatus'] | null =
    ['suspended', 'suspended_or_revoked'].includes(statusRaw)
      ? 'suspended'
      : ['deaffiliated', 'de-affiliated', 'de_affiliated', 'terminated', 'revoked', 'inactive'].includes(statusRaw)
        ? 'deaffiliated'
        : ['active', 'approved_active', 'approved', 'reactivated'].includes(statusRaw)
          ? 'active'
          : null;
  // Never silently promote an unknown upstream status to active.
  if (!affiliationStatus) return null;

  const rawLocation = raw.location;
  const location = typeof rawLocation === 'string'
    ? rawLocation.trim()
    : rawLocation && typeof rawLocation === 'object'
      ? [rawLocation.address, rawLocation.city, rawLocation.state]
          .map((part) => String(part || '').trim())
          .filter(Boolean)
          .join(', ')
      : '';
  const nowIso = new Date().toISOString();
  return {
    id,
    name,
    logoUrl: raw.logoUrl ? String(raw.logoUrl).trim() : '',
    location,
    affiliationStatus,
    source: 'jaystarbliss_official',
    syncedAt: nowIso,
    updatedAt: raw.updatedAt || nowIso,
  };
}



export interface JaystarblissShowcaseForwardRequestPayload {
  sourceApplication: 'build-buds';
  idempotencyKey: string;
  sourceProjectId: string;
  buildBudsProjectId: string;
  sourceProjectUrl: string;
  title: string;
  summary: string;
  description: string;
  category: string;
  tags: string[];
  student: {
    jaystarblissStudentId: string;
    buildBudsUid: string;
    approvedDisplayName: string;
    approvedPublicityPreference: PublicityAttributionPreference;
    publicityPermission: PublicityPermissionStatus;
    publicityConsentEvidence: PublicityConsentEvidence;
    schoolId?: string;
    schoolName?: string;
  };
  mediaAssets: ShowcaseForwardMediaRef[];
  links: {
    buildBudsUrl: string;
    websiteUrl?: string;
    gameUrl?: string;
    githubUrl?: string;
  };
  editorialNote?: string;
  forwardedBy: {
    adminUid: string;
    adminEmail: string;
  };
  autoPublish: false; // Strictly NEVER auto-publish on main website
}

export interface JaystarblissShowcaseForwardResponse {
  submissionId: string;
  sourceProjectId?: string;
  status: ShowcaseForwardStatus;
  reviewerResponse?: string;
  publishedUrl?: string;
  publishedAt?: string;
  updatedAt?: string;
}

export async function submitProjectToJaystarblissShowcase(params: {
  payload: JaystarblissShowcaseForwardRequestPayload;
  idempotencyKey: string;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissShowcaseForwardResponse>> {
  return jaystarblissSignedRequest<JaystarblissShowcaseForwardResponse>({
    method: 'POST',
    path: `/api/${ECOSYSTEM_API_VERSION}/integrations/build-buds/showcase-submissions`,
    body: {
      ...params.payload,
      idempotencyKey: params.idempotencyKey,
      autoPublish: false,
    },
    idempotencyKey: params.idempotencyKey,
    maxRetries: 2,
    fetchImpl: params.fetchImpl,
  });
}

export async function fetchShowcaseStatusFromJaystarbliss(params: {
  externalSubmissionId: string;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissShowcaseForwardResponse>> {
  const safeId = encodeURIComponent(params.externalSubmissionId.trim());
  return jaystarblissSignedRequest<JaystarblissShowcaseForwardResponse>({
    method: 'GET',
    path: `/api/${ECOSYSTEM_API_VERSION}/integrations/build-buds/showcase-submissions/${safeId}`,
    maxRetries: 1,
    fetchImpl: params.fetchImpl,
  });
}

export interface JaystarblissStudentSearchApiItem {
  jaystarblissStudentId: string;
  studentId?: string;
  fullName?: string;
  displayName?: string;
  schoolId?: string;
  schoolName?: string;
  email?: string;
  maskedEmail?: string;
  verificationStatus?: string;
  identityStatus?: StudentEntitlementState;
  alreadyLinked?: boolean;
  existingLinkStatus?: string;
}

export interface JaystarblissStudentSearchApiResponse {
  students?: JaystarblissStudentSearchApiItem[];
  results?: JaystarblissStudentSearchApiItem[];
}

export async function searchJaystarblissStudents(params: {
  query: string;
  searchBy?: 'auto' | 'student_id' | 'name' | 'email' | 'school';
  schoolId?: string;
  limit?: number;
  requestedByAdminId?: string;
  requestedByAdminName?: string;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissStudentSearchApiResponse>> {
  const searchType = params.searchBy === 'student_id' || params.searchBy === 'email' || params.searchBy === 'name'
    ? params.searchBy
    : 'auto';
  return jaystarblissSignedRequest<JaystarblissStudentSearchApiResponse>({
    method: 'POST',
    path: '/api/' + ECOSYSTEM_API_VERSION + '/integrations/build-buds/students/search',
    body: {
      query: params.query.trim(),
      searchType,
      ...(params.schoolId?.trim() ? { schoolId: params.schoolId.trim() } : {}),
      limit: Math.min(Math.max(params.limit ?? 10, 1), 10),
      ...(params.requestedByAdminId ? { requestedByAdminId: params.requestedByAdminId } : {}),
      ...(params.requestedByAdminName ? { requestedByAdminName: params.requestedByAdminName } : {}),
    },
    maxRetries: 1,
    fetchImpl: params.fetchImpl,
  });
}



export interface JaystarblissIdentityLinkRequestApiPayload {
  requestId: string;
  idempotencyKey: string;
  buildBudsUid: string;
  buildBudsDisplayName?: string;
  buildBudsEmailMasked?: string;
  jaystarblissStudentId: string;
  schoolId?: string;
  schoolName?: string;
  requestedByAdminUid: string;
  requestedByAdminEmail: string;
  requestedByAdminName?: string;
  adminNote?: string;
}

export interface JaystarblissIdentityLinkRequestApiResponse {
  requestId: string;
  externalRequestId?: string;
  status: 'PENDING_JAYSTARBLISS_APPROVAL' | 'APPROVED_SYNC_PENDING' | 'REJECTED';
  message?: string;
}

export async function submitIdentityLinkRequestToJaystarbliss(params: {
  payload: JaystarblissIdentityLinkRequestApiPayload;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissIdentityLinkRequestApiResponse>> {
  const response = await jaystarblissSignedRequest<{
    request?: { requestId?: string; status?: JaystarblissIdentityLinkRequestApiResponse['status'] };
    requestId?: string;
    status?: JaystarblissIdentityLinkRequestApiResponse['status'];
    message?: string;
  }>({
    method: 'POST',
    path: '/api/' + ECOSYSTEM_API_VERSION + '/integrations/build-buds/identity-link-requests',
    body: {
      requestId: params.payload.requestId,
      idempotencyKey: params.payload.idempotencyKey,
      buildBudsUid: params.payload.buildBudsUid,
      buildBudsDisplayName: params.payload.buildBudsDisplayName,
      jaystarblissStudentId: params.payload.jaystarblissStudentId,
      schoolId: params.payload.schoolId,
      schoolName: params.payload.schoolName,
      requestedByBuildBudsAdmin: {
        adminId: params.payload.requestedByAdminUid,
        adminName: params.payload.requestedByAdminName || 'Build Buds Administrator',
        adminEmail: params.payload.requestedByAdminEmail,
      },
      verificationEvidence: {
        matchMethod: 'admin_verified_search',
        summary: params.payload.adminNote || 'Existing Build Buds account matched against the official Jaystarbliss student directory.',
        submittedIndicators: ['official_student_directory_match'],
      },
    },
    idempotencyKey: params.payload.idempotencyKey,
    maxRetries: 2,
    fetchImpl: params.fetchImpl,
  });
  if (!response.ok || !response.data) {
    return response as JaystarblissApiResult<JaystarblissIdentityLinkRequestApiResponse>;
  }
  return {
    ...response,
    data: {
      requestId: response.data.request?.requestId || response.data.requestId || params.payload.requestId,
      status: response.data.request?.status || response.data.status || 'PENDING_JAYSTARBLISS_APPROVAL',
      ...(response.data.message ? { message: response.data.message } : {}),
    },
  };
}



export interface JaystarblissIdentityRevokeRequestApiPayload {
  requestId: string;
  idempotencyKey: string;
  buildBudsUid: string;
  jaystarblissStudentId: string;
  reason: string;
  requestedByAdminUid: string;
  requestedByAdminEmail: string;
  requestedByAdminName?: string;
}

export interface JaystarblissIdentityRevokeRequestApiResponse {
  requestId: string;
  externalRequestId?: string;
  status: 'PENDING_JAYSTARBLISS_APPROVAL' | 'REVOKED';
  message?: string;
}

export async function submitIdentityUnlinkRequestToJaystarbliss(params: {
  payload: JaystarblissIdentityRevokeRequestApiPayload;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissIdentityRevokeRequestApiResponse>> {
  const response = await jaystarblissSignedRequest<{
    request?: { requestId?: string; status?: JaystarblissIdentityRevokeRequestApiResponse['status'] };
    requestId?: string;
    status?: JaystarblissIdentityRevokeRequestApiResponse['status'];
    message?: string;
  }>({
    method: 'POST',
    path: '/api/' + ECOSYSTEM_API_VERSION + '/integrations/build-buds/identity-link-revoke-requests',
    body: {
      requestId: params.payload.requestId,
      idempotencyKey: params.payload.idempotencyKey,
      buildBudsUid: params.payload.buildBudsUid,
      jaystarblissStudentId: params.payload.jaystarblissStudentId,
      reason: params.payload.reason,
      requestedByBuildBudsAdmin: {
        adminId: params.payload.requestedByAdminUid,
        adminName: params.payload.requestedByAdminName || 'Build Buds Administrator',
        adminEmail: params.payload.requestedByAdminEmail,
      },
    },
    idempotencyKey: params.payload.idempotencyKey,
    maxRetries: 2,
    fetchImpl: params.fetchImpl,
  });
  if (!response.ok || !response.data) {
    return response as JaystarblissApiResult<JaystarblissIdentityRevokeRequestApiResponse>;
  }
  return {
    ...response,
    data: {
      requestId: response.data.request?.requestId || response.data.requestId || params.payload.requestId,
      status: response.data.request?.status || response.data.status || 'PENDING_JAYSTARBLISS_APPROVAL',
      ...(response.data.message ? { message: response.data.message } : {}),
    },
  };
}

export interface JaystarblissPortalHandoffApiResponse {
  handoffUrl: string;
  expiresAt?: string;
}

export async function initiateJaystarblissPortalHandoff(params: {
  buildBudsUid: string;
  jaystarblissStudentId: string;
  returnTo?: string;
  idempotencyKey: string;
  fetchImpl?: typeof fetch;
}): Promise<JaystarblissApiResult<JaystarblissPortalHandoffApiResponse>> {
  return jaystarblissSignedRequest<JaystarblissPortalHandoffApiResponse>({
    method: 'POST',
    path: `/api/${ECOSYSTEM_API_VERSION}/integrations/build-buds/sso/portal-handoff`,
    body: {
      buildBudsUid: params.buildBudsUid,
      jaystarblissStudentId: params.jaystarblissStudentId,
      ...(params.returnTo ? { returnTo: params.returnTo } : {}),
    },
    idempotencyKey: params.idempotencyKey,
    maxRetries: 0,
    fetchImpl: params.fetchImpl,
  });
}

import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import {
  applyStrictCorsHeaders,
  ECOSYSTEM_API_VERSION,
  ECOSYSTEM_CONTRACT_VERSION,
  getBuildBudsServiceId,
} from '../_lib/ecosystemSecurity.ts';
import {
  getJaystarblissConfigState,
  getRecentInMemoryDiagnostics,
} from '../_lib/jaystarblissClient.ts';
import {
  adminGetDoc,
  adminListCollection,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import { resolveCloudinaryUploadPolicy } from '../cloudinary/signature.ts';
import type {
  IntegrationConnectionSummary,
  IntegrationDiagnosticEvent,
  JaystarblissIdentityLink,
  JaystarblissIdentityLinkRequest,
  JaystarblissShowcaseForward,
  OfficialAffiliatedSchool,
} from '../../src/types/ecosystem.ts';

const SCHOOL_DIRECTORY_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Computes an honest integration health status:
 * - NEVER reports `connected` merely because env vars exist.
 * - Requires at least one verified authenticated communication (`lastVerifiedCommunicationAt`)
 *   to report `connected`; otherwise reports `configured_unverified`.
 * - Reports `degraded` if required config is incomplete or active sync failures exist.
 */
export function computeHonestIntegrationHealthStatus(params: {
  jaystarblissApiConfigured: boolean;
  firebaseAdminConfigured: boolean;
  cloudinaryConfigured: boolean;
  lastVerifiedCommunicationAt: string | null;
  hasActiveFailure?: boolean;
}): IntegrationConnectionSummary['healthStatus'] {
  if (!params.jaystarblissApiConfigured && !params.firebaseAdminConfigured) {
    return 'waiting_for_configuration';
  }
  if (
    !params.jaystarblissApiConfigured ||
    !params.firebaseAdminConfigured ||
    !params.cloudinaryConfigured
  ) {
    return 'degraded';
  }
  if (!params.lastVerifiedCommunicationAt) {
    return 'configured_unverified';
  }
  if (params.hasActiveFailure) {
    return 'degraded';
  }
  return 'connected';
}

/**
 * Admin Center Ecosystem Status & Diagnostics endpoint (V1.1).
 * Returns honest connection readiness, official school directory sync state, showcase forwarding list,
 * and recent integration diagnostics without ever exposing raw secrets or credentials.
 */
export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (!applyStrictCorsHeaders(req, res, 'GET, OPTIONS')) {
    return res.status(403).json({ error: 'Origin not permitted.' });
  }
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  const verifiedUser = await verifyFirebaseIdTokenOptional(req.headers.authorization);
  if (!verifiedUser || !verifiedUser.isAdmin) {
    return res.status(403).json({ error: 'Authorized Build Buds administrator required.' });
  }

  const jbsCfg = getJaystarblissConfigState();
  const adminReady = isFirestoreAdminConfigured();
  const cloudinaryConfigured = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME?.trim() &&
      process.env.CLOUDINARY_API_KEY?.trim() &&
      process.env.CLOUDINARY_API_SECRET?.trim()
  );
  const projectPolicy = resolveCloudinaryUploadPolicy('student_project');
  const profilePolicy = resolveCloudinaryUploadPolicy('profile_media');

  let lastSchoolSyncAt: string | null = null;
  let lastSchoolSyncStatus = 'never_synced';
  let lastSchoolSyncCount = 0;
  let lastSchoolSyncError: string | null = null;
  let lastSchoolSyncErrorAt: string | null = null;
  let lastWebhookReceivedAt: string | null = null;
  let lastWebhookSuccessAt: string | null = null;
  let lastWebhookError: string | null = null;
  let lastWebhookErrorAt: string | null = null;
  let lastEntitlementCheckAt: string | null = null;
  let lastEntitlementError: string | null = null;
  let lastEntitlementErrorAt: string | null = null;
  let lastVerifiedStudentAuthAt: string | null = null;
  let ssoConfirmedAt: string | null = null;
  let lastSsoError: string | null = null;
  let lastSsoErrorAt: string | null = null;
  let lastIdentitySyncError: string | null = null;
  let lastIdentitySyncErrorAt: string | null = null;
  let lastForwardAttemptAt: string | null = null;
  let lastStatisticsServedAt: string | null = null;
  let lastVerifiedCommunicationAt: string | null = null;
  let failedWebhookCount = 0;
  let failedEntitlementCount = 0;
  let failedSchoolSyncCount = 0;
  let failedSsoCount = 0;
  let failedIdentitySyncCount = 0;

  let officialSchools: OfficialAffiliatedSchool[] = [];
  let showcaseForwards: JaystarblissShowcaseForward[] = [];
  let identityLinkRequests: JaystarblissIdentityLinkRequest[] = [];
  let identityLinks: JaystarblissIdentityLink[] = [];
  let diagnostics: IntegrationDiagnosticEvent[] = getRecentInMemoryDiagnostics();

  if (adminReady) {
    try {
      const [statusSnap, schoolsDocs, forwardsDocs, diagDocs, linkReqDocs, linkDocs] =
        await Promise.all([
          adminGetDoc('integrationStatus/jaystarbliss'),
          adminListCollection('officialSchools', { maxDocs: 200 }),
          adminListCollection('jaystarblissShowcaseForwards', { maxDocs: 200 }),
          adminListCollection('integrationDiagnostics', { maxDocs: 60 }),
          adminListCollection('jaystarblissIdentityLinkRequests', { maxDocs: 200 }),
          adminListCollection('jaystarblissIdentityLinks', { maxDocs: 500 }),
        ]);

      if (statusSnap.exists && statusSnap.data) {
        const strOrNull = (val: unknown): string | null =>
          typeof val === 'string' && val.trim() ? val : null;

        lastSchoolSyncAt = strOrNull(statusSnap.data.lastSchoolSyncAt);
        lastSchoolSyncStatus =
          typeof statusSnap.data.lastSchoolSyncStatus === 'string'
            ? statusSnap.data.lastSchoolSyncStatus
            : 'never_synced';
        lastSchoolSyncCount = Number(statusSnap.data.lastSchoolSyncCount) || 0;
        lastSchoolSyncError = strOrNull(statusSnap.data.lastSchoolSyncError);
        lastSchoolSyncErrorAt = strOrNull(statusSnap.data.lastSchoolSyncErrorAt);
        lastWebhookReceivedAt = strOrNull(statusSnap.data.lastWebhookReceivedAt);
        lastWebhookSuccessAt = strOrNull(statusSnap.data.lastWebhookSuccessAt);
        lastWebhookError = strOrNull(statusSnap.data.lastWebhookError);
        lastWebhookErrorAt = strOrNull(statusSnap.data.lastWebhookErrorAt);
        lastEntitlementCheckAt = strOrNull(statusSnap.data.lastEntitlementCheckAt);
        lastEntitlementError = strOrNull(statusSnap.data.lastEntitlementError);
        lastEntitlementErrorAt = strOrNull(statusSnap.data.lastEntitlementErrorAt);
        lastVerifiedStudentAuthAt = strOrNull(statusSnap.data.lastVerifiedStudentAuthAt);
        ssoConfirmedAt = strOrNull(statusSnap.data.ssoConfirmedAt) || lastVerifiedStudentAuthAt;
        lastSsoError = strOrNull(statusSnap.data.lastSsoError);
        lastSsoErrorAt = strOrNull(statusSnap.data.lastSsoErrorAt);
        lastIdentitySyncError = strOrNull(statusSnap.data.lastIdentitySyncError);
        lastIdentitySyncErrorAt = strOrNull(statusSnap.data.lastIdentitySyncErrorAt);
        lastForwardAttemptAt = strOrNull(statusSnap.data.lastForwardAttemptAt);
        lastStatisticsServedAt = strOrNull(statusSnap.data.lastStatisticsServedAt);
        lastVerifiedCommunicationAt = strOrNull(statusSnap.data.lastVerifiedCommunicationAt);
        failedWebhookCount = Number(statusSnap.data.failedWebhookCount) || 0;
        failedEntitlementCount = Number(statusSnap.data.failedEntitlementCount) || 0;
        failedSchoolSyncCount = Number(statusSnap.data.failedSchoolSyncCount) || 0;
        failedSsoCount = Number(statusSnap.data.failedSsoCount) || 0;
        failedIdentitySyncCount = Number(statusSnap.data.failedIdentitySyncCount) || 0;
      }

      officialSchools = schoolsDocs
        .map((d) => ({ ...(d.data as unknown as OfficialAffiliatedSchool), id: d.id }))
        .sort((a, b) => a.name.localeCompare(b.name));

      showcaseForwards = forwardsDocs
        .map((d) => ({ ...(d.data as unknown as JaystarblissShowcaseForward), id: d.id }))
        .sort(
          (a, b) =>
            new Date(b.updatedAt || b.submittedAt).getTime() -
            new Date(a.updatedAt || a.submittedAt).getTime()
        );

      identityLinkRequests = linkReqDocs
        .map((d) => ({ ...(d.data as unknown as JaystarblissIdentityLinkRequest), id: d.id }))
        .sort(
          (a, b) =>
            new Date(b.updatedAt || b.requestedAt).getTime() -
            new Date(a.updatedAt || a.requestedAt).getTime()
        );

      identityLinks = linkDocs.map((d) => ({
        ...(d.data as unknown as JaystarblissIdentityLink),
        uid: d.id,
      }));

      const firestoreDiags = diagDocs.map(
        (d) => ({ ...(d.data as unknown as IntegrationDiagnosticEvent), id: d.id })
      );
      const mergedMap = new Map<string, IntegrationDiagnosticEvent>();
      for (const evt of [...firestoreDiags, ...diagnostics]) {
        mergedMap.set(evt.id, evt);
      }
      diagnostics = Array.from(mergedMap.values())
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .slice(0, 50);
    } catch {
      // Return partial config readiness gracefully
    }
  }

  const pendingIdentityLinkCount = identityLinkRequests.filter(
    (r) => r.status === 'PENDING_JAYSTARBLISS_APPROVAL'
  ).length;
  const approvedSyncPendingCount = identityLinkRequests.filter(
    (r) => r.status === 'APPROVED_SYNC_PENDING'
  ).length;
  const syncFailedIdentityLinkCount = identityLinkRequests.filter(
    (r) => r.status === 'SYNC_FAILED'
  ).length;
  const activeIdentityLinkCount = identityLinks.filter(
    (l) =>
      (!l.linkStatus || l.linkStatus === 'ACTIVE') &&
      l.linkSource !== 'admin_manual_link' &&
      l.identityStatus !== 'suspended_or_revoked'
  ).length;
  const revokedIdentityLinkCount = identityLinks.filter(
    (l) => l.linkStatus === 'REVOKED' || l.identityStatus === 'suspended_or_revoked'
  ).length;

  const failedDiagnosticsCount = diagnostics.filter(
    (d) => d.status === 'failed' || d.status === 'denied'
  ).length;

  const activeOfficialCount = officialSchools.filter(
    (s) => s.affiliationStatus === 'active'
  ).length;
  const lastSchoolSyncMs = lastSchoolSyncAt ? Date.parse(lastSchoolSyncAt) : NaN;
  const schoolDirectoryStale =
    lastSchoolSyncStatus === 'failed' ||
    activeOfficialCount === 0 ||
    !Number.isFinite(lastSchoolSyncMs) ||
    Date.now() - lastSchoolSyncMs > SCHOOL_DIRECTORY_STALE_MS;

  const healthStatus = computeHonestIntegrationHealthStatus({
    jaystarblissApiConfigured: jbsCfg.configured,
    firebaseAdminConfigured: adminReady,
    cloudinaryConfigured,
    lastVerifiedCommunicationAt,
    hasActiveFailure: Boolean(
      lastSchoolSyncError ||
        lastSchoolSyncStatus === 'failed' ||
        syncFailedIdentityLinkCount > 0
    ),
  });

  const connection: IntegrationConnectionSummary = {
    apiVersion: ECOSYSTEM_API_VERSION,
    contractVersion: ECOSYSTEM_CONTRACT_VERSION,
    serviceId: getBuildBudsServiceId(),
    jaystarblissApiConfigured: jbsCfg.configured,
    outboundApiConfigured: jbsCfg.outboundConfigured,
    inboundWebhookConfigured: jbsCfg.inboundWebhookConfigured,
    jaystarblissApiBaseHost: jbsCfg.baseHost,
    hmacSigningConfigured: jbsCfg.hmacSecretConfigured,
    hmacRotationSecretConfigured: jbsCfg.rotationSecretConfigured,
    outboundRotationConfigured: jbsCfg.outboundRotationConfigured,
    inboundWebhookRotationConfigured: jbsCfg.inboundWebhookRotationConfigured,
    outboundKeyConfigured: jbsCfg.outboundKeyConfigured,
    outboundKeyId: jbsCfg.outboundKeyId,
    outboundKeyIdPrevious: jbsCfg.outboundKeyIdPrevious || undefined,
    inboundKeyConfigured: jbsCfg.inboundKeyConfigured,
    inboundKeyId: jbsCfg.inboundKeyId,
    inboundWebhookKeyIdPrevious: jbsCfg.inboundWebhookKeyIdPrevious || undefined,
    inboundKeyIdStrict: jbsCfg.inboundKeyIdStrict,
    ssoStateSecretConfigured: jbsCfg.ssoStateSecretConfigured,
    ssoConfigured: jbsCfg.ssoConfigured,
    firebaseAdminConfigured: adminReady,
    cloudinaryConfigured,
    cloudinaryProjectPreset: projectPolicy.uploadPreset,
    cloudinaryProfilePreset: profilePolicy.uploadPreset,
    lastSchoolSyncAt,
    lastSchoolSyncStatus,
    lastSchoolSyncCount: activeOfficialCount || lastSchoolSyncCount,
    lastSchoolSyncError,
    lastSchoolSyncErrorAt,
    schoolDirectoryStale,
    lastWebhookReceivedAt,
    lastWebhookSuccessAt,
    lastWebhookError,
    lastWebhookErrorAt,
    lastEntitlementCheckAt,
    lastEntitlementError,
    lastEntitlementErrorAt,
    lastVerifiedStudentAuthAt,
    ssoConfirmedAt,
    lastSsoError,
    lastSsoErrorAt,
    lastIdentitySyncError,
    lastIdentitySyncErrorAt,
    lastForwardAttemptAt,
    lastStatisticsServedAt,
    lastVerifiedCommunicationAt,
    failedWebhookCount,
    failedEntitlementCount,
    failedSchoolSyncCount,
    failedSsoCount,
    failedIdentitySyncCount,
    failedDiagnosticsCount,
    pendingIdentityLinkCount,
    approvedSyncPendingCount,
    syncFailedIdentityLinkCount,
    activeIdentityLinkCount,
    revokedIdentityLinkCount,
    healthStatus,
  };

  return res.status(200).json({
    connection,
    officialSchools,
    showcaseForwards,
    identityLinkRequests,
    diagnostics,
  });
}

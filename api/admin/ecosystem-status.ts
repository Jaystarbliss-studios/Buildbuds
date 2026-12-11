import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import {
  applyStrictCorsHeaders,
  ECOSYSTEM_API_VERSION,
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
  JaystarblissShowcaseForward,
  OfficialAffiliatedSchool,
} from '../../src/types/ecosystem.ts';

/**
 * Computes an honest integration health status:
 * - NEVER reports `connected` merely because env vars exist.
 * - Requires at least one verified authenticated communication (`lastVerifiedCommunicationAt`)
 *   to report `connected`; otherwise reports `configured_unverified`.
 */
export function computeHonestIntegrationHealthStatus(params: {
  jaystarblissApiConfigured: boolean;
  firebaseAdminConfigured: boolean;
  cloudinaryConfigured: boolean;
  lastVerifiedCommunicationAt: string | null;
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
  let lastWebhookReceivedAt: string | null = null;
  let lastEntitlementCheckAt: string | null = null;
  let lastForwardAttemptAt: string | null = null;
  let lastStatisticsServedAt: string | null = null;
  let lastVerifiedCommunicationAt: string | null = null;

  let officialSchools: OfficialAffiliatedSchool[] = [];
  let showcaseForwards: JaystarblissShowcaseForward[] = [];
  let diagnostics: IntegrationDiagnosticEvent[] = getRecentInMemoryDiagnostics();

  if (adminReady) {
    try {
      const [statusSnap, schoolsDocs, forwardsDocs, diagDocs] = await Promise.all([
        adminGetDoc('integrationStatus/jaystarbliss'),
        adminListCollection('officialSchools', { maxDocs: 200 }),
        adminListCollection('jaystarblissShowcaseForwards', { maxDocs: 200 }),
        adminListCollection('integrationDiagnostics', { maxDocs: 60 }),
      ]);

      if (statusSnap.exists && statusSnap.data) {
        lastSchoolSyncAt =
          typeof statusSnap.data.lastSchoolSyncAt === 'string'
            ? statusSnap.data.lastSchoolSyncAt
            : null;
        lastSchoolSyncStatus =
          typeof statusSnap.data.lastSchoolSyncStatus === 'string'
            ? statusSnap.data.lastSchoolSyncStatus
            : 'never_synced';
        lastSchoolSyncCount = Number(statusSnap.data.lastSchoolSyncCount) || 0;
        lastWebhookReceivedAt =
          typeof statusSnap.data.lastWebhookReceivedAt === 'string'
            ? statusSnap.data.lastWebhookReceivedAt
            : null;
        lastEntitlementCheckAt =
          typeof statusSnap.data.lastEntitlementCheckAt === 'string'
            ? statusSnap.data.lastEntitlementCheckAt
            : null;
        lastForwardAttemptAt =
          typeof statusSnap.data.lastForwardAttemptAt === 'string'
            ? statusSnap.data.lastForwardAttemptAt
            : null;
        lastStatisticsServedAt =
          typeof statusSnap.data.lastStatisticsServedAt === 'string'
            ? statusSnap.data.lastStatisticsServedAt
            : null;
        lastVerifiedCommunicationAt =
          typeof statusSnap.data.lastVerifiedCommunicationAt === 'string'
            ? statusSnap.data.lastVerifiedCommunicationAt
            : null;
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

  const failedDiagnosticsCount = diagnostics.filter(
    (d) => d.status === 'failed' || d.status === 'denied'
  ).length;

  const healthStatus = computeHonestIntegrationHealthStatus({
    jaystarblissApiConfigured: jbsCfg.configured,
    firebaseAdminConfigured: adminReady,
    cloudinaryConfigured,
    lastVerifiedCommunicationAt,
  });

  const connection: IntegrationConnectionSummary = {
    apiVersion: ECOSYSTEM_API_VERSION,
    serviceId: getBuildBudsServiceId(),
    jaystarblissApiConfigured: jbsCfg.configured,
    jaystarblissApiBaseHost: jbsCfg.baseHost,
    hmacSigningConfigured: jbsCfg.hmacSecretConfigured,
    hmacRotationSecretConfigured: jbsCfg.rotationSecretConfigured,
    ssoConfigured: jbsCfg.ssoConfigured,
    firebaseAdminConfigured: adminReady,
    cloudinaryConfigured,
    cloudinaryProjectPreset: projectPolicy.uploadPreset,
    cloudinaryProfilePreset: profilePolicy.uploadPreset,
    lastSchoolSyncAt,
    lastSchoolSyncStatus,
    lastSchoolSyncCount:
      officialSchools.filter((s) => s.affiliationStatus === 'active').length || lastSchoolSyncCount,
    lastWebhookReceivedAt,
    lastEntitlementCheckAt,
    lastForwardAttemptAt,
    lastStatisticsServedAt,
    lastVerifiedCommunicationAt,
    failedDiagnosticsCount,
    healthStatus,
  };

  return res.status(200).json({
    connection,
    officialSchools,
    showcaseForwards,
    diagnostics,
  });
}

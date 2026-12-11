import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import {
  fetchOfficialSchoolsFromJaystarbliss,
  normalizeOfficialSchoolRecord,
  recordIntegrationDiagnostic,
} from '../_lib/jaystarblissClient.ts';
import {
  adminGetDoc,
  adminListCollection,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import type { OfficialAffiliatedSchool } from '../../src/types/ecosystem.ts';

function parseBody(body: unknown): Record<string, unknown> {
  if (!body) return {};
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return typeof body === 'object' ? (body as Record<string, unknown>) : {};
}

/**
 * Syncs official affiliated schools from Jaystarbliss Studios (`GET /api/v1/integrations/build-buds/schools`).
 * - Supports full or incremental (`since`) synchronization.
 * - Uses stable Jaystarbliss school IDs (`officialSchools/{schoolId}`) to prevent duplicates.
 * - Preserves historical project references when a school is suspended or de-affiliated (never deletes historical docs).
 */
export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (!applyStrictCorsHeaders(req, res, 'POST, OPTIONS')) {
    return res.status(403).json({ error: 'Origin not permitted.' });
  }
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  const verifiedUser = await verifyFirebaseIdTokenOptional(req.headers.authorization);
  if (!verifiedUser || !verifiedUser.isAdmin) {
    return res.status(403).json({ error: 'Authorized Build Buds administrator required.' });
  }

  const rl = checkRateLimit(`school_sync:${verifiedUser.uid}`, 10, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Sync rate limit reached. Please wait a minute.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Server Firestore Admin credentials (FB_ADMIN_SERVICE_ACCOUNT_JSON) are not configured.',
    });
  }

  const body = parseBody(req.body);
  const mode = body.mode === 'incremental' ? 'incremental' : 'full';
  let since: string | undefined;

  if (mode === 'incremental') {
    const statusSnap = await adminGetDoc('integrationStatus/jaystarbliss');
    if (statusSnap.exists && typeof statusSnap.data?.lastSchoolSyncAt === 'string') {
      since = statusSnap.data.lastSchoolSyncAt;
    }
  }

  const fetchRes = await fetchOfficialSchoolsFromJaystarbliss({ since });
  const nowIso = new Date().toISOString();

  if (!fetchRes.ok || !fetchRes.data) {
    await recordIntegrationDiagnostic({
      category: 'school_sync',
      action: `sync_${mode}`,
      status: fetchRes.notConfigured ? 'not_configured' : 'failed',
      httpStatus: fetchRes.status,
      retryCount: fetchRes.retriesUsed,
      actorUid: verifiedUser.uid,
      message: fetchRes.error || 'Failed to fetch official schools from Jaystarbliss Studios.',
    });
    return res.status(fetchRes.status).json({
      error: fetchRes.error || 'Could not sync official schools from Jaystarbliss Studios.',
      notConfigured: Boolean(fetchRes.notConfigured),
    });
  }

  const rawSchools = Array.isArray(fetchRes.data.schools) ? fetchRes.data.schools : [];
  const normalizedList: OfficialAffiliatedSchool[] = [];
  const seenIds = new Set<string>();

  for (const item of rawSchools) {
    const normalized = normalizeOfficialSchoolRecord(item);
    if (!normalized) continue;
    if (seenIds.has(normalized.id)) continue;
    seenIds.add(normalized.id);
    normalizedList.push(normalized);
    await adminSetDoc(
      `officialSchools/${normalized.id}`,
      normalized as unknown as Record<string, unknown>
    );
  }

  // Count active official schools currently stored
  const storedSchools = await adminListCollection('officialSchools', { maxDocs: 500 });
  const activeCount = storedSchools.filter((d) => d.data.affiliationStatus === 'active').length;

  await adminSetDoc(
    'integrationStatus/jaystarbliss',
    {
      lastSchoolSyncAt: fetchRes.data.syncedAt || nowIso,
      lastSchoolSyncStatus: 'success',
      lastSchoolSyncMode: mode,
      lastSchoolSyncCount: activeCount,
      updatedAt: nowIso,
    },
    { merge: true }
  );

  await recordIntegrationDiagnostic({
    category: 'school_sync',
    action: `sync_${mode}`,
    status: 'success',
    httpStatus: 200,
    retryCount: fetchRes.retriesUsed,
    actorUid: verifiedUser.uid,
    message: `Synchronized ${normalizedList.length} official Jaystarbliss school record(s) (${activeCount} active).`,
  });

  return res.status(200).json({
    synced: normalizedList.length,
    activeOfficialSchools: activeCount,
    mode,
    syncedAt: fetchRes.data.syncedAt || nowIso,
    schools: normalizedList,
  });
}

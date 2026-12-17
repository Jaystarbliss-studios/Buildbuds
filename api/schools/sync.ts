import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import {
  fetchOfficialSchoolsFromJaystarbliss,
  markVerifiedJaystarblissCommunication,
  normalizeOfficialSchoolRecord,
  recordIntegrationDiagnostic,
  recordIntegrationFailureCounter,
  type JaystarblissApiResult,
  type JaystarblissSchoolsSyncResponse,
} from '../_lib/jaystarblissClient.ts';
import {
  adminGetDoc,
  adminListCollection,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import type { OfficialAffiliatedSchool } from '../../src/types/ecosystem.ts';

const MAX_SYNC_PAGES = 50;
const DEFAULT_PAGE_LIMIT = 100;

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

export async function fetchAllPaginatedOfficialSchools(params: {
  since?: string;
  limit?: number;
  maxPages?: number;
  fetchPage?: (args: {
    since?: string;
    cursor?: string;
    limit?: number;
  }) => Promise<JaystarblissApiResult<JaystarblissSchoolsSyncResponse>>;
}): Promise<{
  ok: boolean;
  status: number;
  error?: string;
  notConfigured?: boolean;
  retriesUsed: number;
  pagesFetched: number;
  syncedAt: string;
  schools: OfficialAffiliatedSchool[];
}> {
  const fetchPage = params.fetchPage || fetchOfficialSchoolsFromJaystarbliss;
  const maxPages = Math.min(Math.max(params.maxPages ?? MAX_SYNC_PAGES, 1), MAX_SYNC_PAGES);
  const limit = params.limit ?? DEFAULT_PAGE_LIMIT;

  const schoolsById = new Map<string, OfficialAffiliatedSchool>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let pagesFetched = 0;
  let totalRetries = 0;
  let latestSyncedAt = new Date().toISOString();

  while (pagesFetched < maxPages) {
    const pageRes = await fetchPage({
      since: params.since,
      cursor,
      limit,
    });
    totalRetries += pageRes.retriesUsed;

    if (!pageRes.ok || !pageRes.data) {
      return {
        ok: false,
        status: pageRes.status,
        error: pageRes.error || 'Failed to fetch official schools from Jaystarbliss Studios.',
        notConfigured: pageRes.notConfigured,
        retriesUsed: totalRetries,
        pagesFetched,
        syncedAt: latestSyncedAt,
        schools: Array.from(schoolsById.values()),
      };
    }

    pagesFetched += 1;
     const generatedAt = pageRes.data.syncMeta?.generatedAt || pageRes.data.syncedAt;
    if (generatedAt) latestSyncedAt = generatedAt;

    const rawSchools = Array.isArray(pageRes.data.schools) ? pageRes.data.schools : [];
    for (const item of rawSchools) {
      const normalized = normalizeOfficialSchoolRecord(item);
      if (!normalized) continue;
      schoolsById.set(normalized.id, normalized);
    }

    // V1.1 nests cursor pagination under `pagination`; accept legacy top-level fields too.
    const nextCursorRaw = pageRes.data.pagination?.nextCursor ?? pageRes.data.nextCursor;
    const nextCursor =
      typeof nextCursorRaw === 'string' && nextCursorRaw.trim()
        ? nextCursorRaw.trim()
        : undefined;
    const hasMore = pageRes.data.pagination?.hasMore ?? pageRes.data.hasMore ?? false;

    if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return {
    ok: true,
    status: 200,
    retriesUsed: totalRetries,
    pagesFetched,
    syncedAt: latestSyncedAt,
    schools: Array.from(schoolsById.values()),
  };
}

/**
 * Syncs official affiliated schools from Jaystarbliss Studios (`GET /api/v1/integrations/build-buds/schools`).
 * - Supports full or incremental (`since`) synchronization with full cursor pagination.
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

  const syncRes = await fetchAllPaginatedOfficialSchools({ since });
  const nowIso = new Date().toISOString();

  if (!syncRes.ok) {
    const errMsg = syncRes.error || 'Failed to fetch official schools from Jaystarbliss Studios.';
    await recordIntegrationDiagnostic({
      category: 'school_sync',
      action: `sync_${mode}`,
      status: syncRes.notConfigured ? 'not_configured' : 'failed',
      httpStatus: syncRes.status,
      retryCount: syncRes.retriesUsed,
      actorUid: verifiedUser.uid,
      message: errMsg,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedSchoolSyncCount',
      extraFields: {
        lastSchoolSyncStatus: syncRes.notConfigured ? 'not_configured' : 'failed',
        lastSchoolSyncError: errMsg,
        lastSchoolSyncErrorAt: nowIso,
      },
    });
    return res.status(syncRes.status).json({
      error: syncRes.error || 'Could not sync official schools from Jaystarbliss Studios.',
      notConfigured: Boolean(syncRes.notConfigured),
    });
  }

  for (const normalized of syncRes.schools) {
    await adminSetDoc(
      `officialSchools/${normalized.id}`,
      normalized as unknown as Record<string, unknown>,
      { merge: true }
    );
  }

  const storedSchools = await adminListCollection('officialSchools', { maxDocs: 500 });
  const activeCount = storedSchools.filter((d) => d.data.affiliationStatus === 'active').length;

  await markVerifiedJaystarblissCommunication({
    lastSchoolSyncAt: syncRes.syncedAt || nowIso,
    lastSchoolSyncStatus: 'success',
    lastSchoolSyncMode: mode,
    lastSchoolSyncCount: activeCount,
    lastSchoolSyncError: null,
    lastSchoolSyncErrorAt: null,
  });

  await recordIntegrationDiagnostic({
    category: 'school_sync',
    action: `sync_${mode}`,
    status: 'success',
    httpStatus: 200,
    retryCount: syncRes.retriesUsed,
    actorUid: verifiedUser.uid,
    message: `Synchronized ${syncRes.schools.length} official Jaystarbliss school record(s) across ${syncRes.pagesFetched} page(s) (${activeCount} active).`,
  });

  return res.status(200).json({
    synced: syncRes.schools.length,
    pagesFetched: syncRes.pagesFetched,
    activeOfficialSchools: activeCount,
    mode,
    syncedAt: syncRes.syncedAt || nowIso,
    schools: syncRes.schools,
  });
}

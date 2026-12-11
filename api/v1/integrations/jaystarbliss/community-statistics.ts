import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  ECOSYSTEM_API_VERSION,
  JAYSTARBLISS_SERVICE_ID,
  verifyServiceRequestSignaturePersistent,
} from '../../../_lib/ecosystemSecurity.ts';
import { adminListCollection, isFirestoreAdminConfigured } from '../../../_lib/firestoreAdmin.ts';
import {
  markVerifiedJaystarblissCommunication,
  recordIntegrationDiagnostic,
} from '../../../_lib/jaystarblissClient.ts';
import type {
  AffiliatedSchoolParticipationMetric,
  CommunityStatisticsPayload,
  OfficialAffiliatedSchool,
} from '../../../../src/types/ecosystem.ts';

function parseIsoMillis(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/**
 * Pure aggregation helper (zero PII, zero private messages, zero fake statistics).
 * Exported for deterministic unit testing.
 */
export function computeCommunityStatisticsAggregate(params: {
  users: Array<Record<string, unknown>>;
  publicPosts: Array<Record<string, unknown>>;
  showcaseForwards: Array<Record<string, unknown>>;
  officialSchools: Array<Record<string, unknown>>;
  messagesCount: number;
  nowMs?: number;
}): CommunityStatisticsPayload {
  const nowMs = params.nowMs ?? Date.now();
  const cutoff7d = nowMs - 7 * 24 * 60 * 60 * 1000;
  const cutoff30d = nowMs - 30 * 24 * 60 * 60 * 1000;

  const activeUserIds30d = new Set<string>();
  let newBuilders7d = 0;
  let newBuilders30d = 0;

  const officialById = new Map<string, OfficialAffiliatedSchool>();
  const officialByLowerName = new Map<string, OfficialAffiliatedSchool>();
  for (const s of params.officialSchools) {
    const school = s as unknown as OfficialAffiliatedSchool;
    if (school.affiliationStatus !== 'active' || !school.name) continue;
    if (school.id) officialById.set(school.id, school);
    officialByLowerName.set(school.name.trim().toLowerCase(), school);
  }

  const schoolMetricsMap = new Map<string, AffiliatedSchoolParticipationMetric>();
  for (const school of officialByLowerName.values()) {
    schoolMetricsMap.set(school.name.trim().toLowerCase(), {
      schoolId: school.id,
      schoolName: school.name,
      builderCount: 0,
      projectCount: 0,
      officialAffiliated: true,
    });
  }

  const userSchoolLowerByUid = new Map<string, string>();
  let totalRegisteredBuilders = 0;

  for (const u of params.users) {
    if (u.status === 'banned') continue;
    totalRegisteredBuilders += 1;
    const uid = String(u.uid || '');
    const createdMs = parseIsoMillis(u.createdAt);
    const updatedMs = parseIsoMillis(u.updatedAt);

    if (createdMs >= cutoff7d) newBuilders7d += 1;
    if (createdMs >= cutoff30d) newBuilders30d += 1;
    if (uid && (updatedMs >= cutoff30d || createdMs >= cutoff30d)) {
      activeUserIds30d.add(uid);
    }

    const schoolName = typeof u.schoolName === 'string' ? u.schoolName.trim() : '';
    if (schoolName) {
      const lower = schoolName.toLowerCase();
      if (officialByLowerName.has(lower)) {
        const entry = schoolMetricsMap.get(lower)!;
        entry.builderCount += 1;
        if (uid) userSchoolLowerByUid.set(uid, lower);
      }
    }
  }

  let totalPublishedStudentProjects = 0;
  let publishedProjects7d = 0;
  let publishedProjects30d = 0;
  let totalPublicReactions = 0;
  let totalPublicComments = 0;

  for (const p of params.publicPosts) {
    if (p.status !== 'published') continue;
    totalPublishedStudentProjects += 1;
    const createdMs = parseIsoMillis(p.createdAt);
    if (createdMs >= cutoff7d) publishedProjects7d += 1;
    if (createdMs >= cutoff30d) publishedProjects30d += 1;

    const authorId = String(p.authorId || '');
    if (authorId && createdMs >= cutoff30d) {
      activeUserIds30d.add(authorId);
    }

    totalPublicReactions += Number(p.totalReactions) || 0;
    totalPublicComments += Number(p.commentCount) || 0;

    const authorSchoolLower = userSchoolLowerByUid.get(authorId);
    if (authorSchoolLower && schoolMetricsMap.has(authorSchoolLower)) {
      schoolMetricsMap.get(authorSchoolLower)!.projectCount += 1;
    }
  }

  const totalApprovedShowcasedProjects = params.showcaseForwards.filter(
    (f) => f.status === 'approved' || f.status === 'published'
  ).length;

  const affiliatedSchoolParticipation = Array.from(schoolMetricsMap.values()).sort(
    (a, b) => b.builderCount - a.builderCount || a.schoolName.localeCompare(b.schoolName)
  );

  return {
    apiVersion: ECOSYSTEM_API_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    metrics: {
      totalRegisteredBuilders,
      activeBuilders30d: activeUserIds30d.size,
      activeBuildersWindowDays: 30,
      activeBuildersDefinition:
        'Unique non-banned builders who created/updated a profile or published a project within the last 30 days.',
      totalPublishedStudentProjects,
      totalApprovedShowcasedProjects,
      totalCommunityMessages: Math.max(0, params.messagesCount),
      totalPublicReactions,
      totalPublicComments,
      affiliatedSchoolParticipation,
      trends: {
        last7Days: {
          newBuilders: newBuilders7d,
          publishedProjects: publishedProjects7d,
        },
        last30Days: {
          newBuilders: newBuilders30d,
          publishedProjects: publishedProjects30d,
        },
      },
    },
  };
}

/**
 * Authenticated Versioned Community Statistics API (V1.1).
 * Route: GET /api/v1/integrations/jaystarbliss/community-statistics
 * Auth: Canonical V1.1 HMAC-SHA256 headers (`X-JBS-Service-Id: jaystarbliss-studios`).
 * Strictly returns real aggregate metrics only — zero private messages, zero student PII.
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

  const rl = checkRateLimit('jbs_community_stats', 30, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded.' });
  }

  const sigCheck = await verifyServiceRequestSignaturePersistent({
    headers: req.headers,
    method: 'GET',
    path: '/api/v1/integrations/jaystarbliss/community-statistics',
    rawBody: '',
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    replayNamespace: 'jbs_stats',
  });

  if (!sigCheck.valid) {
    await recordIntegrationDiagnostic({
      category: 'statistics',
      action: 'get_community_statistics',
      status: 'denied',
      httpStatus: 401,
      message: sigCheck.error || 'Rejected unauthenticated community statistics request.',
    });
    return res.status(401).json({ error: sigCheck.error || 'Unauthorized.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Build Buds Firestore Admin credentials are not configured.',
    });
  }

  try {
    const [usersDocs, postsDocs, forwardsDocs, officialSchoolsDocs, messagesDocs] =
      await Promise.all([
        adminListCollection('users', { maxDocs: 2000 }),
        adminListCollection('publicPosts', { maxDocs: 2000 }),
        adminListCollection('jaystarblissShowcaseForwards', { maxDocs: 500 }),
        adminListCollection('officialSchools', { maxDocs: 300 }),
        adminListCollection('messages', { maxDocs: 2000 }),
      ]);

    const payload = computeCommunityStatisticsAggregate({
      users: usersDocs.map((d) => ({ ...d.data, uid: d.id })),
      publicPosts: postsDocs.map((d) => ({ ...d.data, id: d.id })),
      showcaseForwards: forwardsDocs.map((d) => ({ ...d.data, id: d.id })),
      officialSchools: officialSchoolsDocs.map((d) => ({ ...d.data, id: d.id })),
      messagesCount: messagesDocs.length,
    });

    await markVerifiedJaystarblissCommunication({
      lastStatisticsServedAt: payload.generatedAt,
    });

    await recordIntegrationDiagnostic({
      category: 'statistics',
      action: 'get_community_statistics',
      status: 'success',
      httpStatus: 200,
      message: `Served verified aggregate community statistics (builders: ${payload.metrics.totalRegisteredBuilders}, publishedProjects: ${payload.metrics.totalPublishedStudentProjects}).`,
    });

    return res.status(200).json(payload);
  } catch (err) {
    await recordIntegrationDiagnostic({
      category: 'statistics',
      action: 'get_community_statistics',
      status: 'failed',
      httpStatus: 500,
      message: err instanceof Error ? err.message : 'Failed to compute community statistics.',
    });
    return res.status(500).json({ error: 'Failed to aggregate community statistics.' });
  }
}

import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  ECOSYSTEM_API_VERSION,
  JAYSTARBLISS_SERVICE_ID,
  verifyServiceRequestSignaturePersistent,
} from '../../../_lib/ecosystemSecurity.ts';
import {
  adminGetDoc,
  adminListCollection,
  isFirestoreAdminConfigured,
} from '../../../_lib/firestoreAdmin.ts';
import {
  markVerifiedJaystarblissCommunication,
  recordIntegrationDiagnostic,
} from '../../../_lib/jaystarblissClient.ts';
import {
  evaluateStudentPublishingEntitlement,
  type EntitlementDependencies,
} from '../../../_lib/privateHubEntitlement.ts';
import { resolveBuildBudsUidForSso, type SsoLookupDeps } from '../../../sso/jaystarbliss/exchange.ts';
import type { ShareDestinationOption } from '../../../../src/types/ecosystem.ts';

const DEFAULT_STUDENT_SHARE_CHANNELS: Array<{
  id: string;
  name: string;
  description: string;
}> = [
  { id: 'games', name: 'Games', description: 'Share playable games and builds.' },
  { id: 'websites', name: 'Websites', description: 'Share live web apps and pages.' },
  { id: 'videos', name: 'Videos', description: 'Share project demos and walkthroughs.' },
  { id: 'novels', name: 'Novels', description: 'Share creative stories and interactive fiction.' },
  { id: 'general-chat', name: 'General Chat', description: 'Private Student Hub general room.' },
  { id: 'recommendations', name: 'Recommendations', description: 'Share resources and projects.' },
  { id: 'help', name: 'Help', description: 'Ask peers for feedback or debugging help.' },
];

export interface ShareChannelRecord {
  id: string;
  name: string;
  description?: string;
  isLocked?: boolean;
  kickedUserIds?: string[];
}

export interface ShareGroupRecord {
  id: string;
  channelId: string;
  name: string;
  description?: string;
  isPrivate?: boolean;
  memberIds?: string[];
}

/**
 * Pure destination authorization filter (exported for deterministic unit testing).
 * Returns ONLY destinations the student is explicitly permitted to post into:
 * - Never returns locked channels or channels where the student is kicked.
 * - Never returns private sub-groups where the student is not in `memberIds`.
 * - Only returns `community_feed` when the student has active Private Hub publishing entitlement.
 */
export function filterPermittedShareDestinations(params: {
  buildBudsUid: string;
  canPublishToCommunityFeed: boolean;
  channels: ShareChannelRecord[];
  groups: ShareGroupRecord[];
}): ShareDestinationOption[] {
  const { buildBudsUid, canPublishToCommunityFeed, channels, groups } = params;
  const destinations: ShareDestinationOption[] = [];

  if (canPublishToCommunityFeed) {
    destinations.push({
      destinationType: 'community_feed',
      destinationId: 'project-showcases',
      label: 'Public Community Feed — Project Showcases',
      description: 'Publish to the Build Buds public showcase feed (subject to moderation).',
      isPrivate: false,
    });
  }

  const channelMap = new Map<string, ShareChannelRecord>();
  for (const ch of DEFAULT_STUDENT_SHARE_CHANNELS) {
    channelMap.set(ch.id, {
      id: ch.id,
      name: ch.name,
      description: ch.description,
      isLocked: false,
      kickedUserIds: [],
    });
  }
  for (const ch of channels) {
    if (!ch || !ch.id) continue;
    channelMap.set(ch.id, ch);
  }

  const allowedChannelIds = new Set<string>();
  for (const ch of channelMap.values()) {
    // Skip announcement/read-only system channels
    if (ch.id === 'news' || ch.id === 'updates' || ch.id === 'guidelines') continue;
    if (ch.isLocked === true) continue;
    if (Array.isArray(ch.kickedUserIds) && ch.kickedUserIds.includes(buildBudsUid)) continue;

    allowedChannelIds.add(ch.id);
    destinations.push({
      destinationType: 'channel',
      destinationId: ch.id,
      label: `#${ch.name || ch.id}`,
      description: ch.description || undefined,
      isPrivate: false,
    });
  }

  for (const grp of groups) {
    if (!grp || !grp.id || !grp.channelId) continue;
    if (!allowedChannelIds.has(grp.channelId)) continue;
    const isPrivate = grp.isPrivate === true;
    if (isPrivate) {
      const members = Array.isArray(grp.memberIds) ? grp.memberIds : [];
      if (!members.includes(buildBudsUid)) {
        continue;
      }
    }
    const parentChannel = channelMap.get(grp.channelId);
    destinations.push({
      destinationType: 'group',
      destinationId: grp.id,
      channelId: grp.channelId,
      label: `${parentChannel ? `#${parentChannel.name} / ` : ''}${grp.name || grp.id}`,
      description: grp.description || undefined,
      isPrivate,
    });
  }

  return destinations;
}

function parseJsonBody(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
}

export interface ShareDestinationsDeps {
  ssoDeps?: SsoLookupDeps;
  entitlementDeps?: EntitlementDependencies;
  listChannels?: () => Promise<ShareChannelRecord[]>;
  listGroups?: () => Promise<ShareGroupRecord[]>;
  getUserDoc?: (uid: string) => Promise<Record<string, unknown> | null>;
}

/**
 * Core destination discovery logic (exported for direct unit testing).
 */
export async function resolvePermittedShareDestinationsForStudent(params: {
  jaystarblissStudentId: string;
  deps?: ShareDestinationsDeps;
}): Promise<{
  ok: boolean;
  httpStatus: number;
  code?: string;
  error?: string;
  buildBudsUid?: string;
  destinations?: ShareDestinationOption[];
}> {
  const studentId = (params.jaystarblissStudentId || '').trim();
  if (!studentId || studentId.length > 160) {
    return {
      ok: false,
      httpStatus: 400,
      code: 'INVALID_STUDENT_ID',
      error: 'A valid jaystarblissStudentId is required.',
    };
  }

  const resolved = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: studentId,
    deps: params.deps?.ssoDeps,
  });

  if (!resolved.ok || !resolved.buildBudsUid) {
    return {
      ok: false,
      httpStatus: 403,
      code: resolved.code || 'IDENTITY_LINK_REQUIRED',
      error:
        resolved.conflictError ||
        'Student account does not have an active approved Build Buds identity link.',
    };
  }

  const buildBudsUid = resolved.buildBudsUid;
  const userDoc = params.deps?.getUserDoc
    ? await params.deps.getUserDoc(buildBudsUid)
    : (await adminGetDoc(`users/${buildBudsUid}`)).data;

  const entitlement = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: buildBudsUid,
      email: typeof userDoc?.email === 'string' ? userDoc.email : '',
      emailVerified: true,
      displayName: typeof userDoc?.displayName === 'string' ? userDoc.displayName : 'Builder',
      isAdmin: false,
    },
    action: 'publish_post',
    deps: params.deps?.entitlementDeps,
  });

  if (!entitlement.allowed) {
    return {
      ok: false,
      httpStatus: entitlement.httpStatus,
      code: 'PRIVATE_HUB_ENTITLEMENT_REQUIRED',
      error: entitlement.message,
    };
  }

  const channels: ShareChannelRecord[] = params.deps?.listChannels
    ? await params.deps.listChannels()
    : (await adminListCollection('community_channels', { maxDocs: 200 })).map((doc) => ({
        id: doc.id,
        name: String(doc.data.name || doc.id),
        description: typeof doc.data.description === 'string' ? doc.data.description : undefined,
        isLocked: doc.data.isLocked === true,
        kickedUserIds: Array.isArray(doc.data.kickedUserIds)
          ? (doc.data.kickedUserIds as string[])
          : [],
      }));

  const groups: ShareGroupRecord[] = params.deps?.listGroups
    ? await params.deps.listGroups()
    : (await adminListCollection('community_groups', { maxDocs: 500 })).map((doc) => ({
        id: doc.id,
        channelId: String(doc.data.channelId || ''),
        name: String(doc.data.name || doc.id),
        description: typeof doc.data.description === 'string' ? doc.data.description : undefined,
        isPrivate: doc.data.isPrivate === true,
        memberIds: Array.isArray(doc.data.memberIds) ? (doc.data.memberIds as string[]) : [],
      }));

  const destinations = filterPermittedShareDestinations({
    buildBudsUid,
    canPublishToCommunityFeed: entitlement.allowed,
    channels,
    groups,
  });

  return {
    ok: true,
    httpStatus: 200,
    buildBudsUid,
    destinations,
  };
}

/**
 * Authenticated S2S Destination Discovery API (V1.1).
 * Route: GET /api/v1/integrations/jaystarbliss/share-destinations?jaystarblissStudentId=...
 *        (or POST with JSON body { jaystarblissStudentId })
 * Auth: Canonical V1.1 7-line HMAC-SHA256 headers (`X-JBS-Service-Id: jaystarbliss-studios`).
 */
export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (!applyStrictCorsHeaders(req, res, 'GET, POST, OPTIONS')) {
    return res.status(403).json({ error: 'Origin not permitted.' });
  }
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use GET or POST.' });
  }

  const rl = checkRateLimit('jbs_share_destinations', 60, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded.' });
  }

  const method = req.method.toUpperCase();
  const rawBody =
    method === 'GET'
      ? ''
      : typeof req.body === 'string'
        ? req.body
        : req.body
          ? JSON.stringify(req.body)
          : '';

  const sigCheck = await verifyServiceRequestSignaturePersistent({
    headers: req.headers,
    method,
    path: '/api/v1/integrations/jaystarbliss/share-destinations',
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    replayNamespace: 'jbs_share_dest',
  });

  if (!sigCheck.valid) {
    await recordIntegrationDiagnostic({
      category: 'incoming_share',
      action: 'list_share_destinations',
      status: 'denied',
      httpStatus: 401,
      message: sigCheck.error || 'Rejected unauthenticated share-destinations request.',
    });
    return res.status(401).json({ error: sigCheck.error || 'Unauthorized.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Build Buds Firestore Admin credentials are not configured.',
    });
  }

  const parsedBody = method === 'POST' ? parseJsonBody(rawBody) : {};
  const studentId = String(
    req.query?.jaystarblissStudentId || parsedBody.jaystarblissStudentId || ''
  ).trim();

  const result = await resolvePermittedShareDestinationsForStudent({
    jaystarblissStudentId: studentId,
  });

  if (!result.ok) {
    await recordIntegrationDiagnostic({
      category: 'incoming_share',
      action: 'list_share_destinations',
      status: 'denied',
      httpStatus: result.httpStatus,
      message: result.error || 'Share destination discovery denied.',
    });
    return res.status(result.httpStatus).json({
      error: result.error,
      code: result.code,
    });
  }

  await markVerifiedJaystarblissCommunication();

  return res.status(200).json({
    apiVersion: ECOSYSTEM_API_VERSION,
    buildBudsUid: result.buildBudsUid,
    destinations: result.destinations || [],
    generatedAt: new Date().toISOString(),
  });
}

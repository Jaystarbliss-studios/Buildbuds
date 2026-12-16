import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  ECOSYSTEM_API_VERSION,
  JAYSTARBLISS_SERVICE_ID,
  verifyServiceRequestSignaturePersistent,
} from '../../../_lib/ecosystemSecurity.ts';
import {
  adminCreateDocIfAbsent,
  adminGetDoc,
  adminSetDoc,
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
import { validatePublicFetchUrlSyntax } from '../../../link-preview.ts';
import { filterProfanity } from '../../../../src/utils/moderation.ts';
import type { IncomingShareDestinationType, IncomingShareRecord } from '../../../../src/types/ecosystem.ts';
import type { PublicPost } from '../../../../src/types/community.ts';

const CANONICAL_BUILD_BUDS_ORIGIN = 'https://buildbuds.jaystarblissstudios.com';

const DEFAULT_OPEN_CHANNELS = new Set([
  'games',
  'websites',
  'videos',
  'novels',
  'general-chat',
  'recommendations',
  'off-topic',
  'help',
]);

export interface IncomingSharePayload {
  idempotencyKey: string;
  jaystarblissStudentId: string;
  sourceSubmissionId: string;
  destinationType: IncomingShareDestinationType;
  destinationId: string;
  title: string;
  summary: string;
  projectUrl?: string;
  coverImageUrl?: string;
  tags?: string[];
  categoryId?: string;
  submissionVisibility?: string;
  isPrivate?: boolean;
  restricted?: boolean;
  ownerJaystarblissStudentId?: string;
  sharePermissionConfirmed?: boolean;
}

export interface IncomingShareValidationResult {
  valid: boolean;
  httpStatus?: number;
  code?: string;
  error?: string;
  sanitized?: {
    idempotencyKey: string;
    jaystarblissStudentId: string;
    sourceSubmissionId: string;
    destinationType: IncomingShareDestinationType;
    destinationId: string;
    title: string;
    summary: string;
    projectUrl: string;
    coverImageUrl: string;
    tags: string[];
    categoryId: string;
  };
}

function validateStrictHttpsPublicUrl(raw: string, label: string): {
  valid: boolean;
  normalized?: string;
  error?: string;
} {
  const trimmed = (raw || '').trim();
  if (!trimmed) return { valid: true, normalized: '' };
  const check = validatePublicFetchUrlSyntax(trimmed);
  if (!check.valid || !check.parsed) {
    return { valid: false, error: `${label}: ${check.error || 'Invalid URL.'}` };
  }
  if (check.parsed.protocol !== 'https:') {
    return { valid: false, error: `${label} must use HTTPS.` };
  }
  return { valid: true, normalized: check.parsed.toString().slice(0, 2000) };
}

/**
 * Pure validation & policy guard for incoming Jaystarbliss shared content.
 * Exported for unit testing.
 */
export function validateIncomingSharePayload(raw: Record<string, unknown>): IncomingShareValidationResult {
  const idempotencyKey = typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey.trim() : '';
  const jaystarblissStudentId =
    typeof raw.jaystarblissStudentId === 'string' ? raw.jaystarblissStudentId.trim() : '';
  const sourceSubmissionId =
    typeof raw.sourceSubmissionId === 'string' ? raw.sourceSubmissionId.trim() : '';
  const destinationType = raw.destinationType as IncomingShareDestinationType;
  const destinationId =
    typeof raw.destinationId === 'string' ? raw.destinationId.trim() : '';
  const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  const rawSummary =
    typeof raw.summary === 'string'
      ? raw.summary.trim()
      : typeof raw.description === 'string'
        ? raw.description.trim()
        : '';

  if (!idempotencyKey || idempotencyKey.length > 180) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
      error: 'A valid idempotencyKey is required.',
    };
  }
  if (!jaystarblissStudentId || jaystarblissStudentId.length > 160) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_STUDENT_ID',
      error: 'A valid jaystarblissStudentId is required.',
    };
  }
  if (!sourceSubmissionId || sourceSubmissionId.length > 160) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_SOURCE_SUBMISSION_ID',
      error: 'A valid sourceSubmissionId is required.',
    };
  }
  if (
    destinationType !== 'channel' &&
    destinationType !== 'group' &&
    destinationType !== 'community_feed'
  ) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_DESTINATION_TYPE',
      error: 'destinationType must be channel, group, or community_feed.',
    };
  }
  if (destinationType !== 'community_feed' && !destinationId) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_DESTINATION_ID',
      error: 'destinationId is required for channel and group shares.',
    };
  }

  // Strictly reject private or restricted submissions
  const visibility =
    typeof raw.submissionVisibility === 'string'
      ? raw.submissionVisibility.trim().toLowerCase()
      : '';
  if (
    raw.isPrivate === true ||
    raw.restricted === true ||
    visibility === 'private' ||
    visibility === 'restricted' ||
    visibility === 'internal' ||
    visibility === 'draft'
  ) {
    return {
      valid: false,
      httpStatus: 403,
      code: 'PRIVATE_SUBMISSION_NOT_SHAREABLE',
      error: 'Private or restricted submissions cannot be shared into Build Buds.',
    };
  }

  // Verify student owns submission or has explicit share permission
  if (raw.sharePermissionConfirmed === false) {
    return {
      valid: false,
      httpStatus: 403,
      code: 'SHARE_PERMISSION_REQUIRED',
      error: 'Explicit share permission is required to share this submission.',
    };
  }
  const ownerId =
    typeof raw.ownerJaystarblissStudentId === 'string'
      ? raw.ownerJaystarblissStudentId.trim()
      : '';
  if (ownerId && ownerId !== jaystarblissStudentId && raw.sharePermissionConfirmed !== true) {
    return {
      valid: false,
      httpStatus: 403,
      code: 'SUBMISSION_OWNERSHIP_REQUIRED',
      error: 'Only the submission owner or an explicitly permitted student may share this content.',
    };
  }

  const title = filterProfanity(rawTitle).filteredText.slice(0, 180);
  const summary = filterProfanity(rawSummary).filteredText.slice(0, 3500);
  if (!title) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'MISSING_TITLE',
      error: 'A project title is required.',
    };
  }
  if (!summary) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'MISSING_SUMMARY',
      error: 'A project description or summary is required.',
    };
  }

  const rawProjectUrl = typeof raw.projectUrl === 'string' ? raw.projectUrl.trim() : '';
  const projectUrlCheck = validateStrictHttpsPublicUrl(rawProjectUrl, 'projectUrl');
  if (!projectUrlCheck.valid) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_PROJECT_URL',
      error: projectUrlCheck.error,
    };
  }
  if (destinationType === 'community_feed' && !projectUrlCheck.normalized) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'PROJECT_URL_REQUIRED',
      error: 'Sharing to the public community feed requires a valid HTTPS projectUrl.',
    };
  }

  const rawCoverUrl = typeof raw.coverImageUrl === 'string' ? raw.coverImageUrl.trim() : '';
  const coverUrlCheck = validateStrictHttpsPublicUrl(rawCoverUrl, 'coverImageUrl');
  if (!coverUrlCheck.valid) {
    return {
      valid: false,
      httpStatus: 400,
      code: 'INVALID_COVER_IMAGE_URL',
      error: coverUrlCheck.error,
    };
  }

  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .map((t) => filterProfanity(String(t || '').trim().replace(/^#/, '')).filteredText)
        .filter(Boolean)
        .slice(0, 8)
    : [];

  const categoryId =
    typeof raw.categoryId === 'string' && raw.categoryId.trim()
      ? raw.categoryId.trim().slice(0, 60)
      : destinationType === 'community_feed' && destinationId
        ? destinationId.slice(0, 60)
        : 'project-showcases';

  return {
    valid: true,
    sanitized: {
      idempotencyKey,
      jaystarblissStudentId,
      sourceSubmissionId,
      destinationType,
      destinationId: destinationType === 'community_feed' ? categoryId : destinationId,
      title,
      summary,
      projectUrl: projectUrlCheck.normalized || '',
      coverImageUrl: coverUrlCheck.normalized || '',
      tags,
      categoryId,
    },
  };
}

export interface IncomingShareDeps {
  ssoDeps?: SsoLookupDeps;
  entitlementDeps?: EntitlementDependencies;
  getUserDoc?: (uid: string) => Promise<Record<string, unknown> | null>;
  getChannelDoc?: (channelId: string) => Promise<{ exists: boolean; data: Record<string, unknown> | null }>;
  getGroupDoc?: (groupId: string) => Promise<{ exists: boolean; data: Record<string, unknown> | null }>;
  getShareLedgerDoc?: (docId: string) => Promise<{ exists: boolean; data: Record<string, unknown> | null }>;
  createShareLedgerIfAbsent?: (docId: string, data: Record<string, unknown>) => Promise<boolean>;
  writeShareLedger?: (docId: string, data: Record<string, unknown>) => Promise<void>;
  writeDestinationRecord?: (path: string, data: Record<string, unknown>) => Promise<void>;
}

/**
 * Core idempotent server-side handler for content shared from Jaystarbliss Studios.
 * Exported for deterministic unit testing.
 */
export async function processIncomingJaystarblissShare(params: {
  payload: Record<string, unknown>;
  deps?: IncomingShareDeps;
}): Promise<{
  ok: boolean;
  httpStatus: number;
  code?: string;
  error?: string;
  deduplicated?: boolean;
  createdRecordId?: string;
  destinationType?: IncomingShareDestinationType;
  destinationId?: string;
  destinationUrl?: string;
}> {
  const validation = validateIncomingSharePayload(params.payload);
  if (!validation.valid || !validation.sanitized) {
    return {
      ok: false,
      httpStatus: validation.httpStatus || 400,
      code: validation.code || 'INVALID_PAYLOAD',
      error: validation.error || 'Invalid share request payload.',
    };
  }

  const input = validation.sanitized;

  // 1. Resolve Jaystarbliss studentId -> approved ACTIVE 1-to-1 Build Buds UID
  const resolved = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: input.jaystarblissStudentId,
    deps: params.deps?.ssoDeps,
  });

  if (!resolved.ok || !resolved.buildBudsUid) {
    return {
      ok: false,
      httpStatus: 403,
      code: resolved.code || 'IDENTITY_LINK_REQUIRED',
      error:
        resolved.conflictError ||
        'An active, Jaystarbliss-approved Build Buds identity link is required to share content.',
    };
  }

  const buildBudsUid = resolved.buildBudsUid;
  const userData = params.deps?.getUserDoc
    ? await params.deps.getUserDoc(buildBudsUid)
    : (await adminGetDoc(`users/${buildBudsUid}`)).data;

  // 2. Enforce fresh live Jaystarbliss Private Hub entitlement
  const entitlement = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: buildBudsUid,
      email: typeof userData?.email === 'string' ? userData.email : '',
      emailVerified: true,
      displayName: typeof userData?.displayName === 'string' ? userData.displayName : 'Builder',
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

  // 3. Verify explicit destination permissions
  let targetStreamChannelId = input.destinationId;
  if (input.destinationType === 'channel') {
    if (input.destinationId === 'news' || input.destinationId === 'updates' || input.destinationId === 'guidelines') {
      return {
        ok: false,
        httpStatus: 403,
        code: 'DESTINATION_READ_ONLY',
        error: 'Students cannot share directly into read-only announcement channels.',
      };
    }

    const chSnap = params.deps?.getChannelDoc
      ? await params.deps.getChannelDoc(input.destinationId)
      : await adminGetDoc(`community_channels/${input.destinationId}`);

    if (!chSnap.exists && !DEFAULT_OPEN_CHANNELS.has(input.destinationId)) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'DESTINATION_NOT_FOUND',
        error: 'Target Build Buds channel does not exist.',
      };
    }

    if (chSnap.data?.isLocked === true) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'DESTINATION_LOCKED',
        error: 'Target Build Buds channel is locked.',
      };
    }
    const kicked = Array.isArray(chSnap.data?.kickedUserIds)
      ? (chSnap.data.kickedUserIds as string[])
      : [];
    if (kicked.includes(buildBudsUid)) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'DESTINATION_FORBIDDEN',
        error: 'Student is not permitted to post in the selected channel.',
      };
    }
  } else if (input.destinationType === 'group') {
    const grpSnap = params.deps?.getGroupDoc
      ? await params.deps.getGroupDoc(input.destinationId)
      : await adminGetDoc(`community_groups/${input.destinationId}`);

    if (!grpSnap.exists || !grpSnap.data) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'DESTINATION_NOT_FOUND',
        error: 'Target Build Buds group does not exist.',
      };
    }

    const parentChannelId = String(grpSnap.data.channelId || '').trim();
    if (!parentChannelId) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_GROUP_CHANNEL',
        error: 'Target group is missing a parent channel.',
      };
    }

    if (grpSnap.data.isPrivate === true) {
      const members = Array.isArray(grpSnap.data.memberIds)
        ? (grpSnap.data.memberIds as string[])
        : [];
      if (!members.includes(buildBudsUid)) {
        return {
          ok: false,
          httpStatus: 403,
          code: 'DESTINATION_FORBIDDEN',
          error: 'Student is not a member of this private group.',
        };
      }
    }

    const parentChSnap = params.deps?.getChannelDoc
      ? await params.deps.getChannelDoc(parentChannelId)
      : await adminGetDoc(`community_channels/${parentChannelId}`);
    if (parentChSnap.data?.isLocked === true) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'DESTINATION_LOCKED',
        error: 'Parent channel of the selected group is locked.',
      };
    }
    const kicked = Array.isArray(parentChSnap.data?.kickedUserIds)
      ? (parentChSnap.data.kickedUserIds as string[])
      : [];
    if (kicked.includes(buildBudsUid)) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'DESTINATION_FORBIDDEN',
        error: 'Student is not permitted to post in this channel group.',
      };
    }

    targetStreamChannelId = `${parentChannelId}__group__${input.destinationId}`;
  }

  // 4. Atomic idempotency reservation
  const ledgerDocId = crypto
    .createHash('sha256')
    .update(`jbs_share:${input.idempotencyKey}`)
    .digest('hex')
    .slice(0, 48);
  const nowIso = new Date().toISOString();

  const createdRecordId =
    input.destinationType === 'community_feed'
      ? `jbs_post_${ledgerDocId.slice(0, 16)}`
      : `jbs_msg_${ledgerDocId.slice(0, 16)}`;

  const destinationUrl =
    input.destinationType === 'community_feed'
      ? `${CANONICAL_BUILD_BUDS_ORIGIN}/community?post=${encodeURIComponent(createdRecordId)}`
      : input.destinationType === 'group'
        ? `${CANONICAL_BUILD_BUDS_ORIGIN}/hub?channel=${encodeURIComponent(targetStreamChannelId.split('__group__')[0])}&group=${encodeURIComponent(input.destinationId)}&message=${encodeURIComponent(createdRecordId)}`
        : `${CANONICAL_BUILD_BUDS_ORIGIN}/hub?channel=${encodeURIComponent(input.destinationId)}&message=${encodeURIComponent(createdRecordId)}`;

  const ledgerRecord: IncomingShareRecord = {
    id: ledgerDocId,
    idempotencyKey: input.idempotencyKey,
    sourceSystem: 'jaystarbliss-studios',
    sourceSubmissionId: input.sourceSubmissionId,
    sourceProjectUrl: input.projectUrl || undefined,
    jaystarblissStudentId: input.jaystarblissStudentId,
    buildBudsUid,
    destinationType: input.destinationType,
    destinationId: input.destinationId,
    createdRecordId,
    createdCollection:
      input.destinationType === 'community_feed' ? 'publicPosts' : 'messages',
    destinationUrl,
    title: input.title,
    createdAt: nowIso,
  };

  const reserved = params.deps?.createShareLedgerIfAbsent
    ? await params.deps.createShareLedgerIfAbsent(
        ledgerDocId,
        ledgerRecord as unknown as Record<string, unknown>
      )
    : await adminCreateDocIfAbsent(
        `jaystarblissIncomingShares/${ledgerDocId}`,
        ledgerRecord as unknown as Record<string, unknown>
      );

  if (!reserved) {
    const existingLedger = params.deps?.getShareLedgerDoc
      ? await params.deps.getShareLedgerDoc(ledgerDocId)
      : await adminGetDoc(`jaystarblissIncomingShares/${ledgerDocId}`);
    const existingData = existingLedger.data || {};
    return {
      ok: true,
      httpStatus: 200,
      deduplicated: true,
      createdRecordId: String(existingData.createdRecordId || createdRecordId),
      destinationType:
        (existingData.destinationType as IncomingShareDestinationType) || input.destinationType,
      destinationId: String(existingData.destinationId || input.destinationId),
      destinationUrl: String(existingData.destinationUrl || destinationUrl),
    };
  }

  const authorName =
    (typeof userData?.displayName === 'string' && userData.displayName.trim()) || 'Builder';
  const authorAvatar = typeof userData?.avatarUrl === 'string' ? userData.avatarUrl : '';
  const authorColor =
    typeof userData?.avatarColor === 'string' ? userData.avatarColor : '#FFF025';

  // 5. Write sanitized content server-side with source provenance metadata
  const writeRecord = params.deps?.writeDestinationRecord
    ? params.deps.writeDestinationRecord
    : async (path: string, data: Record<string, unknown>) => {
        await adminSetDoc(path, data);
      };

  let linkDomain = '';
  if (input.projectUrl) {
    try {
      linkDomain = new URL(input.projectUrl).hostname.replace(/^www\./i, '');
    } catch {
      linkDomain = '';
    }
  }

  if (input.destinationType === 'community_feed') {
    const postDoc: PublicPost = {
      id: createdRecordId,
      title: input.title,
      summary: input.summary.slice(0, 240),
      body: input.summary,
      categoryId: input.categoryId,
      categoryName:
        input.categoryId === 'games'
          ? 'Games'
          : input.categoryId === 'websites'
            ? 'Websites'
            : 'Project Showcases',
      tags: input.tags,
      media: [],
      websiteUrl: input.categoryId === 'games' ? '' : input.projectUrl,
      gameUrl: input.categoryId === 'games' ? input.projectUrl : '',
      linkPreview: input.projectUrl
        ? {
            url: input.projectUrl,
            domain: linkDomain,
            title: input.title,
            description: input.summary.slice(0, 240),
            image: input.coverImageUrl || '',
            imageSource: input.coverImageUrl ? 'verified_preview' : 'none',
            siteName: linkDomain || 'Jaystarbliss Studios',
          }
        : undefined,
      sourceSystem: 'jaystarbliss-studios',
      sourceSubmissionId: input.sourceSubmissionId,
      authorId: buildBudsUid,
      authorName,
      authorAvatar,
      authorColor,
      authorRole: 'member',
      status: 'pending_review',
      isFeatured: false,
      reactionCounts: {},
      totalReactions: 0,
      commentCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await writeRecord(
      `publicPosts/${createdRecordId}`,
      postDoc as unknown as Record<string, unknown>
    );
  } else {
    const messageText = input.projectUrl
      ? `${input.title}\n\n${input.summary}\n\n${input.projectUrl}`.slice(0, 4000)
      : `${input.title}\n\n${input.summary}`.slice(0, 4000);

    const messageDoc: Record<string, unknown> = {
      id: createdRecordId,
      channelId: targetStreamChannelId,
      authorId: buildBudsUid,
      authorName,
      authorAvatar,
      authorColor,
      text: messageText,
      ...(input.projectUrl
        ? {
            linkUrl: input.projectUrl,
            linkTitle: input.title,
            linkDescription: input.summary.slice(0, 300),
            linkDomain,
          }
        : {}),
      ...(input.coverImageUrl ? { coverImageUrl: input.coverImageUrl } : {}),
      sourceSystem: 'jaystarbliss-studios',
      sourceSubmissionId: input.sourceSubmissionId,
      threadCount: 0,
      reactions: {},
      userReactions: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await writeRecord(`messages/${createdRecordId}`, messageDoc);
  }

  return {
    ok: true,
    httpStatus: 201,
    deduplicated: false,
    createdRecordId,
    destinationType: input.destinationType,
    destinationId: input.destinationId,
    destinationUrl,
  };
}

/**
 * Authenticated S2S Incoming Share Content API (V1.1).
 * Route: POST /api/v1/integrations/jaystarbliss/share-content
 * Auth: Canonical V1.1 7-line HMAC-SHA256 headers (`X-JBS-Service-Id: jaystarbliss-studios`).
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

  const rl = checkRateLimit('jbs_share_content', 60, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded.' });
  }

  const rawBody =
    typeof req.body === 'string' ? req.body : req.body ? JSON.stringify(req.body) : '';

  const sigCheck = await verifyServiceRequestSignaturePersistent({
    headers: req.headers,
    method: 'POST',
    path: '/api/v1/integrations/jaystarbliss/share-content',
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    replayNamespace: 'jbs_share_content',
  });

  if (!sigCheck.valid) {
    await recordIntegrationDiagnostic({
      category: 'incoming_share',
      action: 'receive_shared_content',
      status: 'denied',
      httpStatus: 401,
      message: sigCheck.error || 'Rejected unauthenticated incoming share request.',
    });
    return res.status(401).json({ error: sigCheck.error || 'Unauthorized.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Build Buds Firestore Admin credentials are not configured.',
    });
  }

  let parsedPayload: Record<string, unknown>;
  try {
    parsedPayload = (rawBody ? JSON.parse(rawBody) : {}) as Record<string, unknown>;
  } catch {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }

  try {
    const result = await processIncomingJaystarblissShare({
      payload: parsedPayload,
    });

    if (!result.ok) {
      await recordIntegrationDiagnostic({
        category: 'incoming_share',
        action: 'receive_shared_content',
        status: 'denied',
        httpStatus: result.httpStatus,
        message: result.error || 'Incoming share request denied.',
      });
      return res.status(result.httpStatus).json({
        error: result.error,
        code: result.code,
      });
    }

    await markVerifiedJaystarblissCommunication();

    await recordIntegrationDiagnostic({
      category: 'incoming_share',
      action: 'receive_shared_content',
      status: 'success',
      httpStatus: result.httpStatus,
      message: result.deduplicated
        ? `Deduplicated Jaystarbliss share (${result.createdRecordId}).`
        : `Shared Jaystarbliss content into ${result.destinationType}:${result.destinationId} (${result.createdRecordId}).`,
    });

    return res.status(result.httpStatus).json({
      apiVersion: ECOSYSTEM_API_VERSION,
      shared: true,
      deduplicated: result.deduplicated === true,
      createdRecordId: result.createdRecordId,
      destinationType: result.destinationType,
      destinationId: result.destinationId,
      destinationUrl: result.destinationUrl,
    });
  } catch (err) {
    await recordIntegrationDiagnostic({
      category: 'incoming_share',
      action: 'receive_shared_content',
      status: 'failed',
      httpStatus: 500,
      message: err instanceof Error ? err.message : 'Failed to process incoming shared content.',
    });
    return res.status(500).json({ error: 'Failed to process incoming shared content.' });
  }
}

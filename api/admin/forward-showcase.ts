import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import {
  applyStrictCorsHeaders,
  buildDeterministicForwardIdempotencyKey,
  checkRateLimit,
  DEFAULT_PRODUCTION_ORIGIN,
} from '../_lib/ecosystemSecurity.ts';
import {
  recordIntegrationDiagnostic,
  submitProjectToJaystarblissShowcase,
  type JaystarblissShowcaseForwardRequestPayload,
} from '../_lib/jaystarblissClient.ts';
import {
  adminGetDoc,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import type { PublicPost } from '../../src/types/community.ts';
import type {
  JaystarblissIdentityLink,
  JaystarblissShowcaseForward,
  PublicityAttributionPreference,
  PublicityConsentEvidence,
  PublicityPermissionStatus,
  ShowcaseForwardMediaRef,
} from '../../src/types/ecosystem.ts';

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

export function extractReusableCloudinaryMediaRefs(
  post: Partial<PublicPost>,
  fallbackOwnerUid?: string
): ShowcaseForwardMediaRef[] {
  if (!Array.isArray(post.media)) return [];
  const refs: ShowcaseForwardMediaRef[] = [];
  for (const item of post.media) {
    if (!item || typeof item !== 'object') continue;
    const publicId = String(item.publicId || '').trim();
    const secureUrl = String(item.secureUrl || '').trim();
    if (!publicId || !secureUrl.startsWith('https://res.cloudinary.com/')) continue;
    const rawFormat = String(item.format || 'jpg').toLowerCase();
    const isVideo =
      secureUrl.includes('/video/upload/') ||
      rawFormat === 'mp4' ||
      rawFormat === 'webm' ||
      rawFormat === 'mov';
    const ownerUid =
      typeof (item as unknown as Record<string, unknown>).ownerUid === 'string'
        ? String((item as unknown as Record<string, unknown>).ownerUid).trim()
        : fallbackOwnerUid || post.authorId || '';
    refs.push({
      publicId,
      secureUrl,
      resourceType: isVideo ? 'video' : 'image',
      ...(ownerUid ? { ownerUid } : {}),
      format: rawFormat,
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      bytes: Number(item.bytes) || 0,
    });
  }
  return refs;
}

/**
 * Pure V1.1 publicity consent validator.
 * Strictly blocks `private_only`, `parent_consent_required`, and unverified `unknown` consent.
 * Never invents consent evidence or exposes private legal names.
 */
export function validateShowcasePublicityConsent(identityLink: JaystarblissIdentityLink | null): {
  allowed: boolean;
  error?: string;
  publicityPermission?: PublicityPermissionStatus;
  approvedPublicityPreference?: PublicityAttributionPreference;
  evidence?: PublicityConsentEvidence;
} {
  if (!identityLink || !identityLink.jaystarblissStudentId) {
    return {
      allowed: false,
      error:
        'Originating builder does not have a verified Jaystarbliss Student Identity Link. Student must sign in via Jaystarbliss SSO or be linked before forwarding.',
    };
  }

  if (identityLink.identityStatus === 'suspended_or_revoked') {
    return {
      allowed: false,
      error: 'Cannot forward project: originating student entitlement is suspended or revoked.',
    };
  }

  const publicityPermission: PublicityPermissionStatus =
    identityLink.publicityPermission || 'unknown';
  if (publicityPermission !== 'approved') {
    const reasonMap: Record<Exclude<PublicityPermissionStatus, 'approved'>, string> = {
      private_only:
        'Cannot forward project: originating student publicity setting is marked private_only in Jaystarbliss Studios.',
      parent_consent_required:
        'Cannot forward project: parent/guardian publicity consent is still required in Jaystarbliss Studios.',
      unknown:
        'Cannot forward project: verified publicity consent from Jaystarbliss Studios is missing (status: unknown). Build Buds never invents consent.',
    };
    return {
      allowed: false,
      error: reasonMap[publicityPermission],
    };
  }

  const pref: PublicityAttributionPreference =
    identityLink.approvedPublicityPreference || 'nickname_or_first_initial';
  if (pref === 'private_only') {
    return {
      allowed: false,
      error:
        'Cannot forward project: student attribution preference is set to private_only.',
    };
  }

  const rawEvidence = identityLink.publicityConsentEvidence;
  const verifiedTimestamp =
    rawEvidence?.verifiedAt ||
    rawEvidence?.grantedAt ||
    identityLink.entitlementLastUpdatedAt ||
    identityLink.verifiedAt;

  if (!rawEvidence?.consentRecordId && !verifiedTimestamp) {
    return {
      allowed: false,
      error:
        'Cannot forward project: no verifiable publicity consent timestamp or consent record ID exists on the student link.',
    };
  }

  const evidence: PublicityConsentEvidence = {
    ...(rawEvidence?.consentRecordId ? { consentRecordId: rawEvidence.consentRecordId } : {}),
    ...(rawEvidence?.grantedAt ? { grantedAt: rawEvidence.grantedAt } : {}),
    verifiedAt: verifiedTimestamp,
    scope: rawEvidence?.scope || 'showcase_public_attribution',
    source: rawEvidence?.source || 'jaystarbliss_identity_link',
  };

  return {
    allowed: true,
    publicityPermission,
    approvedPublicityPreference: pref,
    evidence,
  };
}

/**
 * Validates that every Cloudinary asset reference belongs to the Build Buds project namespace
 * and is owned by the project's author (never forwards unowned or cross-student assets).
 */
export function validateCloudinaryAssetOwnership(params: {
  mediaAssets: ShowcaseForwardMediaRef[];
  expectedAuthorUid: string;
  allowedFolderPrefix?: string;
  registryOwnerByPublicId?: Map<string, string>;
}): { valid: boolean; error?: string } {
  if (params.mediaAssets.length === 0) {
    return {
      valid: false,
      error:
        'Project must have at least one valid Cloudinary media asset reference before forwarding.',
    };
  }

  const allowedPrefix = (
    params.allowedFolderPrefix ||
    process.env.CLOUDINARY_PROJECT_FOLDER ||
    'build-buds/student-projects'
  )
    .trim()
    .replace(/\/+$/, '');

  for (const asset of params.mediaAssets) {
    if (!asset.secureUrl.startsWith('https://res.cloudinary.com/')) {
      return {
        valid: false,
        error: `Asset "${asset.publicId}" is not hosted on verified Cloudinary HTTPS storage.`,
      };
    }
    if (
      asset.publicId.includes('..') ||
      !asset.publicId.startsWith(`${allowedPrefix}/`)
    ) {
      return {
        valid: false,
        error: `Asset "${asset.publicId}" is outside the governed Build Buds student project folder (${allowedPrefix}/).`,
      };
    }
    if (asset.ownerUid && asset.ownerUid !== params.expectedAuthorUid) {
      return {
        valid: false,
        error: `Asset ownership mismatch: "${asset.publicId}" does not belong to the originating project author.`,
      };
    }
    const registeredOwner = params.registryOwnerByPublicId?.get(asset.publicId);
    if (registeredOwner && registeredOwner !== params.expectedAuthorUid) {
      return {
        valid: false,
        error: `Registry ownership mismatch: "${asset.publicId}" is registered to another user.`,
      };
    }
  }

  return { valid: true };
}

/**
 * Resolves a safe public attribution name respecting student publicity preference.
 * Never exposes private legal `fullName`.
 */
export function resolveApprovedPublicDisplayName(params: {
  preference: PublicityAttributionPreference;
  nickname?: string;
  postAuthorName?: string;
  schoolName?: string;
}): string {
  const cleanNickname = String(params.nickname || params.postAuthorName || '').trim();
  if (params.preference === 'school_attributed_only') {
    return params.schoolName ? `Student Builder (${params.schoolName})` : 'Build Buds Student Builder';
  }
  if (params.preference === 'first_name_initial') {
    const parts = cleanNickname.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]} ${parts[1][0].toUpperCase()}.`;
    }
    return parts[0] || 'Build Buds Creator';
  }
  return cleanNickname || 'Build Buds Creator';
}

/**
 * Admin Action: FORWARD TO JAYSTARBLISS SHOWCASE (V1.1).
 * - Strictly requires an authorized Build Buds administrator.
 * - Validates project existence, originating student status, verified publicity consent, and Cloudinary asset ownership.
 * - Reuses existing Cloudinary `public_id` references without re-uploading media.
 * - Uses deterministic `Idempotency-Key` to prevent duplicate submissions.
 * - NEVER auto-publishes on Jaystarbliss Studios or alters project privacy/ownership in Build Buds.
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

  // 1. Require authorized Build Buds administrator
  const verifiedUser = await verifyFirebaseIdTokenOptional(req.headers.authorization);
  if (!verifiedUser || !verifiedUser.isAdmin) {
    await recordIntegrationDiagnostic({
      category: 'showcase_forward',
      action: 'forward_project',
      status: 'denied',
      httpStatus: 403,
      actorUid: verifiedUser?.uid,
      message: 'Blocked unauthorized showcase forward attempt by non-admin caller.',
    });
    return res.status(403).json({
      error: 'Only authorized Build Buds administrators may forward projects to Jaystarbliss Showcase.',
    });
  }

  const rl = checkRateLimit(`forward_showcase:${verifiedUser.uid}`, 20, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many forward requests. Please wait a minute.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Server Firestore Admin credentials (FB_ADMIN_SERVICE_ACCOUNT_JSON) are not configured.',
    });
  }

  const body = parseBody(req.body);
  const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
  const editorialNote =
    typeof body.editorialNote === 'string' ? body.editorialNote.trim().slice(0, 1000) : '';

  if (!projectId) {
    return res.status(400).json({ error: 'projectId is required.' });
  }

  const idempotencyKey = buildDeterministicForwardIdempotencyKey(projectId);
  const forwardDocId = `fwd_${projectId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  // 2. Idempotency check: prevent duplicate submissions for the same project
  const existingForwardSnap = await adminGetDoc(`jaystarblissShowcaseForwards/${forwardDocId}`);
  if (existingForwardSnap.exists && existingForwardSnap.data) {
    const existing = existingForwardSnap.data as unknown as JaystarblissShowcaseForward;
    if (existing.status !== 'rejected' && existing.status !== 'changes_requested') {
      return res.status(200).json({
        forward: existing,
        alreadyForwarded: true,
        message: `This project was already forwarded to Jaystarbliss Studios (status: ${existing.status}).`,
      });
    }
  }

  // 3. Validate project exists and is eligible (published, not removed/hidden)
  const postSnap = await adminGetDoc(`publicPosts/${projectId}`);
  if (!postSnap.exists || !postSnap.data) {
    return res.status(404).json({ error: 'Student project not found.' });
  }
  const post = postSnap.data as unknown as PublicPost;
  if (post.status !== 'published') {
    return res.status(400).json({
      error: `Only published projects can be forwarded to Jaystarbliss Showcase (current status: ${post.status}).`,
    });
  }

  // 4. Validate originating student identity link & verified publicity consent
  const authorSnap = await adminGetDoc(`users/${post.authorId}`);
  const authorData = authorSnap.data || {};
  if (authorData.status === 'banned' || authorData.status === 'suspended') {
    return res.status(400).json({
      error: 'Cannot forward a project belonging to a suspended or banned account.',
    });
  }

  const linkSnap = await adminGetDoc(`jaystarblissIdentityLinks/${post.authorId}`);
  const identityLink = linkSnap.exists
    ? (linkSnap.data as unknown as JaystarblissIdentityLink)
    : null;

  const consentCheck = validateShowcasePublicityConsent(identityLink);
  if (
    !consentCheck.allowed ||
    !identityLink ||
    !consentCheck.publicityPermission ||
    !consentCheck.approvedPublicityPreference ||
    !consentCheck.evidence
  ) {
    return res.status(400).json({
      error: consentCheck.error || 'Verified publicity consent is required before forwarding.',
    });
  }

  // 5. Reuse existing Cloudinary public_id asset references & verify ownership (NEVER re-upload)
  const mediaAssets = extractReusableCloudinaryMediaRefs(post, post.authorId);
  const registryOwnerByPublicId = new Map<string, string>();
  for (const asset of mediaAssets) {
    const safeAssetDocId = asset.publicId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 180);
    try {
      const regSnap = await adminGetDoc(`cloudinaryAssetRegistry/${safeAssetDocId}`);
      if (regSnap.exists && typeof regSnap.data?.ownerUid === 'string') {
        registryOwnerByPublicId.set(asset.publicId, regSnap.data.ownerUid);
      }
    } catch {
      // Non-fatal if asset was uploaded before registry existed
    }
  }

  const ownershipCheck = validateCloudinaryAssetOwnership({
    mediaAssets,
    expectedAuthorUid: post.authorId,
    registryOwnerByPublicId,
  });
  if (!ownershipCheck.valid) {
    return res.status(400).json({
      error: ownershipCheck.error || 'Cloudinary asset ownership validation failed.',
    });
  }

  const schoolName =
    identityLink.schoolName ||
    (typeof authorData.schoolName === 'string' ? authorData.schoolName.trim() : '');

  // Approved public display name ONLY — NEVER expose private legal fullName
  const approvedDisplayName = resolveApprovedPublicDisplayName({
    preference: consentCheck.approvedPublicityPreference,
    nickname: typeof authorData.displayName === 'string' ? authorData.displayName : undefined,
    postAuthorName: post.authorName,
    schoolName,
  });

  const appBase = (
    process.env.BUILDBUDS_APP_URL ||
    process.env.APP_URL ||
    DEFAULT_PRODUCTION_ORIGIN
  ).replace(/\/+$/, '');
  const sourceProjectUrl = `${appBase}/community/posts/${encodeURIComponent(post.id)}`;

  const outboundPayload: JaystarblissShowcaseForwardRequestPayload = {
    sourceApplication: 'build-buds',
    idempotencyKey,
    sourceProjectId: post.id,
    buildBudsProjectId: post.id,
    sourceProjectUrl,
    title: post.title,
    summary: post.summary || '',
    description: post.body,
    category: post.categoryName || post.categoryId,
    tags: Array.isArray(post.tags) ? post.tags : [],
    student: {
      jaystarblissStudentId: identityLink.jaystarblissStudentId,
      buildBudsUid: post.authorId,
      approvedDisplayName,
      approvedPublicityPreference: consentCheck.approvedPublicityPreference,
      publicityPermission: consentCheck.publicityPermission,
      publicityConsentEvidence: consentCheck.evidence,
      ...(identityLink.schoolId ? { schoolId: identityLink.schoolId } : {}),
      ...(schoolName ? { schoolName } : {}),
    },
    mediaAssets,
    links: {
      buildBudsUrl: sourceProjectUrl,
      ...(post.websiteUrl ? { websiteUrl: post.websiteUrl } : {}),
      ...(post.gameUrl ? { gameUrl: post.gameUrl } : {}),
      ...(post.githubUrl ? { githubUrl: post.githubUrl } : {}),
    },
    ...(editorialNote ? { editorialNote } : {}),
    forwardedBy: {
      adminUid: verifiedUser.uid,
      adminEmail: verifiedUser.email,
    },
    autoPublish: false,
  };

  // 6. Send authenticated, idempotent submission to Jaystarbliss Studios
  const submitRes = await submitProjectToJaystarblissShowcase({
    payload: outboundPayload,
    idempotencyKey,
  });

  const nowIso = new Date().toISOString();

  await adminSetDoc(
    'integrationStatus/jaystarbliss',
    {
      lastForwardAttemptAt: nowIso,
      updatedAt: nowIso,
    },
    { merge: true }
  );

  if (!submitRes.ok || !submitRes.data) {
    await recordIntegrationDiagnostic({
      category: 'showcase_forward',
      action: 'forward_project',
      status: submitRes.notConfigured ? 'not_configured' : 'failed',
      httpStatus: submitRes.status,
      retryCount: submitRes.retriesUsed,
      actorUid: verifiedUser.uid,
      correlationId: idempotencyKey,
      message: submitRes.error || 'Jaystarbliss Showcase submission endpoint failed.',
    });
    // Guarantee non-corruption: never write a fake forwarded record when upstream fails!
    return res.status(submitRes.status).json({
      error: submitRes.error || 'Could not forward project to Jaystarbliss Showcase.',
      notConfigured: Boolean(submitRes.notConfigured),
    });
  }

  // 7. Store server-controlled forward record (status strictly from Jaystarbliss response)
  const forwardRecord: JaystarblissShowcaseForward = {
    id: forwardDocId,
    idempotencyKey,
    projectId: post.id,
    projectTitle: post.title,
    projectSummary: post.summary || '',
    projectCategoryId: post.categoryId,
    projectCategoryName: post.categoryName,
    authorUid: post.authorId,
    jaystarblissStudentId: identityLink.jaystarblissStudentId,
    approvedDisplayName,
    ...(identityLink.schoolId ? { schoolId: identityLink.schoolId } : {}),
    ...(schoolName ? { schoolName } : {}),
    publicityPermission: consentCheck.publicityPermission,
    ...(editorialNote ? { editorialNote } : {}),
    mediaAssets,
    ...(post.websiteUrl ? { websiteUrl: post.websiteUrl } : {}),
    ...(post.gameUrl ? { gameUrl: post.gameUrl } : {}),
    ...(post.githubUrl ? { githubUrl: post.githubUrl } : {}),
    externalSubmissionId: submitRes.data.submissionId,
    status: submitRes.data.status || 'pending_review',
    ...(submitRes.data.reviewerResponse ? { reviewerResponse: submitRes.data.reviewerResponse } : {}),
    ...(submitRes.data.publishedUrl ? { publishedUrl: submitRes.data.publishedUrl } : {}),
    ...(submitRes.data.publishedAt ? { publishedAt: submitRes.data.publishedAt } : {}),
    forwardedByUid: verifiedUser.uid,
    forwardedByEmail: verifiedUser.email,
    submittedAt: nowIso,
    lastStatusSyncAt: nowIso,
    updatedAt: submitRes.data.updatedAt || nowIso,
  };

  await adminSetDoc(
    `jaystarblissShowcaseForwards/${forwardDocId}`,
    forwardRecord as unknown as Record<string, unknown>
  );

  await recordIntegrationDiagnostic({
    category: 'showcase_forward',
    action: 'forward_project',
    status: 'success',
    httpStatus: submitRes.status,
    retryCount: submitRes.retriesUsed,
    actorUid: verifiedUser.uid,
    correlationId: idempotencyKey,
    message: `Forwarded "${post.title}" to Jaystarbliss Showcase (submissionId: ${forwardRecord.externalSubmissionId}, status: ${forwardRecord.status}).`,
  });

  return res.status(201).json({
    forward: forwardRecord,
    alreadyForwarded: false,
    message: 'Project forwarded to Jaystarbliss Studios editorial review queue.',
  });
}

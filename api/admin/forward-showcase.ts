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

export function extractReusableCloudinaryMediaRefs(post: Partial<PublicPost>): ShowcaseForwardMediaRef[] {
  if (!Array.isArray(post.media)) return [];
  const refs: ShowcaseForwardMediaRef[] = [];
  for (const item of post.media) {
    if (!item || typeof item !== 'object') continue;
    const publicId = String(item.publicId || '').trim();
    const secureUrl = String(item.secureUrl || '').trim();
    if (!publicId || !secureUrl.startsWith('https://res.cloudinary.com/')) continue;
    refs.push({
      publicId,
      secureUrl,
      format: item.format || 'jpg',
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      bytes: Number(item.bytes) || 0,
    });
  }
  return refs;
}

/**
 * Admin Action: FORWARD TO JAYSTARBLISS SHOWCASE (Phase 7).
 * - Strictly requires an authorized Build Buds administrator.
 * - Validates project existence, originating student status, and publicity/attribution requirements.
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

  // 4. Validate originating student identity link & publicity/attribution requirements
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

  if (!identityLink || !identityLink.jaystarblissStudentId) {
    return res.status(400).json({
      error:
        'Originating builder does not have a verified Jaystarbliss Student Identity Link. Student must sign in via Jaystarbliss SSO or be linked before forwarding.',
    });
  }

  if (identityLink.identityStatus === 'suspended_or_revoked') {
    return res.status(400).json({
      error: 'Cannot forward project: originating student entitlement is suspended or revoked.',
    });
  }

  const publicityPermission: PublicityPermissionStatus =
    identityLink.publicityPermission || 'unknown';
  if (publicityPermission === 'private_only') {
    return res.status(400).json({
      error:
        'Cannot forward project: originating student publicity setting is marked private_only in Jaystarbliss Studios.',
    });
  }

  // 5. Reuse existing Cloudinary public_id asset references (NEVER re-upload)
  const mediaAssets = extractReusableCloudinaryMediaRefs(post);
  if (mediaAssets.length === 0) {
    return res.status(400).json({
      error: 'Project must have at least one valid Cloudinary media asset reference before forwarding.',
    });
  }

  // Approved public display name ONLY (never expose private legal name without explicit permission)
  const approvedDisplayName =
    (typeof authorData.displayName === 'string' && authorData.displayName.trim()) ||
    post.authorName ||
    'Build Buds Creator';
  const schoolName =
    identityLink.schoolName ||
    (typeof authorData.schoolName === 'string' ? authorData.schoolName.trim() : '');
  const appBase = (
    process.env.BUILDBUDS_APP_URL ||
    process.env.APP_URL ||
    DEFAULT_PRODUCTION_ORIGIN
  ).replace(/\/+$/, '');

  const outboundPayload: JaystarblissShowcaseForwardRequestPayload = {
    sourceApplication: 'build-buds',
    buildBudsProjectId: post.id,
    title: post.title,
    summary: post.summary || '',
    description: post.body,
    category: post.categoryName || post.categoryId,
    tags: Array.isArray(post.tags) ? post.tags : [],
    student: {
      jaystarblissStudentId: identityLink.jaystarblissStudentId,
      buildBudsUid: post.authorId,
      approvedDisplayName,
      ...(identityLink.schoolId ? { schoolId: identityLink.schoolId } : {}),
      ...(schoolName ? { schoolName } : {}),
      publicityPermission,
    },
    mediaAssets,
    links: {
      buildBudsUrl: `${appBase}/community/posts/${encodeURIComponent(post.id)}`,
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

  // 7. Store server-controlled forward record (status strictly from Jaystarbliss response, defaulting to pending_review)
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
    publicityPermission,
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

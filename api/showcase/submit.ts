import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import { evaluateStudentPublishingEntitlement } from '../_lib/privateHubEntitlement.ts';
import { adminGetDoc, adminSetDoc, isFirestoreAdminConfigured } from '../_lib/firestoreAdmin.ts';
import { validatePublicShowcaseUrl } from '../../src/utils/moderation.ts';
import type { ShowcaseSubmission } from '../../src/types/community.ts';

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
 * Server-authoritative Student Showcase Submission endpoint (Phase 4 — NON-NEGOTIABLE).
 * Verifies Firebase ID token and fresh live Jaystarbliss Private Hub entitlement before
 * writing to `showcaseSubmissions/{messageId}`.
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
  if (!verifiedUser) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const rl = checkRateLimit(`showcase_submit:${verifiedUser.uid}`, 15, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many showcase submissions. Please wait a minute.' });
  }

  const entitlement = await evaluateStudentPublishingEntitlement({
    verifiedUser,
    action: 'submit_showcase',
  });

  if (!entitlement.allowed) {
    return res.status(entitlement.httpStatus).json({
      error: entitlement.message,
      code: 'PRIVATE_HUB_ENTITLEMENT_REQUIRED',
      identityStatus: entitlement.identityStatus,
      privateHubAccess: false,
    });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Server Firestore Admin credentials are not configured.',
    });
  }

  const body = parseBody(req.body);
  const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : '';
  const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 180) : '';
  const description =
    typeof body.description === 'string' ? body.description.trim().slice(0, 2000) : '';
  const linkUrl = typeof body.linkUrl === 'string' ? body.linkUrl.trim() : '';
  const linkCategory = typeof body.linkCategory === 'string' ? body.linkCategory.trim() : 'projects';
  const linkDomain = typeof body.linkDomain === 'string' ? body.linkDomain.trim() : '';
  const coverImageUrl = typeof body.coverImageUrl === 'string' ? body.coverImageUrl.trim() : '';

  if (!messageId || !channelId || !title) {
    return res.status(400).json({ error: 'messageId, channelId, and title are required.' });
  }

  const linkCheck = validatePublicShowcaseUrl(linkUrl, {
    label: 'Showcase link',
    required: true,
  });
  if (!linkCheck.valid) {
    return res.status(400).json({ error: linkCheck.error });
  }

  const userSnap = await adminGetDoc(`users/${verifiedUser.uid}`);
  const userData = userSnap.data || {};
  const nowIso = new Date().toISOString();

  const submission: ShowcaseSubmission = {
    id: messageId,
    sourceMessageId: messageId,
    channelId,
    creatorId: verifiedUser.uid,
    creatorName:
      (typeof userData.displayName === 'string' && userData.displayName.trim()) ||
      verifiedUser.displayName ||
      'Builder',
    creatorAvatar: typeof userData.avatarUrl === 'string' ? userData.avatarUrl : '',
    creatorColor: typeof userData.avatarColor === 'string' ? userData.avatarColor : '#FFF025',
    title,
    description,
    linkUrl: linkCheck.normalizedUrl,
    linkCategory,
    linkDomain,
    coverImageUrl:
      coverImageUrl.startsWith('https://res.cloudinary.com/') ||
      coverImageUrl.startsWith('https://')
        ? coverImageUrl
        : '',
    status: 'pending',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await adminSetDoc(
    `showcaseSubmissions/${messageId}`,
    submission as unknown as Record<string, unknown>,
    { merge: true }
  );

  // Best-effort status tag on source message
  try {
    await adminSetDoc(
      `messages/${messageId}`,
      {
        showcaseStatus: 'pending',
        showcaseRequestedAt: nowIso,
      },
      { merge: true }
    );
  } catch {
    // Non-fatal
  }

  return res.status(201).json({ submission });
}

import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import { evaluateStudentPublishingEntitlement } from '../_lib/privateHubEntitlement.ts';
import { adminGetDoc, adminSetDoc, isFirestoreAdminConfigured } from '../_lib/firestoreAdmin.ts';
import { filterProfanity, validatePublicShowcaseUrl } from '../../src/utils/moderation.ts';
import type {
  CloudinaryMediaItem,
  PostLinkPreview,
  PublicPost,
  PublicPostStatus,
} from '../../src/types/community.ts';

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

function sanitizeMediaItems(raw: unknown, ownerUid: string, isAdmin: boolean): CloudinaryMediaItem[] {
  if (!Array.isArray(raw)) return [];
  const items: CloudinaryMediaItem[] = [];
  for (const entry of raw.slice(0, 5)) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const secureUrl = typeof rec.secureUrl === 'string' ? rec.secureUrl.trim() : '';
    const publicId = typeof rec.publicId === 'string' ? rec.publicId.trim() : '';
    if (!secureUrl.startsWith('https://res.cloudinary.com/') || !publicId) {
      continue;
    }
    const itemOwner = typeof rec.ownerUid === 'string' ? rec.ownerUid : ownerUid;
    if (!isAdmin && itemOwner !== ownerUid) {
      continue;
    }
    items.push({
      secureUrl,
      publicId,
      ownerUid: itemOwner,
      width: Number(rec.width) || 0,
      height: Number(rec.height) || 0,
      format: typeof rec.format === 'string' ? rec.format : 'jpg',
      bytes: Number(rec.bytes) || 0,
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
    });
  }
  return items;
}

function sanitizeLinkPreview(raw: unknown): PostLinkPreview | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const url = typeof rec.url === 'string' ? rec.url.trim() : '';
  if (!url.startsWith('https://')) return undefined;

  let domain = typeof rec.domain === 'string' ? rec.domain.trim().slice(0, 120) : '';
  if (!domain) {
    try {
      domain = new URL(url).hostname.replace(/^www\./i, '').slice(0, 120);
    } catch {
      return undefined;
    }
  }

  const rawImage = typeof rec.image === 'string' ? rec.image.trim() : '';
  const safeImage = rawImage.startsWith('https://') ? rawImage.slice(0, 2000) : '';
  const rawSource = typeof rec.imageSource === 'string' ? rec.imageSource : 'none';
  const imageSource: PostLinkPreview['imageSource'] =
    !safeImage
      ? 'none'
      : rawSource === 'og' || rawSource === 'twitter' || rawSource === 'verified_preview'
        ? rawSource
        : 'verified_preview';

  return {
    url: url.slice(0, 2000),
    domain,
    title: typeof rec.title === 'string' ? filterProfanity(rec.title.trim()).filteredText.slice(0, 160) : '',
    description:
      typeof rec.description === 'string'
        ? filterProfanity(rec.description.trim()).filteredText.slice(0, 500)
        : '',
    image: safeImage,
    imageSource,
    siteName: typeof rec.siteName === 'string' ? rec.siteName.trim().slice(0, 80) : domain,
  };
}

/**
 * Server-authoritative student project & post publishing endpoint (Phase 4 — NON-NEGOTIABLE).
 * Direct client creation/editing of student posts in Firestore `publicPosts` is denied by rules;
 * all student publishing passes through this trusted endpoint which performs a fresh live
 * Jaystarbliss Private Hub entitlement check before committing via Firestore Admin.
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

  // 1. Authenticate caller via Firebase ID Token
  const verifiedUser = await verifyFirebaseIdTokenOptional(req.headers.authorization);
  if (!verifiedUser) {
    return res.status(401).json({ error: 'Authentication required to publish posts.' });
  }

  const rl = checkRateLimit(`publish_post:${verifiedUser.uid}`, 15, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many publish requests. Please wait a minute.' });
  }

  // 2. Enforce authoritative live Jaystarbliss Private Hub entitlement check
  const entitlement = await evaluateStudentPublishingEntitlement({
    verifiedUser,
    action: 'publish_post',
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

  // 3. Validate and sanitize payload server-side
  const body = parseBody(req.body);
  const existingPostId =
    typeof body.existingPostId === 'string' && body.existingPostId.trim()
      ? body.existingPostId.trim()
      : '';
  const rawTitle = typeof body.title === 'string' ? body.title.trim() : '';
  const rawSummary = typeof body.summary === 'string' ? body.summary.trim() : '';
  const rawBody = typeof body.body === 'string' ? body.body.trim() : '';
  const categoryId = typeof body.categoryId === 'string' ? body.categoryId.trim() : 'project-showcases';
  const categoryName =
    typeof body.categoryName === 'string' ? body.categoryName.trim() : 'Project Showcases';
  const desiredStatus = body.desiredStatus === 'draft' ? 'draft' : 'published';
  const rawTags = Array.isArray(body.tags) ? body.tags : [];
  const rawWebsiteUrl = typeof body.websiteUrl === 'string' ? body.websiteUrl.trim() : '';
  const rawGameUrl = typeof body.gameUrl === 'string' ? body.gameUrl.trim() : '';
  const rawGithubUrl = typeof body.githubUrl === 'string' ? body.githubUrl.trim() : '';
  const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
  const challengeTitle = typeof body.challengeTitle === 'string' ? body.challengeTitle.trim() : '';

  const filteredTitle = filterProfanity(rawTitle).filteredText.slice(0, 180);
  const filteredSummary = filterProfanity(rawSummary).filteredText.slice(0, 240);
  const filteredBody = filterProfanity(rawBody).filteredText.slice(0, 12_000);

  if (!filteredTitle) {
    return res.status(400).json({ error: 'Please enter a title for your post.' });
  }
  if (!filteredBody) {
    return res.status(400).json({ error: 'Please write a project description or story.' });
  }

  const media = sanitizeMediaItems(body.media, verifiedUser.uid, verifiedUser.isAdmin);
  const linkPreview = sanitizeLinkPreview(body.linkPreview);

  let validatedGameUrl = rawGameUrl;
  let validatedWebsiteUrl = rawWebsiteUrl;
  const isGameCategory = categoryId === 'games' || Boolean(rawGameUrl);

  if (desiredStatus !== 'draft') {
    if (isGameCategory) {
      const gameCheck = validatePublicShowcaseUrl(rawGameUrl, {
        label: 'Game link',
        required: true,
      });
      if (!gameCheck.valid) {
        return res.status(400).json({ error: gameCheck.error });
      }
      validatedGameUrl = gameCheck.normalizedUrl;
    }
    if (rawWebsiteUrl) {
      const webCheck = validatePublicShowcaseUrl(rawWebsiteUrl, {
        label: 'Live Website link',
        required: false,
      });
      if (!webCheck.valid) {
        return res.status(400).json({ error: webCheck.error });
      }
      validatedWebsiteUrl = webCheck.normalizedUrl;
    }

    const hasLiveProjectLink = Boolean(validatedGameUrl || validatedWebsiteUrl);
    if (media.length < 1 && !hasLiveProjectLink) {
      return res.status(400).json({
        error:
          'Every published post requires at least 1 uploaded image or a valid live project link.',
      });
    }
  }

  // Load authoritative Build Buds user profile (never trust client-supplied authorRole/authorId)
  const userSnap = await adminGetDoc(`users/${verifiedUser.uid}`);
  const userData = userSnap.data || {};
  const authorRole: 'member' | 'moderator' | 'admin' = verifiedUser.isAdmin
    ? 'admin'
    : userData.role === 'moderator'
      ? 'moderator'
      : 'member';
  const isModOrAdmin = authorRole === 'admin' || authorRole === 'moderator';

  const finalStatus: PublicPostStatus =
    desiredStatus === 'draft' ? 'draft' : isModOrAdmin ? 'published' : 'pending_review';

  const cleanTags = rawTags
    .map((t) => filterProfanity(String(t || '').trim().replace(/^#/, '')).filteredText)
    .filter(Boolean)
    .slice(0, 8);

  const nowIso = new Date().toISOString();
  const postId = existingPostId || `post_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
  const attachedMedia = media.map((m) => ({ ...m, postId }));

  if (existingPostId) {
    const existingSnap = await adminGetDoc(`publicPosts/${existingPostId}`);
    if (!existingSnap.exists || !existingSnap.data) {
      return res.status(404).json({ error: 'Post not found.' });
    }
    const existing = existingSnap.data as unknown as PublicPost;
    if (!isModOrAdmin && existing.authorId !== verifiedUser.uid) {
      return res.status(403).json({ error: 'You can only edit your own posts.' });
    }

    const updatedPost: PublicPost = {
      ...existing,
      id: existingPostId,
      title: filteredTitle,
      summary: filteredSummary || filteredBody.slice(0, 160),
      body: filteredBody,
      categoryId,
      categoryName,
      tags: cleanTags,
      media: attachedMedia,
      websiteUrl: validatedWebsiteUrl,
      gameUrl: validatedGameUrl,
      githubUrl: rawGithubUrl,
      ...(linkPreview ? { linkPreview } : existing.linkPreview ? { linkPreview: existing.linkPreview } : {}),
      challengeId: challengeId || existing.challengeId || '',
      challengeTitle: challengeTitle || existing.challengeTitle || '',
      status: finalStatus,
      updatedAt: nowIso,
    };

    await adminSetDoc(
      `publicPosts/${existingPostId}`,
      updatedPost as unknown as Record<string, unknown>
    );

    return res.status(200).json({ post: updatedPost });
  }

  const newPost: PublicPost = {
    id: postId,
    title: filteredTitle,
    summary: filteredSummary || filteredBody.slice(0, 160),
    body: filteredBody,
    categoryId,
    categoryName,
    tags: cleanTags,
    media: attachedMedia,
    websiteUrl: validatedWebsiteUrl,
    gameUrl: validatedGameUrl,
    githubUrl: rawGithubUrl,
    ...(linkPreview ? { linkPreview } : {}),
    sourceSystem: 'build-buds',
    challengeId,
    challengeTitle,
    authorId: verifiedUser.uid,
    authorName:
      (typeof userData.displayName === 'string' && userData.displayName.trim()) ||
      verifiedUser.displayName ||
      'Builder',
    authorAvatar: typeof userData.avatarUrl === 'string' ? userData.avatarUrl : '',
    authorColor:
      typeof userData.avatarColor === 'string' ? userData.avatarColor : '#FFF025',
    authorRole,
    status: finalStatus,
    isFeatured: false,
    reactionCounts: {},
    totalReactions: 0,
    commentCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await adminSetDoc(`publicPosts/${postId}`, newPost as unknown as Record<string, unknown>);

  return res.status(201).json({ post: newPost });
}

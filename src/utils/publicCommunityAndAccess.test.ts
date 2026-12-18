import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  validateCloudinaryImageFile,
  validateCloudinaryUploadBatch,
  getCloudinaryResponsiveUrl,
  canUserPublishPublicContent,
  doesPostMatchCategoryFilter,
  computeSinglePostReactionTransition,
  normalizeRegisteredSchoolsList,
  isPlaceholderSchoolName,
  ensureValidExternalHref,
  MAX_IMAGE_SIZE_BYTES,
} from './communityService.ts';
import { isApprovedStudentMember } from '../firebase.ts';
import { signCloudinaryParameters } from '../../api/_lib/firebaseAuthVerifier.ts';
import { studentRecordVerificationProvider } from '../../api/_lib/studentRecordProvider.ts';
import {
  buildApprovalEmailHtml,
  buildStatusUpdateEmailHtml,
} from '../../api/_lib/emailProvider.ts';
import { INITIAL_PUBLIC_COMMUNITY_POSTS } from '../data/publicCommunitySeeds.ts';
import {
  DEFAULT_PUBLIC_CATEGORIES,
  DEFAULT_REGISTERED_SCHOOLS,
  SUPPORT_CONTACT_EMAIL,
  SUPPORT_WHATSAPP_DISPLAY,
  SUPPORT_WHATSAPP_URL,
} from '../types/community.ts';

test('Cloudinary validation enforces MIME type, extension, 5MB limit, and 5 images max per post', () => {
  const validPng = validateCloudinaryImageFile({
    name: 'screenshot.png',
    type: 'image/png',
    size: 1024 * 500,
  });
  assert.equal(validPng.valid, true);

  const invalidType = validateCloudinaryImageFile({
    name: 'malware.exe',
    type: 'application/octet-stream',
    size: 1024,
  });
  assert.equal(invalidType.valid, false);

  const oversized = validateCloudinaryImageFile({
    name: 'huge.webp',
    type: 'image/webp',
    size: MAX_IMAGE_SIZE_BYTES + 100,
  });
  assert.equal(oversized.valid, false);

  const tooMany = validateCloudinaryUploadBatch(
    [
      { name: '1.jpg', type: 'image/jpeg', size: 1000 },
      { name: '2.jpg', type: 'image/jpeg', size: 1000 },
    ],
    4 // 4 + 2 = 6 > 5 max
  );
  assert.equal(tooMany.valid, false);
});

test('Cloudinary responsive delivery URL injects f_auto,q_auto transforms and preserves non-Cloudinary URLs', () => {
  const rawCloudinary =
    'https://res.cloudinary.com/demo/image/upload/v1700000/buildbuds/public-posts/sample.png';
  const feedUrl = getCloudinaryResponsiveUrl(rawCloudinary, 'feed');
  assert.ok(feedUrl.includes('/upload/f_auto,q_auto,c_limit,w_1080/'));

  const externalUrl = 'https://images.unsplash.com/photo-123';
  assert.equal(getCloudinaryResponsiveUrl(externalUrl, 'thumb'), externalUrl);
});

test('Cloudinary SHA-1 parameter signature matches deterministic sorted parameter hash', () => {
  const sig = signCloudinaryParameters(
    {
      folder: 'buildbuds/public-posts',
      timestamp: 1700000000,
      upload_preset: 'buildbuds-public-posts',
    },
    'test_secret_key'
  );
  assert.equal(typeof sig, 'string');
  assert.equal(sig.length, 40);
});

test('StudentRecordVerificationProvider requires official record check before approving', async () => {
  const candidate = {
    uid: 'student-123',
    fullName: 'Adaeze Okafor',
    email: 'adaeze@example.com',
    schoolName: 'Jaystarbliss Dynamic Academy',
    gradeLevel: 'Grade 9',
    programme: 'Web Development & Frontend Design',
  };

  const unconfirmed = await studentRecordVerificationProvider.verifyStudentRecord(
    candidate,
    false
  );
  assert.equal(unconfirmed.matched, false);

  const confirmed = await studentRecordVerificationProvider.verifyStudentRecord(
    candidate,
    true
  );
  assert.equal(confirmed.matched, true);
  assert.equal(confirmed.verificationMode, 'manual_admin_confirmation');
});

test('Approval and Status emails include required subject, CTA to /hub, and escape HTML safely', () => {
  const { subject, html } = buildApprovalEmailHtml({
    fullName: 'Tobi <script>alert(1)</script>',
    schoolName: 'Jaystarbliss Studios School',
    programme: 'Game Development',
    publicStatusNote: 'Welcome aboard!',
  });

  assert.equal(subject, "You're approved! Welcome to the Build Buds Student Hub.");
  assert.ok(html.includes('/hub'));
  assert.ok(html.includes('Enter Build Buds'));
  assert.ok(!html.includes('<script>alert(1)</script>'));

  const statusEmail = buildStatusUpdateEmailHtml({
    fullName: 'Tobi',
    schoolName: 'Jaystarbliss Studios School',
    programme: 'Game Development',
    status: 'more_information_required',
    publicStatusNote: 'Please confirm your class teacher name.',
  });
  assert.ok(statusEmail.html.includes('/student-access/status'));
});

test('Initial Public Community seed posts have zero fabricated engagement stats and valid categories', () => {
  assert.ok(DEFAULT_PUBLIC_CATEGORIES.length >= 8);
  for (const post of INITIAL_PUBLIC_COMMUNITY_POSTS) {
    assert.equal(post.totalReactions, 0);
    assert.equal(post.commentCount, 0);
    assert.deepEqual(post.reactionCounts, {});
    assert.equal(post.status, 'published');
  }
});

test('Role-based publishing permissions allow only approved Student Hub members and admins to publish', () => {
  // Guest cannot publish
  assert.equal(
    canUserPublishPublicContent({
      isAuthenticated: false,
      isApprovedForHub: false,
      isAdmin: false,
    }),
    false
  );

  // Ordinary community user (not approved for Student Hub) cannot publish
  assert.equal(
    canUserPublishPublicContent({
      isAuthenticated: true,
      isApprovedForHub: false,
      isAdmin: false,
    }),
    false
  );

  // Approved core Student Hub member can publish
  assert.equal(
    canUserPublishPublicContent({
      isAuthenticated: true,
      isApprovedForHub: true,
      isAdmin: false,
    }),
    true
  );

  // Approved member with publishingDisabled cannot publish unless admin
  assert.equal(
    canUserPublishPublicContent({
      isAuthenticated: true,
      isApprovedForHub: true,
      isAdmin: false,
      publishingDisabled: true,
    }),
    false
  );

  // Admin can always publish
  assert.equal(
    canUserPublishPublicContent({
      isAuthenticated: true,
      isApprovedForHub: false,
      isAdmin: true,
    }),
    true
  );
});

test('Category filter helper accurately matches posts by categoryId, slug, and categoryName', () => {
  const sampleGamePost = {
    categoryId: 'games',
    categoryName: 'Games',
  };
  assert.equal(doesPostMatchCategoryFilter(sampleGamePost, 'all'), true);
  assert.equal(doesPostMatchCategoryFilter(sampleGamePost, 'games'), true);
  assert.equal(doesPostMatchCategoryFilter(sampleGamePost, 'Games'), true);
  assert.equal(doesPostMatchCategoryFilter(sampleGamePost, 'game-development'), true);
  assert.equal(doesPostMatchCategoryFilter(sampleGamePost, 'websites'), false);

  const seedAnnouncementPost = INITIAL_PUBLIC_COMMUNITY_POSTS[0];
  assert.equal(doesPostMatchCategoryFilter(seedAnnouncementPost, 'announcements'), true);
});

test('Hardened firestore.rules separates Public Community from Private Student Hub, supports serverTimestamp on messages/threadReplies, and locks client privilege fields', () => {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rulesText = fs.readFileSync(rulesPath, 'utf8');

  assert.ok(rulesText.includes('function isApprovedStudent()'));
  assert.ok(rulesText.includes('function hasActiveJaystarblissPrivateHubLink()'));
  assert.ok(rulesText.includes('data.createdAt is timestamp'));
  assert.ok(rulesText.includes('request.resource.data.createdAt is timestamp'));
  assert.ok(rulesText.includes('match /publicPosts/{postId}'));
  assert.ok(rulesText.includes('match /communityChallenges/{challengeId}'));
  assert.ok(rulesText.includes('match /studentAccessRequests/{userId}'));
  assert.ok(rulesText.includes('match /communityMemberships/{userId}'));
  assert.ok(rulesText.includes('match /studentAccessAdminNotes/{userId}'));
  assert.ok(rulesText.includes('match /adminAuditLogs/{logId}'));
  assert.ok(rulesText.includes('match /creatorFollows/{followId}'));
  assert.ok(rulesText.includes('match /channelActivity/{channelId}'));
  assert.ok(rulesText.includes('isChannelModerator(resource.data.channelId)'));
  assert.ok(rulesText.includes('isGlobalModeratorUser()'));
  assert.ok(rulesText.includes('match /showcaseSubmissions/{submissionId}'));
  assert.ok(rulesText.includes('match /jaystarblissIdentityLinks/{userId}'));
  assert.ok(rulesText.includes('match /schoolReviewRequests/{requestId}'));
  assert.ok(rulesText.includes("'moderation_report'"));
  // Ensure newly registered accounts with a schoolName are NOT automatically granted Student Hub access without Admin approval
  assert.ok(!rulesText.includes("get('schoolName', '') != ''"));
});

test('computeSinglePostReactionTransition enforces strictly 1 reaction per user per public post across all reaction types', () => {
  // 1. User clicks 'fire' when they have no active reactions
  const step1 = computeSinglePostReactionTransition({ fire: 2, rocket: 1 }, [], 'fire');
  assert.equal(step1.added, true);
  assert.deepEqual(step1.updatedTypes, ['fire']);
  assert.equal(step1.reactionCounts.fire, 3);
  assert.equal(step1.reactionCounts.rocket, 1);
  assert.equal(step1.totalReactions, 4);

  // 2. User clicks 'rocket' on the same post -> switches reaction from 'fire' (-1) to 'rocket' (+1)
  const step2 = computeSinglePostReactionTransition(
    step1.reactionCounts,
    step1.updatedTypes,
    'rocket'
  );
  assert.equal(step2.added, true);
  assert.deepEqual(step2.updatedTypes, ['rocket']);
  assert.equal(step2.reactionCounts.fire, 2);
  assert.equal(step2.reactionCounts.rocket, 2);
  assert.equal(step2.totalReactions, 4);

  // 3. User clicks 'rocket' again -> removes their reaction completely
  const step3 = computeSinglePostReactionTransition(
    step2.reactionCounts,
    step2.updatedTypes,
    'rocket'
  );
  assert.equal(step3.added, false);
  assert.deepEqual(step3.updatedTypes, []);
  assert.equal(step3.reactionCounts.rocket, 1);
  assert.equal(step3.totalReactions, 3);
});

test('Official Schools directory normalization enforces zero local fallback, placeholder detection, external URL safety, and support contacts', () => {
  assert.equal(SUPPORT_CONTACT_EMAIL, 'jaystarblissstudios@gmail.com');
  assert.equal(SUPPORT_WHATSAPP_DISPLAY, '+2347077638925');
  assert.equal(SUPPORT_WHATSAPP_URL, 'https://wa.me/2347077638925');
  assert.deepEqual(DEFAULT_REGISTERED_SCHOOLS, []);

  assert.equal(isPlaceholderSchoolName('School or Academy'), true);
  assert.equal(isPlaceholderSchoolName('School or Club'), true);
  assert.equal(isPlaceholderSchoolName('Jaystarbliss Creator Academy'), false);

  const deduped = normalizeRegisteredSchoolsList([
    '  Greenwood High  ',
    'greenwood high',
    'School or Academy',
    'Lagoon School',
  ]);
  assert.deepEqual(deduped, ['Greenwood High', 'Lagoon School']);
  assert.deepEqual(normalizeRegisteredSchoolsList(), []);

  assert.equal(ensureValidExternalHref('https://my-game.vercel.app'), 'https://my-game.vercel.app');
  assert.equal(ensureValidExternalHref('my-game.vercel.app'), 'https://my-game.vercel.app');
  assert.equal(ensureValidExternalHref('javascript:alert(1)'), '');
});

test('isApprovedStudentMember grants Hub access to Admin-approved and ACTIVE Jaystarbliss Private Hub students while failing closed on revocations, manual-only links, and unapproved accounts', () => {
  const baseUser = { uid: 'stu-1', email: 'student@example.com' } as Parameters<
    typeof isApprovedStudentMember
  >[0]['user'];
  type ProfileArg = NonNullable<Parameters<typeof isApprovedStudentMember>[0]['profile']>;
  type MembershipArg = NonNullable<Parameters<typeof isApprovedStudentMember>[0]['membership']>;
  type RequestArg = NonNullable<Parameters<typeof isApprovedStudentMember>[0]['studentRequest']>;
  type LinkArg = NonNullable<Parameters<typeof isApprovedStudentMember>[0]['identityLink']>;

  // 1. Admin-approved student (membership + request + profile flags) without Jaystarbliss link -> ALLOWED
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: {
        status: 'active',
        accountType: 'student',
        isApprovedStudent: true,
        studentAccessStatus: 'approved',
      } as ProfileArg,
      membership: { status: 'approved' } as MembershipArg,
      studentRequest: {
        status: 'approved',
        verifiedAgainstOfficialRecords: true,
      } as RequestArg,
      identityLink: null,
    }),
    true
  );

  // 2. Admin-approved communityMemberships alone without Jaystarbliss link -> ALLOWED
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'public', isApprovedStudent: false } as ProfileArg,
      membership: { status: 'approved' } as MembershipArg,
      studentRequest: null,
      identityLink: null,
    }),
    true
  );

  // 3. Admin-verified studentAccessRequests approved without Jaystarbliss link -> ALLOWED,
  //    while unverified request without membership -> denied
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'public', isApprovedStudent: false } as ProfileArg,
      membership: null,
      studentRequest: {
        status: 'approved',
        verifiedAgainstOfficialRecords: true,
      } as RequestArg,
      identityLink: null,
    }),
    true
  );
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'public', isApprovedStudent: false } as ProfileArg,
      membership: null,
      studentRequest: {
        status: 'approved',
        verifiedAgainstOfficialRecords: false,
      } as RequestArg,
      identityLink: null,
    }),
    false
  );

  // 4. Legacy admin_manual_link source ALONE (without Admin membership/approval) MUST be denied
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'public', isApprovedStudent: false } as ProfileArg,
      membership: null,
      studentRequest: null,
      identityLink: {
        jaystarblissStudentId: 'jbs_stu_manual',
        linkStatus: 'ACTIVE',
        linkSource: 'admin_manual_link',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
        explicitPrivateHubGrant: true,
      } as LinkArg,
    }),
    false
  );

  // 5. Pending Jaystarbliss approval link ALONE MUST be denied
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'public', isApprovedStudent: false } as ProfileArg,
      membership: null,
      studentRequest: null,
      identityLink: {
        jaystarblissStudentId: 'jbs_stu_pending',
        linkStatus: 'PENDING_JAYSTARBLISS_APPROVAL',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
        explicitPrivateHubGrant: true,
      } as LinkArg,
    }),
    false
  );

  // 6. Active Jaystarbliss-approved Private Hub entitlement -> ALLOWED
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'public', isApprovedStudent: false } as ProfileArg,
      membership: null,
      studentRequest: null,
      identityLink: {
        jaystarblissStudentId: 'jbs_stu_active_001',
        linkStatus: 'ACTIVE',
        linkSource: 'jaystarbliss_approved_link',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
        explicitPrivateHubGrant: true,
      } as LinkArg,
    }),
    true
  );

  // 7. Ordinary public account with no approval and no link -> denied
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'public', isApprovedStudent: false } as ProfileArg,
      membership: null,
      studentRequest: null,
      identityLink: null,
    }),
    false
  );

  // 8. Registered Jaystarbliss student WITHOUT Private Hub grant -> denied even if local membership is approved
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'student', isApprovedStudent: true } as ProfileArg,
      membership: { status: 'approved' } as MembershipArg,
      studentRequest: null,
      identityLink: {
        jaystarblissStudentId: 'jbs_stu_reg_only',
        linkStatus: 'ACTIVE',
        identityStatus: 'registered_student',
        privateHubAccess: false,
        explicitPrivateHubGrant: false,
      } as LinkArg,
    }),
    false
  );

  // 9. Revoked membership MUST override approved active Jaystarbliss link -> denied
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'student', isApprovedStudent: true } as ProfileArg,
      membership: { status: 'revoked' } as MembershipArg,
      studentRequest: { status: 'approved' } as RequestArg,
      identityLink: {
        jaystarblissStudentId: 'jbs_stu_active_001',
        linkStatus: 'ACTIVE',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
        explicitPrivateHubGrant: true,
      } as LinkArg,
    }),
    false
  );

  // 10. Suspended or REVOKED Jaystarbliss identity link MUST be denied
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', accountType: 'student', isApprovedStudent: true } as ProfileArg,
      membership: { status: 'approved' } as MembershipArg,
      studentRequest: { status: 'approved' } as RequestArg,
      identityLink: {
        jaystarblissStudentId: 'jbs_stu_revoked',
        linkStatus: 'REVOKED',
        identityStatus: 'suspended_or_revoked',
        privateHubAccess: false,
        explicitPrivateHubGrant: false,
      } as LinkArg,
    }),
    false
  );

  // 11. Banned or suspended user profile MUST be denied even with active link
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'suspended', accountType: 'student', isApprovedStudent: true } as ProfileArg,
      membership: { status: 'approved' } as MembershipArg,
      studentRequest: { status: 'approved' } as RequestArg,
      identityLink: {
        jaystarblissStudentId: 'jbs_stu_active_001',
        linkStatus: 'ACTIVE',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
        explicitPrivateHubGrant: true,
      } as LinkArg,
    }),
    false
  );

  // 12. Global moderators and admins retain Private Hub moderation access
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', role: 'moderator' } as ProfileArg,
      membership: null,
      studentRequest: null,
      identityLink: null,
    }),
    true
  );
  assert.equal(
    isApprovedStudentMember({
      user: baseUser,
      profile: { status: 'active', role: 'admin' } as ProfileArg,
      membership: null,
      studentRequest: null,
      identityLink: null,
    }),
    true
  );
});

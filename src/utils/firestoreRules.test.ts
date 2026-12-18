import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';

const WORKSPACE_ROOT = process.cwd();
const RULES = fs.readFileSync(path.join(WORKSPACE_ROOT, 'firestore.rules'), 'utf8');
const BLUEPRINT = JSON.parse(
  fs.readFileSync(path.join(WORKSPACE_ROOT, 'firebase-blueprint.json'), 'utf8')
) as { firestore: Record<string, unknown> };

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST?.trim() || '';

// ============================================================================
// 1. STATIC CONTRACT ASSERTIONS (always verified even without Java emulator)
// ============================================================================

test('firestore.rules enforces default-deny and authorizes Admin-approved or Jaystarbliss-approved Private Hub access while failing closed on revocations and non-Hub links', () => {
  assert.match(RULES, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
  assert.match(RULES, /function hasActiveJaystarblissPrivateHubLink\(\)/);
  assert.match(RULES, /function hasAdminApprovedStudentAccess\(\)/);
  assert.match(RULES, /function isNotExplicitlyDeniedByJaystarblissLink\(\)/);
  assert.match(RULES, /function canPublishProtectedStudentContent\(\)/);

  const helperStart = RULES.indexOf('function hasActiveJaystarblissPrivateHubLink()');
  const helperBlock = RULES.slice(helperStart, helperStart + 1100);
  assert.match(helperBlock, /exists\(\/databases\/\$\(database\)\/documents\/jaystarblissIdentityLinks/);
  assert.match(helperBlock, /linkStatus/);
  assert.match(helperBlock, /'ACTIVE'/);
  assert.match(helperBlock, /admin_manual_link/);
  assert.match(helperBlock, /active_private_hub/);
  assert.match(helperBlock, /privateHubAccess/);
  assert.match(helperBlock, /explicitPrivateHubGrant/);

  const approvedStart = RULES.indexOf('function isApprovedStudent()');
  const approvedBlock = RULES.slice(approvedStart, approvedStart + 900);
  assert.match(approvedBlock, /hasActiveJaystarblissPrivateHubLink\(\)/);
  assert.match(approvedBlock, /hasAdminApprovedStudentAccess\(\)/);
  assert.match(approvedBlock, /isNotSuspendedJaystarblissLink\(\)/);
  assert.match(approvedBlock, /isNotExplicitlyDeniedByJaystarblissLink\(\)/);
  assert.match(approvedBlock, /isNotRevokedMembership\(\)/);
  assert.match(approvedBlock, /isAdmin\(\)/);
  assert.match(approvedBlock, /isGlobalModeratorUser\(\)/);
});

test('firestore.rules denies direct client creation of publicPosts (even seed-* IDs) and showcaseSubmissions', () => {
  const publicPostsStart = RULES.indexOf('match /publicPosts/{postId}');
  const publicPostsBlock = RULES.slice(publicPostsStart, publicPostsStart + 1400);
  assert.match(publicPostsBlock, /allow create: if isAdmin\(\);/);
  assert.doesNotMatch(publicPostsBlock, /postId\.matches\('\^seed-\.\*'\)/);
  assert.doesNotMatch(publicPostsBlock, /allow create:[\s\S]*isApprovedStudent\(\)/);
  assert.match(publicPostsBlock, /isPublicCommunityMember\(\)/);

  const showcaseStart = RULES.indexOf('match /showcaseSubmissions/{submissionId}');
  const showcaseBlock = RULES.slice(showcaseStart, showcaseStart + 500);
  assert.match(showcaseBlock, /allow create, update, delete: if isAdmin\(\)/);
});

test('firestore.rules locks privilege escalation fields on /users/{userId} updates', () => {
  const usersStart = RULES.indexOf('match /users/{userId}');
  const usersBlock = RULES.slice(usersStart, usersStart + 1600);
  for (const field of [
    'role',
    'status',
    'publishingDisabled',
    'accountType',
    'isApprovedStudent',
    'studentAccessStatus',
    'schoolNameVerified',
  ]) {
    assert.ok(
      usersBlock.includes(`'${field}'`),
      `Expected /users/{userId} update rule to lock privilege field ${field}`
    );
  }
});

test('firestore.rules restricts Private Hub reads (/presence, /channelActivity, /community_channels, /community_groups) to Hub members & moderators', () => {
  for (const matcher of [
    'match /presence/{userId}',
    'match /channelActivity/{channelId}',
    'match /community_channels/{channelId}',
    'match /community_groups/{groupId}',
  ]) {
    const idx = RULES.indexOf(matcher);
    assert.ok(idx !== -1, `Missing Firestore rule block: ${matcher}`);
    const block = RULES.slice(idx, idx + 450);
    assert.doesNotMatch(block, /allow read:\s*if true;/);
    assert.match(block, /isApprovedStudent\(\)/);
  }
});

test('firestore.rules enforces server-only write denial on all V1.1 ecosystem collections & allows member creation of schoolReviewRequests', () => {
  const serverWriteDenied = [
    'match /jaystarblissIdentityLinks/{userId}',
    'match /officialSchools/{schoolId}',
    'match /jaystarblissShowcaseForwards/{forwardId}',
    'match /integrationStatus/{docId}',
    'match /integrationDiagnostics/{eventId}',
    'match /jaystarblissIdentityLinkRequests/{requestId}',
    'match /jaystarblissIncomingShares/{shareId}',
  ];

  for (const matcher of serverWriteDenied) {
    const idx = RULES.indexOf(matcher);
    assert.ok(idx !== -1, `Missing Firestore rule block: ${matcher}`);
    const block = RULES.slice(idx, idx + 320);
    assert.match(block, /allow write: if false;/, `Expected write denial in ${matcher}`);
  }

  const completelyServerOnly = [
    'match /jaystarblissStudentIndex/{studentId}',
    'match /ssoChallenges/{nonceId}',
    'match /integrationReplayNonces/{nonceId}',
    'match /integrationProcessedEvents/{eventId}',
    'match /cloudinaryAssetRegistry/{assetId}',
    'match /ssoPortalHandoffs/{handoffId}',
  ];

  for (const matcher of completelyServerOnly) {
    const idx = RULES.indexOf(matcher);
    assert.ok(idx !== -1, `Missing server-only rule block: ${matcher}`);
    const block = RULES.slice(idx, idx + 250);
    assert.match(block, /allow read, write: if false;/, `Expected read+write denial in ${matcher}`);
  }

  const reviewIdx = RULES.indexOf('match /schoolReviewRequests/{requestId}');
  assert.ok(reviewIdx !== -1, 'Missing /schoolReviewRequests/{requestId} rule block');
  const reviewBlock = RULES.slice(reviewIdx, reviewIdx + 700);
  assert.match(reviewBlock, /isPublicCommunityMember\(\)/);
  assert.match(reviewBlock, /request\.resource\.data\.status == 'pending'/);
});

test('firebase-blueprint.json includes all V1.1 server-only ecosystem collections and schoolReviewRequests', () => {
  const requiredPaths = [
    '/jaystarblissIdentityLinks/{userId}',
    '/jaystarblissStudentIndex/{studentId}',
    '/jaystarblissIdentityLinkRequests/{requestId}',
    '/jaystarblissIncomingShares/{shareId}',
    '/ssoPortalHandoffs/{handoffId}',
    '/officialSchools/{schoolId}',
    '/jaystarblissShowcaseForwards/{forwardId}',
    '/integrationStatus/{docId}',
    '/integrationDiagnostics/{eventId}',
    '/ssoChallenges/{nonceId}',
    '/integrationReplayNonces/{nonceId}',
    '/integrationProcessedEvents/{eventId}',
    '/cloudinaryAssetRegistry/{assetId}',
    '/schoolReviewRequests/{requestId}',
  ];
  for (const p of requiredPaths) {
    assert.ok(p in BLUEPRINT.firestore, `Missing blueprint collection path: ${p}`);
  }
});

// ============================================================================
// 2. LIVE EMULATOR TESTS ACROSS ALL 8 ROLE TIERS (@firebase/rules-unit-testing)
//    Runs automatically in CI (`firebase emulators:exec --only firestore`).
//    Gracefully skipped when FIRESTORE_EMULATOR_HOST is not set.
// ============================================================================

test(
  'Firestore Emulator 8-role-tier security matrix enforces Public vs Private Hub isolation',
  { skip: !EMULATOR_HOST ? 'Requires FIRESTORE_EMULATOR_HOST (Java Firestore Emulator)' : false },
  async () => {
    const [host, portStr] = EMULATOR_HOST.split(':');
    const port = Number(portStr) || 8080;

    const testEnv: RulesTestEnvironment = await initializeTestEnvironment({
      projectId: 'buildbuds-rules-test',
      firestore: {
        host,
        port,
        rules: RULES,
      },
    });

    try {
      // Seed baseline documents bypassing security rules
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        // Public post
        await db.doc('publicPosts/post_pub_1').set({
          id: 'post_pub_1',
          authorId: 'uid_active_hub',
          title: 'Solar Car',
          status: 'published',
          reactionCounts: {},
          totalReactions: 0,
          commentCount: 0,
        });
        // Channel & private hub message
        await db.doc('community_channels/general').set({
          id: 'general',
          name: 'General',
          moderatorIds: ['uid_chan_mod'],
          kickedUserIds: [],
        });
        await db.doc('messages/msg_1').set({
          id: 'msg_1',
          channelId: 'general',
          authorId: 'uid_active_hub',
          authorName: 'Hub Student',
          text: 'Hello hub',
          createdAt: '2026-12-11T10:00:00.000Z',
        });
        // Official school
        await db.doc('officialSchools/sch_1').set({
          id: 'sch_1',
          name: 'Sunrise STEM Academy',
          affiliationStatus: 'active',
          source: 'jaystarbliss_official',
        });

        // 8 role tier fixtures:
        // Tier 2: Public authenticated user (no identity link)
        await db.doc('users/uid_public').set({
          uid: 'uid_public',
          displayName: 'Public User',
          avatarColor: '#000',
          role: 'member',
          status: 'active',
          accountType: 'public',
          isApprovedStudent: false,
          studentAccessStatus: 'none',
          schoolNameVerified: false,
          publishingDisabled: false,
        });
        // Tier 3: Registered student WITHOUT Private Hub grant
        await db.doc('users/uid_reg_only').set({
          uid: 'uid_reg_only',
          displayName: 'Registered Student',
          avatarColor: '#000',
          role: 'member',
          status: 'active',
          accountType: 'public',
          isApprovedStudent: false,
          studentAccessStatus: 'not_requested',
          schoolNameVerified: false,
          publishingDisabled: false,
        });
        await db.doc('jaystarblissIdentityLinks/uid_reg_only').set({
          buildBudsUid: 'uid_reg_only',
          jaystarblissStudentId: 'stu_reg_only',
          identityStatus: 'registered_student',
          privateHubAccess: false,
          explicitPrivateHubGrant: false,
        });
        // Tier 4: Active Private Hub student
        await db.doc('users/uid_active_hub').set({
          uid: 'uid_active_hub',
          displayName: 'Hub Student',
          avatarColor: '#000',
          role: 'member',
          status: 'active',
          accountType: 'student',
          isApprovedStudent: true,
          studentAccessStatus: 'approved',
          schoolNameVerified: true,
          publishingDisabled: false,
        });
        await db.doc('jaystarblissIdentityLinks/uid_active_hub').set({
          buildBudsUid: 'uid_active_hub',
          jaystarblissStudentId: 'stu_active_hub',
          linkStatus: 'ACTIVE',
          linkSource: 'jaystarbliss_approved_link',
          identityStatus: 'active_private_hub',
          privateHubAccess: true,
          explicitPrivateHubGrant: true,
        });
        await db.doc('communityMemberships/uid_active_hub').set({
          uid: 'uid_active_hub',
          status: 'approved',
        });
        // Tier 4b: Admin-approved Private Hub student WITHOUT a jaystarblissIdentityLinks doc
        await db.doc('users/uid_admin_approved').set({
          uid: 'uid_admin_approved',
          displayName: 'Admin Approved Student',
          avatarColor: '#000',
          role: 'member',
          status: 'active',
          accountType: 'student',
          isApprovedStudent: true,
          studentAccessStatus: 'approved',
          schoolNameVerified: true,
          publishingDisabled: false,
        });
        await db.doc('communityMemberships/uid_admin_approved').set({
          uid: 'uid_admin_approved',
          status: 'approved',
        });
        // Tier 5: Suspended/revoked student
        await db.doc('users/uid_revoked').set({
          uid: 'uid_revoked',
          displayName: 'Revoked Student',
          avatarColor: '#000',
          role: 'member',
          status: 'suspended',
        });
        await db.doc('jaystarblissIdentityLinks/uid_revoked').set({
          buildBudsUid: 'uid_revoked',
          jaystarblissStudentId: 'stu_revoked',
          identityStatus: 'suspended_or_revoked',
          privateHubAccess: false,
          explicitPrivateHubGrant: false,
        });
        await db.doc('communityMemberships/uid_revoked').set({
          uid: 'uid_revoked',
          status: 'revoked',
        });
        // Tier 6: Channel moderator (approved student + channel moderatorIds)
        await db.doc('users/uid_chan_mod').set({
          uid: 'uid_chan_mod',
          displayName: 'Channel Mod',
          avatarColor: '#000',
          role: 'member',
          status: 'active',
        });
        await db.doc('jaystarblissIdentityLinks/uid_chan_mod').set({
          buildBudsUid: 'uid_chan_mod',
          jaystarblissStudentId: 'stu_chan_mod',
          linkStatus: 'ACTIVE',
          linkSource: 'jaystarbliss_approved_link',
          identityStatus: 'active_private_hub',
          privateHubAccess: true,
          explicitPrivateHubGrant: true,
        });
        // Tier 7: Global moderator
        await db.doc('users/uid_global_mod').set({
          uid: 'uid_global_mod',
          displayName: 'Global Mod',
          avatarColor: '#000',
          role: 'moderator',
          status: 'active',
        });
        // Tier 8: Super admin
        await db.doc('users/uid_admin').set({
          uid: 'uid_admin',
          displayName: 'Super Admin',
          avatarColor: '#000',
          role: 'admin',
          status: 'active',
        });
      });

      const guestDb = testEnv.unauthenticatedContext().firestore();
      const publicDb = testEnv.authenticatedContext('uid_public').firestore();
      const regOnlyDb = testEnv.authenticatedContext('uid_reg_only').firestore();
      const activeHubDb = testEnv.authenticatedContext('uid_active_hub').firestore();
      const adminApprovedDb = testEnv.authenticatedContext('uid_admin_approved').firestore();
      const revokedDb = testEnv.authenticatedContext('uid_revoked').firestore();
      const chanModDb = testEnv.authenticatedContext('uid_chan_mod').firestore();
      const globalModDb = testEnv.authenticatedContext('uid_global_mod').firestore();
      const adminDb = testEnv.authenticatedContext('uid_admin', { admin: true }).firestore();

      // 1. Unauthenticated guest can read publicPosts & officialSchools, but CANNOT read Private Hub messages or write
      await assertSucceeds(guestDb.doc('publicPosts/post_pub_1').get());
      await assertSucceeds(guestDb.doc('officialSchools/sch_1').get());
      await assertFails(guestDb.doc('messages/msg_1').get());
      await assertFails(guestDb.doc('community_channels/general').get());
      await assertFails(guestDb.doc('publicPosts/post_pub_1/comments/c1').set({ text: 'hi' }));

      // 2. Public authenticated user can comment on publicPosts and submit schoolReviewRequests,
      //    but CANNOT escalate privileges, write officialSchools, write publicPosts, or read Private Hub messages
      await assertSucceeds(
        publicDb.doc('publicPosts/post_pub_1/comments/c_pub').set({
          postId: 'post_pub_1',
          authorId: 'uid_public',
          text: 'Awesome work!',
          status: 'active',
        })
      );
      await assertSucceeds(
        publicDb.doc('schoolReviewRequests/srr_pub_1').set({
          requesterUid: 'uid_public',
          requestedSchoolName: 'New Partner Academy',
          status: 'pending',
        })
      );
      await assertFails(publicDb.doc('messages/msg_1').get());
      await assertFails(publicDb.doc('users/uid_public').update({ role: 'admin' }));
      await assertFails(publicDb.doc('users/uid_public').update({ isApprovedStudent: true }));
      await assertFails(publicDb.doc('officialSchools/sch_rogue').set({ name: 'Rogue School' }));

      // 3. Registered student WITHOUT Private Hub entitlement CANNOT read or post in Private Hub
      await assertFails(regOnlyDb.doc('messages/msg_1').get());
      await assertFails(
        regOnlyDb.doc('messages/msg_reg_spoof').set({
          channelId: 'general',
          authorId: 'uid_reg_only',
          authorName: 'Registered',
          text: 'Trying to bypass gate',
        })
      );

      // 4. Active Private Hub student CAN read & post Hub messages, CANNOT self-create publicPosts or edit identityLinks
      await assertSucceeds(activeHubDb.doc('messages/msg_1').get());
      await assertSucceeds(
        activeHubDb.doc('messages/msg_hub_new').set({
          channelId: 'general',
          authorId: 'uid_active_hub',
          authorName: 'Hub Student',
          text: 'Verified builder message',
        })
      );
      await assertFails(
        activeHubDb.doc('publicPosts/post_client_spoof').set({
          id: 'post_client_spoof',
          authorId: 'uid_active_hub',
          title: 'Spoofed direct post',
          status: 'published',
        })
      );
      await assertFails(
        activeHubDb.doc('jaystarblissIdentityLinks/uid_active_hub').update({ identityStatus: 'admin' })
      );

      // 4b. Build Buds Admin-approved student (without Jaystarbliss link) CAN read & post in Private Hub,
      //     yet CANNOT self-create publicPosts or edit jaystarblissIdentityLinks
      await assertSucceeds(adminApprovedDb.doc('messages/msg_1').get());
      await assertSucceeds(
        adminApprovedDb.doc('messages/msg_admin_approved_new').set({
          channelId: 'general',
          authorId: 'uid_admin_approved',
          authorName: 'Admin Approved Student',
          text: 'Approved by Build Buds Admin',
        })
      );
      await assertFails(
        adminApprovedDb.doc('publicPosts/post_admin_approved_spoof').set({
          id: 'post_admin_approved_spoof',
          authorId: 'uid_admin_approved',
          title: 'Spoofed direct post',
          status: 'published',
        })
      );
      await assertFails(
        adminApprovedDb.doc('jaystarblissIdentityLinks/uid_admin_approved').set({
          identityStatus: 'active_private_hub',
        })
      );

      // 5. Suspended/revoked student is strictly denied Hub access
      await assertFails(revokedDb.doc('messages/msg_1').get());
      await assertFails(
        revokedDb.doc('messages/msg_revoked').set({
          channelId: 'general',
          authorId: 'uid_revoked',
          authorName: 'Revoked',
          text: 'Blocked',
        })
      );

      // 6. Channel moderator can update pinned status on channel messages
      await assertSucceeds(
        chanModDb.doc('messages/msg_1').update({
          isPinned: true,
          pinnedAtMillis: Date.now(),
          pinnedBy: 'uid_chan_mod',
          updatedAt: '2026-12-11T10:05:00.000Z',
        })
      );

      // 7. Global moderator can update publicPosts moderation fields, CANNOT write jaystarblissIdentityLinks or ssoChallenges
      await assertSucceeds(
        globalModDb.doc('publicPosts/post_pub_1').update({
          authorId: 'uid_active_hub',
          featured: true,
        })
      );
      await assertFails(globalModDb.doc('ssoChallenges/nonce_1').get());

      // 8. Admin can create publicPosts, yet even Admin CANNOT write strictly server-only collections
      await assertSucceeds(
        adminDb.doc('publicPosts/post_admin_1').set({
          id: 'post_admin_1',
          authorId: 'uid_admin',
          title: 'Announcement',
          status: 'published',
        })
      );
      await assertFails(adminDb.doc('jaystarblissIdentityLinks/uid_active_hub').set({ fake: true }));
      await assertFails(adminDb.doc('officialSchools/sch_fake').set({ fake: true }));
      await assertFails(adminDb.doc('ssoChallenges/nonce_fake').set({ fake: true }));
    } finally {
      await testEnv.cleanup();
    }
  }
);

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  BUILD_BUDS_SERVICE_ID,
  buildCanonicalSignaturePayload,
  buildCanonicalWebhookPayload,
  buildDeterministicForwardIdempotencyKey,
  CANONICAL_HMAC_TEST_VECTOR,
  CANONICAL_WEBHOOK_TEST_VECTOR,
  clearRateLimitBucketsForTests,
  clearReplayNonceCacheForTests,
  computeBodySha256,
  computeHmacSha256Hex,
  createSignedSsoStateToken,
  formatV1Signature,
  getInboundKeyIdDisplay,
  getOutboundKeyId,
  isSecureHttpsUrl,
  JAYSTARBLISS_SERVICE_ID,
  signServiceRequest,
  signWebhookRequest,
  validateStrictSsoRedirectUri,
  verifyServiceRequestSignature,
  verifyServiceRequestSignaturePersistent,
  verifySignedSsoStateToken,
  verifyWebhookSignature,
  verifyWebhookSignaturePersistent,
} from '../../api/_lib/ecosystemSecurity.ts';
import { adminMintFirebaseCustomToken } from '../../api/_lib/firestoreAdmin.ts';
import {
  exchangeJaystarblissSsoCode,
  fetchOfficialSchoolsFromJaystarbliss,
  getJaystarblissConfigState,
  maskEmailAddress,
  normalizeOfficialSchoolRecord,
  searchJaystarblissStudents,
  submitIdentityLinkRequestToJaystarbliss,
} from '../../api/_lib/jaystarblissClient.ts';
import { evaluateStudentPublishingEntitlement } from '../../api/_lib/privateHubEntitlement.ts';
import {
  isApprovedActiveIdentityLinkRecord,
  resolveBuildBudsUidForSso,
} from '../../api/sso/jaystarbliss/exchange.ts';
import { validatePortalHandoffUrl } from '../../api/sso/jaystarbliss/portal-handoff.ts';
import {
  default as cloudinarySignatureHandler,
  resolveCloudinaryUploadPolicy,
  type ApiRequest,
  type ApiResponse,
} from '../../api/cloudinary/signature.ts';
import { default as publishPostHandler } from '../../api/posts/publish.ts';
import { default as submitShowcaseHandler } from '../../api/showcase/submit.ts';
import { default as entitlementStatusHandler } from '../../api/entitlement/status.ts';
import {
  default as forwardShowcaseHandler,
  extractReusableCloudinaryMediaRefs,
  resolveApprovedPublicDisplayName,
  validateCloudinaryAssetOwnership,
  validateShowcasePublicityConsent,
} from '../../api/admin/forward-showcase.ts';
import {
  default as schoolsSyncHandler,
  fetchAllPaginatedOfficialSchools,
} from '../../api/schools/sync.ts';
import { default as schoolsRequestReviewHandler } from '../../api/schools/request-review.ts';
import {
  computeCommunityStatisticsAggregate,
  default as communityStatisticsHandler,
} from '../../api/v1/integrations/jaystarbliss/community-statistics.ts';
import {
  default as webhooksHandler,
  parseCanonicalWebhookEnvelope,
} from '../../api/v1/integrations/jaystarbliss/webhooks.ts';
import {
  filterPermittedShareDestinations,
  resolvePermittedShareDestinationsForStudent,
} from '../../api/v1/integrations/jaystarbliss/share-destinations.ts';
import {
  processIncomingJaystarblissShare,
  validateIncomingSharePayload,
} from '../../api/v1/integrations/jaystarbliss/share-content.ts';
import {
  extractPreviewMetadataFromHtml,
  isPrivateOrReservedIp,
  validatePublicFetchUrlSyntax,
} from '../../api/link-preview.ts';
import { computeHonestIntegrationHealthStatus } from '../../api/admin/ecosystem-status.ts';
import {
  default as adminLinkStudentIdentityHandler,
  buildDeterministicLinkIdempotencyKey,
} from '../../api/admin/link-student-identity.ts';
import {
  default as searchJaystarblissStudentsHandler,
  evaluateStudentSearchAmbiguity,
} from '../../api/admin/search-jaystarbliss-students.ts';
import { resolveProjectPreviewSource } from '../components/ProjectPreviewHero.tsx';
import {
  BUILD_BUDS_CANONICAL_ORIGIN,
  BUILD_BUDS_SOCIAL_CARD_URL,
  isPrivateNoIndexRoute,
  resolveRouteSeoMetadata,
} from './seo.ts';
import type { JaystarblissIdentityLink } from '../types/ecosystem.ts';

const WORKSPACE_ROOT = process.cwd();

function createMockRes() {
  let statusCode = 200;
  let body: unknown = undefined;
  const headers: Record<string, string> = {};
  const res: ApiResponse = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: unknown) {
      body = data;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    end(data?: string) {
      if (data !== undefined) body = data;
    },
  };
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
    getHeaders: () => headers,
  };
}

function makeReq(overrides: Partial<ApiRequest> = {}): ApiRequest {
  return {
    method: 'POST',
    url: '/api/test',
    headers: {},
    body: {},
    ...overrides,
  };
}

function makeStudentLink(
  overrides: Partial<JaystarblissIdentityLink> = {}
): JaystarblissIdentityLink {
  const iso = '2026-01-01T00:00:00.000Z';
  return {
    buildBudsUid: 'bb_uid_stu_001',
    jaystarblissStudentId: 'stu-001',
    linkStatus: 'ACTIVE',
    linkSource: 'jaystarbliss_approved_link',
    verifiedAt: iso,
    identityStatus: 'active_private_hub',
    privateHubAccess: true,
    explicitPrivateHubGrant: true,
    entitlementCheckedAt: iso,
    entitlementLastUpdatedAt: iso,
    schoolId: 'sch-001',
    schoolName: 'Jaystarbliss Coding Academy',
    publicityPermission: 'approved',
    linkedAt: iso,
    updatedAt: iso,
    ...overrides,
  };
}

// ============================================================================
// PHASE 13 — 24 MANDATORY SECURITY & INTEGRATION TEST SCENARIOS
// ============================================================================

test('1. Valid Jaystarbliss SSO login validates state, redirect URI, approved 1-to-1 Build Buds UID, and mints RS256 Custom Token', async () => {
  clearReplayNonceCacheForTests();
  const redirectCheck = validateStrictSsoRedirectUri(
    'https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback'
  );
  assert.equal(redirectCheck.valid, true);

  const secret = 'test-sso-state-secret-32-chars-minimum';
  const token = createSignedSsoStateToken({
    nonce: 'nonce_valid_sso_001',
    returnTo: '/hub',
    redirectUri: 'https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback',
    ttlSeconds: 300,
    secret,
  });

  const verified = verifySignedSsoStateToken(token, { secret });
  assert.equal(verified.valid, true);
  assert.equal(verified.payload?.nonce, 'nonce_valid_sso_001');
  assert.equal(verified.payload?.returnTo, '/hub');

  // Resolves existing Build Buds UID ONLY via approved ACTIVE 1-to-1 identity link (no shadow UID)
  const resolved = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: 'jbs-student-42',
    deps: {
      getStudentIndex: async () => ({
        buildBudsUid: 'existing_bb_uid_42',
        linkStatus: 'ACTIVE',
      }),
      getIdentityLink: async () => ({
        buildBudsUid: 'existing_bb_uid_42',
        jaystarblissStudentId: 'jbs-student-42',
        linkStatus: 'ACTIVE',
        linkSource: 'jaystarbliss_approved_link',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
      }),
      getUserDoc: async () => ({ uid: 'existing_bb_uid_42', status: 'active' }),
    },
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.buildBudsUid, 'existing_bb_uid_42');
  const uid1 = resolved.buildBudsUid!;

  // Mint Firebase RS256 Custom Token with ephemeral RSA keypair
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const customToken = adminMintFirebaseCustomToken(
    uid1,
    { jaystarblissLinked: true },
    {
      client_email: 'firebase-adminsdk@build-buds-test.iam.gserviceaccount.com',
      private_key: privateKey,
    }
  );
  const [headerB64, payloadB64, sigB64] = customToken.split('.');
  assert.ok(headerB64 && payloadB64 && sigB64);

  const verify = crypto.createVerify('RSA-SHA256');
  verify.update(`${headerB64}.${payloadB64}`);
  assert.equal(verify.verify(publicKey, Buffer.from(sigB64, 'base64url')), true);

  const decodedPayload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  assert.equal(decodedPayload.uid, uid1);
  assert.equal(
    decodedPayload.aud,
    'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit'
  );
});

test('2. Expired SSO state token fails validation', () => {
  clearReplayNonceCacheForTests();
  const secret = 'test-sso-state-secret-expiry';
  const token = createSignedSsoStateToken({
    nonce: 'nonce_expired_002',
    returnTo: '/community',
    redirectUri: 'https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback',
    ttlSeconds: 60,
    secret,
  });

  const futureSeconds = Math.floor(Date.now() / 1000) + 120;
  const verified = verifySignedSsoStateToken(token, { secret, nowSeconds: futureSeconds });
  assert.equal(verified.valid, false);
  assert.match(verified.error || '', /expired/i);
});

test('3. Replayed SSO state/nonce fails on second attempt', () => {
  clearReplayNonceCacheForTests();
  const secret = 'test-sso-state-secret-replay';
  const token = createSignedSsoStateToken({
    nonce: 'nonce_replay_003',
    returnTo: '/community',
    redirectUri: 'https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback',
    ttlSeconds: 300,
    secret,
  });

  const first = verifySignedSsoStateToken(token, { secret });
  assert.equal(first.valid, true);

  const second = verifySignedSsoStateToken(token, { secret });
  assert.equal(second.valid, false);
  assert.match(second.error || '', /replay|already been used/i);
});

test('4. Forged SSO token or tampered signature fails validation', () => {
  clearReplayNonceCacheForTests();
  const secret = 'test-sso-state-secret-forged';
  const token = createSignedSsoStateToken({
    nonce: 'nonce_forged_004',
    returnTo: '/community',
    redirectUri: 'https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback',
    secret,
  });

  const [payloadB64, sig] = token.split('.');
  const forgedPayload = Buffer.from(
    JSON.stringify({
      nonce: 'nonce_forged_004',
      returnTo: '/admin/student-access',
      redirectUri: 'https://evil.example.com/auth/jaystarbliss/callback',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    }),
    'utf8'
  ).toString('base64url');

  assert.equal(verifySignedSsoStateToken(`${forgedPayload}.${sig}`, { secret }).valid, false);
  assert.equal(verifySignedSsoStateToken(`${payloadB64}.${'0'.repeat(64)}`, { secret }).valid, false);
  assert.equal(verifySignedSsoStateToken('not-a-valid-token', { secret }).valid, false);

  // Open-redirect URI also strictly blocked
  assert.equal(
    validateStrictSsoRedirectUri('https://evil.example.com/auth/jaystarbliss/callback').valid,
    false
  );
  assert.equal(
    validateStrictSsoRedirectUri('https://buildbuds.jaystarblissstudios.com/other-path').valid,
    false
  );
});

test('5. SSO login alone does NOT grant posting access without active Private Hub membership', async () => {
  const result = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'jbs_stu_sso_only',
      email: 'student@school.org',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'jbs_stu_sso_only', status: 'active' }),
      getIdentityLink: async () =>
        makeStudentLink({
          buildBudsUid: 'jbs_stu_sso_only',
          identityStatus: 'identity_verified',
          privateHubAccess: false,
        }),
      authorizeWithJaystarbliss: async () => ({
        ok: true,
        status: 200,
        retriesUsed: 0,
        data: {
          jaystarblissStudentId: 'stu-001',
          authorized: false,
          identityStatus: 'identity_verified',
          privateHubAccess: false,
        },
      }),
      persistEntitlementCheck: async () => {},
    },
  });

  assert.equal(result.allowed, false);
  assert.equal(result.httpStatus, 403);
  assert.equal(result.privateHubAccess, false);
  assert.equal(result.identityStatus, 'identity_verified');
});

test('6. Active Private Hub student CAN publish posts/projects', async () => {
  let persistedStatus = '';
  const result = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'jbs_stu_active',
      email: 'builder@school.org',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'jbs_stu_active', status: 'active' }),
      getIdentityLink: async () => makeStudentLink({ buildBudsUid: 'jbs_stu_active' }),
      authorizeWithJaystarbliss: async () => ({
        ok: true,
        status: 200,
        retriesUsed: 0,
        data: {
          jaystarblissStudentId: 'stu-001',
          authorized: true,
          identityStatus: 'active_private_hub',
          privateHubAccess: true,
          schoolId: 'sch-001',
          schoolName: 'Jaystarbliss Coding Academy',
          publicityPermission: 'approved',
        },
      }),
      persistEntitlementCheck: async (p) => {
        persistedStatus = p.identityStatus;
      },
    },
  });

  assert.equal(result.allowed, true);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.identityStatus, 'active_private_hub');
  assert.equal(result.privateHubAccess, true);
  assert.equal(persistedStatus, 'active_private_hub');
});

test('7. Authenticated non-Private-Hub (unlinked) user CANNOT publish posts/projects', async () => {
  const result = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'public_member_123',
      email: 'visitor@example.com',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'public_member_123', status: 'active' }),
      getIdentityLink: async () => null,
    },
  });

  assert.equal(result.allowed, false);
  assert.equal(result.httpStatus, 403);
  assert.equal(result.linkedToJaystarbliss, false);
  assert.equal(result.identityStatus, 'unlinked');
});

test('8. Registered student without Private Hub access CANNOT publish posts/projects', async () => {
  const result = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'jbs_stu_registered',
      email: 'reg@school.org',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'submit_showcase',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'jbs_stu_registered', status: 'active' }),
      getIdentityLink: async () =>
        makeStudentLink({
          buildBudsUid: 'jbs_stu_registered',
          identityStatus: 'registered_student',
          privateHubAccess: false,
        }),
      authorizeWithJaystarbliss: async () => ({
        ok: true,
        status: 200,
        retriesUsed: 0,
        data: {
          jaystarblissStudentId: 'stu-001',
          authorized: false,
          identityStatus: 'registered_student',
          privateHubAccess: false,
        },
      }),
      persistEntitlementCheck: async () => {},
    },
  });

  assert.equal(result.allowed, false);
  assert.equal(result.httpStatus, 403);
  assert.equal(result.identityStatus, 'registered_student');
});

test('9. Suspended or revoked student CANNOT publish posts/projects and triggers revocation sync', async () => {
  let persistedPrivateHub: boolean | undefined;
  let persistedState = '';
  const result = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'jbs_stu_revoked',
      email: 'revoked@school.org',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'jbs_stu_revoked', status: 'active' }),
      getIdentityLink: async () => makeStudentLink({ buildBudsUid: 'jbs_stu_revoked' }),
      authorizeWithJaystarbliss: async () => ({
        ok: true,
        status: 200,
        retriesUsed: 0,
        data: {
          jaystarblissStudentId: 'stu-001',
          authorized: false,
          identityStatus: 'suspended_or_revoked',
          privateHubAccess: false,
        },
      }),
      persistEntitlementCheck: async (p) => {
        persistedPrivateHub = p.privateHubAccess;
        persistedState = p.identityStatus;
      },
    },
  });

  assert.equal(result.allowed, false);
  assert.equal(result.httpStatus, 403);
  assert.equal(result.identityStatus, 'suspended_or_revoked');
  assert.equal(persistedPrivateHub, false);
  assert.equal(persistedState, 'suspended_or_revoked');
});

test('10. Forged client claims or local role fields CANNOT bypass Private Hub restriction', async () => {
  const result = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'attacker_uid',
      email: 'attacker@example.com',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({
        uid: 'attacker_uid',
        status: 'active',
        role: 'admin',
        privateHubAccess: true,
        identityStatus: 'active_private_hub',
      }),
      getIdentityLink: async () => null,
    },
  });

  assert.equal(result.allowed, false);
  assert.equal(result.httpStatus, 403);

  const mock = createMockRes();
  await publishPostHandler(
    makeReq({
      method: 'POST',
      headers: {},
      body: {
        title: 'Forged Post',
        caption: 'Trying to spoof admin & student ID',
        isAdmin: true,
        privateHubAccess: true,
        jaystarblissStudentId: 'stu-001',
      },
    }),
    mock.res
  );
  assert.equal(mock.getStatus(), 401);
});

test('11. Direct Firestore write attempts to protected collections are denied by firestore.rules', () => {
  const rules = fs.readFileSync(path.join(WORKSPACE_ROOT, 'firestore.rules'), 'utf8');

  // Public student posts cannot be directly created by non-admin clients (only via /api/posts/publish)
  const publicPostsBlock = rules.slice(
    rules.indexOf('match /publicPosts/{postId}'),
    rules.indexOf('match /publicPosts/{postId}') + 1400
  );
  assert.match(publicPostsBlock, /allow create: if isAdmin\(\);/);
  assert.doesNotMatch(publicPostsBlock, /postId\.matches\('\^seed-\.\*'\)/);
  assert.doesNotMatch(publicPostsBlock, /allow create:[\s\S]*isApprovedStudent\(\)/);

  // Showcase submissions cannot be directly created by non-admin clients (only via /api/showcase/submit)
  const showcaseBlock = rules.slice(
    rules.indexOf('match /showcaseSubmissions/{submissionId}'),
    rules.indexOf('match /showcaseSubmissions/{submissionId}') + 500
  );
  assert.match(showcaseBlock, /allow create, update, delete: if isAdmin\(\)/);

  // Server-authoritative ecosystem collections strictly deny all client writes
  const serverOnlyCollections = [
    'match /jaystarblissIdentityLinks/{userId}',
    'match /jaystarblissStudentIndex/{studentId}',
    'match /officialSchools/{schoolId}',
    'match /jaystarblissShowcaseForwards/{forwardId}',
    'match /integrationStatus/{docId}',
    'match /integrationDiagnostics/{eventId}',
    'match /ssoChallenges/{nonceId}',
  ];

  for (const matcher of serverOnlyCollections) {
    const idx = rules.indexOf(matcher);
    assert.ok(idx !== -1, `Missing Firestore rule block: ${matcher}`);
    const block = rules.slice(idx, idx + 350);
    assert.match(block, /allow (read,\s*)?write: if false;/, `Expected server-only write denial in ${matcher}`);
  }
});

test('12. Unauthenticated API calls to protected endpoints are rejected (401/403)', async () => {
  clearRateLimitBucketsForTests();

  const endpoints: Array<{
    name: string;
    handler: typeof publishPostHandler;
    method: string;
    url: string;
  }> = [
    { name: '/api/posts/publish', handler: publishPostHandler, method: 'POST', url: '/api/posts/publish' },
    { name: '/api/showcase/submit', handler: submitShowcaseHandler, method: 'POST', url: '/api/showcase/submit' },
    { name: '/api/cloudinary/signature', handler: cloudinarySignatureHandler, method: 'POST', url: '/api/cloudinary/signature' },
    { name: '/api/entitlement/status', handler: entitlementStatusHandler, method: 'GET', url: '/api/entitlement/status' },
    { name: '/api/admin/forward-showcase', handler: forwardShowcaseHandler, method: 'POST', url: '/api/admin/forward-showcase' },
    { name: '/api/schools/sync', handler: schoolsSyncHandler, method: 'POST', url: '/api/schools/sync' },
    { name: '/api/schools/request-review', handler: schoolsRequestReviewHandler, method: 'POST', url: '/api/schools/request-review' },
    {
      name: '/api/v1/integrations/jaystarbliss/community-statistics',
      handler: communityStatisticsHandler,
      method: 'GET',
      url: '/api/v1/integrations/jaystarbliss/community-statistics',
    },
    {
      name: '/api/v1/integrations/jaystarbliss/webhooks',
      handler: webhooksHandler,
      method: 'POST',
      url: '/api/v1/integrations/jaystarbliss/webhooks',
    },
  ];

  for (const ep of endpoints) {
    const mock = createMockRes();
    await ep.handler(makeReq({ method: ep.method, url: ep.url, headers: {} }), mock.res);
    assert.ok(
      mock.getStatus() === 401 || mock.getStatus() === 403,
      `Expected 401 or 403 for unauthenticated ${ep.name}, got ${mock.getStatus()}`
    );
  }
});

test('13. Unauthorized (non-admin) users CANNOT forward projects to Jaystarbliss Showcase', async () => {
  const mock = createMockRes();
  await forwardShowcaseHandler(
    makeReq({
      method: 'POST',
      url: '/api/admin/forward-showcase',
      headers: { authorization: 'Bearer invalid-non-admin-token' },
      body: { projectId: 'post_123' },
    }),
    mock.res
  );
  assert.equal(mock.getStatus(), 403);
  assert.match(String(mock.getBody().error || ''), /administrators/i);
});

test('14 & 15 & 16. Admin showcase forwarding uses deterministic Idempotency-Key, sets autoPublish: false, and preserves ownership', () => {
  const keyA1 = buildDeterministicForwardIdempotencyKey('post_abc_123');
  const keyA2 = buildDeterministicForwardIdempotencyKey('post_abc_123');
  const keyB = buildDeterministicForwardIdempotencyKey('post_xyz_999');

  assert.equal(keyA1, keyA2);
  assert.notEqual(keyA1, keyB);
  assert.equal(keyA1, 'bb-showcase-forward:v1:post_abc_123');

  // Verify forward-showcase.ts enforces autoPublish: false, consent validation, and never writes to publicPosts
  const forwardSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'api/admin/forward-showcase.ts'),
    'utf8'
  );
  assert.match(forwardSrc, /autoPublish:\s*false/);
  assert.match(forwardSrc, /validateShowcasePublicityConsent/);
  assert.match(forwardSrc, /validateCloudinaryAssetOwnership/);
  assert.doesNotMatch(forwardSrc, /adminSetDoc\(`publicPosts\//);
});

test('17. Signed V1.1 webhooks verify 6-line HMAC with v1= prefix, delivery/event IDs, slot-matched key rotation, tampering, skew, and replay protection', () => {
  clearReplayNonceCacheForTests();
  const primary = 'primary-jbs-wh-hmac-secret-v2-strong';
  const previous = 'previous-jbs-wh-hmac-secret-v1-strong';
  const eventId = 'evt_showcase_001';
  const rawBody = JSON.stringify({
    apiVersion: 'v1',
    eventId,
    eventType: 'showcase.status_updated',
    payload: {
      sourceProjectId: 'post_123',
      status: 'under_review',
    },
  });

  // 1. Signed with primary secret, jaystarbliss-studios serviceId, and jbs-wh-k1 succeeds
  const primaryHeaders = signWebhookRequest({
    eventId,
    deliveryId: 'dlv_showcase_001',
    body: rawBody,
    secret: primary,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k1',
  });
  assert.ok(primaryHeaders['X-JBS-Signature'].startsWith('v1='));
  assert.equal(primaryHeaders['X-JBS-Delivery-Id'], 'dlv_showcase_001');
  assert.equal(primaryHeaders['X-JBS-Event-Id'], eventId);

  const vPrimary = verifyWebhookSignature({
    headers: primaryHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    previousKeyId: 'jbs-wh-k0',
    expectedEventId: eventId,
    primarySecret: primary,
    previousSecret: previous,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vPrimary.valid, true);
  assert.equal(vPrimary.usedPreviousSecret, false);
  assert.equal(vPrimary.serviceId, JAYSTARBLISS_SERVICE_ID);
  assert.equal(vPrimary.deliveryId, 'dlv_showcase_001');

  // 2. Wrong X-JBS-Key-Id fails immediately
  const wrongKeyHeaders = signWebhookRequest({
    eventId,
    body: rawBody,
    secret: primary,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'rogue-key',
  });
  const vWrongKey = verifyWebhookSignature({
    headers: wrongKeyHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    previousKeyId: 'jbs-wh-k0',
    primarySecret: primary,
    previousSecret: previous,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vWrongKey.valid, false);
  assert.match(vWrongKey.error || '', /Unauthorized X-JBS-Key-Id/i);

  // 3. Wrong X-JBS-Service-Id fails immediately
  const wrongServiceHeaders = signWebhookRequest({
    eventId,
    body: rawBody,
    secret: primary,
    serviceId: 'rogue-client',
    keyId: 'jbs-wh-k1',
  });
  const vWrongService = verifyWebhookSignature({
    headers: wrongServiceHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    primarySecret: primary,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vWrongService.valid, false);
  assert.match(vWrongService.error || '', /Unauthorized X-JBS-Service-Id/i);

  // 4. Replay of same signed webhook fails immediately
  const vReplay = verifyWebhookSignature({
    headers: primaryHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    previousKeyId: 'jbs-wh-k0',
    primarySecret: primary,
    previousSecret: previous,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vReplay.valid, false);
  assert.match(vReplay.error || '', /replay/i);

  // 5. Slot-matched rotation: previous key ID signed with previous secret succeeds
  const prevHeaders = signWebhookRequest({
    eventId,
    body: rawBody,
    secret: previous,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k0',
  });
  const vPrev = verifyWebhookSignature({
    headers: prevHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    previousKeyId: 'jbs-wh-k0',
    primarySecret: primary,
    previousSecret: previous,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vPrev.valid, true);
  assert.equal(vPrev.usedPreviousSecret, true);
  assert.equal(vPrev.keyId, 'jbs-wh-k0');

  // 6. Strict slot mismatch fails: previous secret paired with current keyId OR primary secret paired with previous keyId
  const misSlottedPrevSecretOnPrimaryKey = signWebhookRequest({
    eventId,
    body: rawBody,
    secret: previous,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k1',
  });
  assert.equal(
    verifyWebhookSignature({
      headers: misSlottedPrevSecretOnPrimaryKey,
      rawBody,
      expectedServiceId: JAYSTARBLISS_SERVICE_ID,
      expectedKeyId: 'jbs-wh-k1',
      previousKeyId: 'jbs-wh-k0',
      primarySecret: primary,
      previousSecret: previous,
      replayNamespace: 'test_webhook',
    }).valid,
    false
  );

  const misSlottedPrimarySecretOnPrevKey = signWebhookRequest({
    eventId,
    body: rawBody,
    secret: primary,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k0',
  });
  assert.equal(
    verifyWebhookSignature({
      headers: misSlottedPrimarySecretOnPrevKey,
      rawBody,
      expectedServiceId: JAYSTARBLISS_SERVICE_ID,
      expectedKeyId: 'jbs-wh-k1',
      previousKeyId: 'jbs-wh-k0',
      primarySecret: primary,
      previousSecret: previous,
      replayNamespace: 'test_webhook',
    }).valid,
    false
  );

  // 7. Mismatched X-JBS-Event-Id vs payload eventId fails
  const mismatchedEventHeaders = signWebhookRequest({
    eventId: 'evt_wrong_header_id',
    body: rawBody,
    secret: primary,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k1',
  });
  const vMismatchEvt = verifyWebhookSignature({
    headers: mismatchedEventHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    expectedEventId: eventId,
    primarySecret: primary,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vMismatchEvt.valid, false);
  assert.match(vMismatchEvt.error || '', /does not match payload eventId/i);

  // 8. Tampered body fails signature verification
  const tamperedHeaders = signWebhookRequest({
    eventId,
    body: rawBody,
    secret: primary,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k1',
  });
  const vTampered = verifyWebhookSignature({
    headers: tamperedHeaders,
    rawBody: rawBody.replace('under_review', 'published'),
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    primarySecret: primary,
    previousSecret: previous,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vTampered.valid, false);

  // 9. Stale timestamp outside +-300s skew window fails
  const staleTs = String(Math.floor(Date.now() / 1000) - 900);
  const staleHeaders = signWebhookRequest({
    eventId,
    body: rawBody,
    secret: primary,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k1',
    timestamp: staleTs,
  });
  const vStale = verifyWebhookSignature({
    headers: staleHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    primarySecret: primary,
    replayNamespace: 'test_webhook',
  });
  assert.equal(vStale.valid, false);
  assert.match(vStale.error || '', /freshness window/i);
});

test('18 & 19. Official schools normalize cleanly and exclude de-affiliated/suspended schools from active stats', () => {
  const activeSchool = normalizeOfficialSchoolRecord({
    id: 'sch-01',
    name: 'Sunrise Stem High',
    location: 'Lagos',
    affiliationStatus: 'active',
  });
  const suspendedSchool = normalizeOfficialSchoolRecord({
    id: 'sch-02',
    name: 'Legacy Suspended Academy',
    affiliationStatus: 'suspended',
  });
  const deaffiliatedSchool = normalizeOfficialSchoolRecord({
    id: 'sch-03',
    name: 'Former Partner School',
    affiliationStatus: 'de-affiliated',
  });

  assert.ok(activeSchool);
  assert.ok(suspendedSchool);
  assert.ok(deaffiliatedSchool);
  assert.equal(activeSchool.id, 'sch-01');
  assert.equal(activeSchool.affiliationStatus, 'active');
  assert.equal(activeSchool.source, 'jaystarbliss_official');
  assert.equal(suspendedSchool.affiliationStatus, 'suspended');
  assert.equal(deaffiliatedSchool.affiliationStatus, 'deaffiliated');

  const stats = computeCommunityStatisticsAggregate({
    users: [
      { uid: 'u1', schoolName: 'Sunrise Stem High', status: 'active', createdAt: new Date().toISOString() },
      { uid: 'u2', schoolName: 'Legacy Suspended Academy', status: 'active', createdAt: new Date().toISOString() },
      { uid: 'u3', schoolName: 'Unapproved Random School', status: 'active', createdAt: new Date().toISOString() },
    ],
    publicPosts: [],
    showcaseForwards: [],
    officialSchools: [activeSchool, suspendedSchool, deaffiliatedSchool] as unknown as Array<
      Record<string, unknown>
    >,
    messagesCount: 5,
  });

  // Only active official affiliated schools appear in active school participation
  assert.equal(stats.metrics.affiliatedSchoolParticipation.length, 1);
  assert.equal(stats.metrics.affiliatedSchoolParticipation[0].schoolId, 'sch-01');
  assert.equal(stats.metrics.affiliatedSchoolParticipation[0].builderCount, 1);
});

test('20. Vite exposes VITE_ only and server secrets + unprefixed FIREBASE_ vars are NEVER exposed in client source', () => {
  const viteCfg = fs.readFileSync(path.join(WORKSPACE_ROOT, 'vite.config.ts'), 'utf8');
  assert.match(viteCfg, /envPrefix:\s*\['VITE_'\]/);
  assert.doesNotMatch(viteCfg, /envPrefix:\s*\[[^\]]*'FIREBASE_'/);

  const forbiddenSecretIdentifiers = [
    'CLOUDINARY_API_SECRET',
    'CLOUDINARY_API_KEY',
    'JBS_OUTBOUND_HMAC_SECRET',
    'JBS_INBOUND_WEBHOOK_HMAC_SECRET',
    'JBS_INTEGRATION_HMAC_SECRET',
    'FB_ADMIN_SERVICE_ACCOUNT_JSON',
    'JBS_SSO_STATE_SECRET',
    'RESEND_API_KEY',
    'env.FIREBASE_API_KEY',
    'env.FIREBASE_AUTH_DOMAIN',
  ];

  function scanDir(dirPath: string): string[] {
    const violations: string[] = [];
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        violations.push(...scanDir(fullPath));
      } else if (
        (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
        !entry.name.endsWith('.test.ts')
      ) {
        const content = fs.readFileSync(fullPath, 'utf8');
        for (const forbidden of forbiddenSecretIdentifiers) {
          if (content.includes(forbidden)) {
            violations.push(`${path.relative(WORKSPACE_ROOT, fullPath)} references ${forbidden}`);
          }
        }
      }
    }
    return violations;
  }

  const violations = scanDir(path.join(WORKSPACE_ROOT, 'src'));
  assert.deepEqual(violations, []);
});

test('21. Cloudinary upload policies enforce Private Hub entitlement and reject arbitrary client folders/presets', async () => {
  const projectPolicy = resolveCloudinaryUploadPolicy('student_project');
  assert.equal(projectPolicy.requiresPrivateHubEntitlement, true);
  assert.equal(projectPolicy.folder, 'build-buds/student-projects');
  assert.equal(projectPolicy.uploadPreset, 'bb-student-projects-signed');

  const hubCoverPolicy = resolveCloudinaryUploadPolicy('hub_cover');
  assert.equal(hubCoverPolicy.requiresPrivateHubEntitlement, true);

  const profilePolicy = resolveCloudinaryUploadPolicy('profile_media');
  assert.equal(profilePolicy.requiresPrivateHubEntitlement, false);
  assert.equal(profilePolicy.folder, 'build-buds/profile-media');
  assert.equal(profilePolicy.uploadPreset, 'bb-profile-media-signed');

  // Non-Private-Hub user uploading student_project media is blocked by evaluateStudentPublishingEntitlement
  const deniedUpload = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'non_hub_user',
      email: 'user@example.com',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'upload_student_media',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'non_hub_user', status: 'active' }),
      getIdentityLink: async () => null,
    },
  });
  assert.equal(deniedUpload.allowed, false);
  assert.equal(deniedUpload.httpStatus, 403);

  // Unauthenticated signature request rejected with 401
  const mock = createMockRes();
  await cloudinarySignatureHandler(
    makeReq({
      method: 'POST',
      headers: {},
      body: {
        folder: 'hacked/folder',
        uploadPreset: 'unsigned-preset',
        fileType: 'image/png',
        fileSize: 1024,
      },
    }),
    mock.res
  );
  assert.equal(mock.getStatus(), 401);
});

test('22. Forwarded projects reuse existing Cloudinary public_id references without re-uploading', () => {
  const refs = extractReusableCloudinaryMediaRefs({
    media: [
      {
        publicId: 'build-buds/student-projects/game_cover_01',
        secureUrl:
          'https://res.cloudinary.com/demo/image/upload/v1/build-buds/student-projects/game_cover_01.webp',
        format: 'webp',
        width: 1280,
        height: 720,
        bytes: 84200,
        ownerUid: 'jbs_stu_001',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        publicId: 'invalid_external',
        secureUrl: 'https://evil.example.com/spoof.png',
        format: 'png',
        width: 100,
        height: 100,
        bytes: 1000,
        ownerUid: 'jbs_stu_001',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });

  assert.equal(refs.length, 1);
  assert.equal(refs[0].publicId, 'build-buds/student-projects/game_cover_01');
  assert.ok(refs[0].secureUrl.startsWith('https://res.cloudinary.com/'));
});

test('23. Community statistics API excludes private messages & student PII and returns real aggregate counts', () => {
  const nowMs = Date.now();
  const recentIso = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString();

  const stats = computeCommunityStatisticsAggregate({
    users: [
      {
        uid: 'u_secret_1',
        email: 'private.student@school.org',
        fullName: 'Ada Lovelace',
        schoolName: 'Sunrise Stem High',
        status: 'active',
        createdAt: recentIso,
        updatedAt: recentIso,
      },
      {
        uid: 'u_banned_2',
        email: 'banned@school.org',
        status: 'banned',
        createdAt: recentIso,
      },
    ],
    publicPosts: [
      {
        id: 'p1',
        authorId: 'u_secret_1',
        status: 'published',
        totalReactions: 4,
        commentCount: 2,
        createdAt: recentIso,
      },
      {
        id: 'p2_hidden',
        authorId: 'u_secret_1',
        status: 'hidden',
        totalReactions: 99,
        commentCount: 99,
        createdAt: recentIso,
      },
    ],
    showcaseForwards: [
      { id: 'f1', status: 'pending_review' },
      { id: 'f2', status: 'published' },
      { id: 'f3', status: 'approved' },
    ],
    officialSchools: [
      {
        id: 'sch-01',
        name: 'Sunrise Stem High',
        affiliationStatus: 'active',
      },
    ],
    messagesCount: 17,
    nowMs,
  });

  assert.equal(stats.metrics.totalRegisteredBuilders, 1);
  assert.equal(stats.metrics.totalPublishedStudentProjects, 1);
  assert.equal(stats.metrics.totalApprovedShowcasedProjects, 2);
  assert.equal(stats.metrics.totalPublicReactions, 4);
  assert.equal(stats.metrics.totalPublicComments, 2);
  assert.equal(stats.metrics.totalCommunityMessages, 17);

  // Confirm ZERO PII leaks anywhere in serialized JSON response
  const serialized = JSON.stringify(stats);
  assert.equal(serialized.includes('private.student@school.org'), false);
  assert.equal(serialized.includes('Ada Lovelace'), false);
  assert.equal(serialized.includes('u_secret_1'), false);
});

test('24. Integration failures fail safely (fail-closed entitlement & HTTPS-only enforcement)', async () => {
  const outageResult = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'jbs_stu_active',
      email: 'builder@school.org',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'jbs_stu_active', status: 'active' }),
      getIdentityLink: async () => makeStudentLink({ buildBudsUid: 'jbs_stu_active' }),
      authorizeWithJaystarbliss: async () => ({
        ok: false,
        status: 503,
        retriesUsed: 2,
        error: 'Upstream Jaystarbliss Studios timeout',
      }),
    },
  });
  assert.equal(outageResult.allowed, false);
  assert.equal(outageResult.httpStatus, 503);

  // Plaintext HTTP rejected for external integration URLs
  assert.equal(isSecureHttpsUrl('http://jaystarblissstudios.com/api/v1'), false);
  assert.equal(isSecureHttpsUrl('https://jaystarblissstudios.com/api/v1'), true);
});

// ============================================================================
// V1.1 INTEROPERABILITY & HARDENING TESTS (25 - 32)
// ============================================================================

test('25. Canonical V1.1 7-line Service (jbs-bb-k1) & 6-line Webhook (jbs-wh-k1) HMAC vectors + persistent cross-instance replay protection', async () => {
  clearReplayNonceCacheForTests();
  const bodySha = computeBodySha256(CANONICAL_HMAC_TEST_VECTOR.rawBody);
  const canonical = buildCanonicalSignaturePayload({
    method: CANONICAL_HMAC_TEST_VECTOR.method,
    path: CANONICAL_HMAC_TEST_VECTOR.path,
    timestamp: CANONICAL_HMAC_TEST_VECTOR.timestamp,
    nonce: CANONICAL_HMAC_TEST_VECTOR.nonce,
    bodySha256: bodySha,
    serviceId: CANONICAL_HMAC_TEST_VECTOR.serviceId,
    keyId: CANONICAL_HMAC_TEST_VECTOR.keyId,
  });

  // Canonical V1.1 service-request payload: METHOD\nCANONICAL_PATH\nTIMESTAMP\nNONCE\nSHA256\nSERVICE_ID\nKEY_ID
  const fields = canonical.split('\n');
  assert.equal(fields.length, 7);
  assert.equal(fields[0], 'POST');
  assert.equal(fields[1], CANONICAL_HMAC_TEST_VECTOR.path);
  assert.equal(fields[2], CANONICAL_HMAC_TEST_VECTOR.timestamp);
  assert.equal(fields[3], CANONICAL_HMAC_TEST_VECTOR.nonce);
  assert.equal(fields[4], bodySha);
  assert.equal(fields[5], 'build-buds');
  assert.equal(fields[6], 'jbs-bb-k1');

  const expectedSig = formatV1Signature(
    computeHmacSha256Hex(canonical, CANONICAL_HMAC_TEST_VECTOR.secret)
  );
  const headers = signServiceRequest({
    method: CANONICAL_HMAC_TEST_VECTOR.method,
    path: CANONICAL_HMAC_TEST_VECTOR.path,
    body: CANONICAL_HMAC_TEST_VECTOR.rawBody,
    secret: CANONICAL_HMAC_TEST_VECTOR.secret,
    serviceId: CANONICAL_HMAC_TEST_VECTOR.serviceId,
    keyId: CANONICAL_HMAC_TEST_VECTOR.keyId,
    timestamp: CANONICAL_HMAC_TEST_VECTOR.timestamp,
    nonce: CANONICAL_HMAC_TEST_VECTOR.nonce,
  });
  assert.equal(headers['X-JBS-Signature'], expectedSig);
  assert.equal(headers['X-JBS-Service-Id'], BUILD_BUDS_SERVICE_ID);
  assert.equal(headers['X-JBS-Key-Id'], 'jbs-bb-k1');

  // Canonical V1.1 6-line webhook payload: TIMESTAMP\nNONCE\nEVENT_ID\nSERVICE_ID\nKEY_ID\nSHA256
  const webhookBodySha = computeBodySha256(CANONICAL_WEBHOOK_TEST_VECTOR.rawBody);
  const webhookCanonical = buildCanonicalWebhookPayload({
    timestamp: CANONICAL_WEBHOOK_TEST_VECTOR.timestamp,
    nonce: CANONICAL_WEBHOOK_TEST_VECTOR.nonce,
    eventId: CANONICAL_WEBHOOK_TEST_VECTOR.eventId,
    serviceId: CANONICAL_WEBHOOK_TEST_VECTOR.serviceId,
    keyId: CANONICAL_WEBHOOK_TEST_VECTOR.keyId,
    bodySha256: webhookBodySha,
  });
  const webhookFields = webhookCanonical.split('\n');
  assert.equal(webhookFields.length, 6);
  assert.equal(webhookFields[0], CANONICAL_WEBHOOK_TEST_VECTOR.timestamp);
  assert.equal(webhookFields[1], CANONICAL_WEBHOOK_TEST_VECTOR.nonce);
  assert.equal(webhookFields[2], CANONICAL_WEBHOOK_TEST_VECTOR.eventId);
  assert.equal(webhookFields[3], 'jaystarbliss-studios');
  assert.equal(webhookFields[4], 'jbs-wh-k1');
  assert.equal(webhookFields[5], webhookBodySha);

  // Cross-instance persistent replay check simulates two separate serverless instances sharing Firestore
  const sharedStore = new Set<string>();
  const persistReplayFn = async (docId: string) => {
    if (sharedStore.has(docId)) return { created: false };
    sharedStore.add(docId);
    return { created: true };
  };

  const firstInstance = await verifyServiceRequestSignaturePersistent({
    headers,
    method: CANONICAL_HMAC_TEST_VECTOR.method,
    path: CANONICAL_HMAC_TEST_VECTOR.path,
    rawBody: CANONICAL_HMAC_TEST_VECTOR.rawBody,
    expectedServiceId: BUILD_BUDS_SERVICE_ID,
    expectedKeyId: 'jbs-bb-k1',
    primarySecret: CANONICAL_HMAC_TEST_VECTOR.secret,
    nowSeconds: Number(CANONICAL_HMAC_TEST_VECTOR.timestamp),
    replayNamespace: 'vector_test',
    persistReplayFn,
  });
  assert.equal(firstInstance.valid, true);

  // Clear local memory cache to simulate a second cold Netlify function instance
  clearReplayNonceCacheForTests();
  const secondInstance = await verifyServiceRequestSignaturePersistent({
    headers,
    method: CANONICAL_HMAC_TEST_VECTOR.method,
    path: CANONICAL_HMAC_TEST_VECTOR.path,
    rawBody: CANONICAL_HMAC_TEST_VECTOR.rawBody,
    expectedServiceId: BUILD_BUDS_SERVICE_ID,
    expectedKeyId: 'jbs-bb-k1',
    primarySecret: CANONICAL_HMAC_TEST_VECTOR.secret,
    nowSeconds: Number(CANONICAL_HMAC_TEST_VECTOR.timestamp),
    replayNamespace: 'vector_test',
    persistReplayFn,
  });
  assert.equal(secondInstance.valid, false);
  assert.match(secondInstance.error || '', /replay|consumed across instances/i);

  // Persistent webhook verification with dedicated 6-line contract
  const whHeaders = signWebhookRequest({
    eventId: CANONICAL_WEBHOOK_TEST_VECTOR.eventId,
    deliveryId: CANONICAL_WEBHOOK_TEST_VECTOR.deliveryId,
    body: CANONICAL_WEBHOOK_TEST_VECTOR.rawBody,
    secret: CANONICAL_WEBHOOK_TEST_VECTOR.secret,
    serviceId: CANONICAL_WEBHOOK_TEST_VECTOR.serviceId,
    keyId: CANONICAL_WEBHOOK_TEST_VECTOR.keyId,
    timestamp: CANONICAL_WEBHOOK_TEST_VECTOR.timestamp,
    nonce: CANONICAL_WEBHOOK_TEST_VECTOR.nonce,
  });
  const firstWebhook = await verifyWebhookSignaturePersistent({
    headers: whHeaders,
    rawBody: CANONICAL_WEBHOOK_TEST_VECTOR.rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    expectedEventId: CANONICAL_WEBHOOK_TEST_VECTOR.eventId,
    primarySecret: CANONICAL_WEBHOOK_TEST_VECTOR.secret,
    nowSeconds: Number(CANONICAL_WEBHOOK_TEST_VECTOR.timestamp),
    replayNamespace: 'vector_wh',
    persistReplayFn,
  });
  assert.equal(firstWebhook.valid, true);
});

test('26. Canonical V1.1 webhook envelope validates payload field and covers all 11 canonical events', () => {
  const okEnvelope = parseCanonicalWebhookEnvelope(
    JSON.stringify({
      apiVersion: 'v1',
      eventId: 'evt_school_01',
      eventType: 'school.approved',
      payload: { id: 'sch_01', name: 'Sunrise STEM Academy' },
    })
  );
  assert.equal(okEnvelope.valid, true);
  assert.equal(okEnvelope.envelope?.eventType, 'school.approved');
  assert.equal(okEnvelope.envelope?.payload.id, 'sch_01');

  // Legacy data-only envelope without canonical payload is rejected
  const legacyBad = parseCanonicalWebhookEnvelope(
    JSON.stringify({
      apiVersion: 'v1',
      eventId: 'evt_legacy_01',
      eventType: 'school.approved',
      data: { id: 'sch_01', name: 'Old Shape' },
    })
  );
  assert.equal(legacyBad.valid, false);
  assert.match(legacyBad.error || '', /payload/i);

  // Missing eventId rejected
  const missingId = parseCanonicalWebhookEnvelope(
    JSON.stringify({
      apiVersion: 'v1',
      eventType: 'school.approved',
      payload: { id: 'sch_01' },
    })
  );
  assert.equal(missingId.valid, false);

  // Verify webhook handler implements all 11 canonical event types + persistent eventId deduplication
  const webhookSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'api/v1/integrations/jaystarbliss/webhooks.ts'),
    'utf8'
  );
  const expectedEvents = [
    'school.approved',
    'school.updated',
    'school.suspended',
    'school.deaffiliated',
    'school.reactivated',
    'student.entitlement_updated',
    'student.suspended',
    'student.revoked',
    'student.entitlement_restored',
    'student.session.logout',
    'showcase.status_updated',
  ];
  for (const evt of expectedEvents) {
    assert.ok(webhookSrc.includes(`'${evt}'`), `Missing webhook handler for ${evt}`);
  }
  assert.match(webhookSrc, /integrationProcessedEvents/);
});

test('27. Cursor-paginated official school sync traverses all pages and deduplicates by stable ID', async () => {
  const receivedCursors: Array<string | undefined> = [];
  const res = await fetchAllPaginatedOfficialSchools({
    since: '2026-01-01T00:00:00.000Z',
    limit: 2,
    fetchPage: async ({ cursor }) => {
      receivedCursors.push(cursor);
      if (!cursor) {
        return {
          ok: true,
          status: 200,
          retriesUsed: 0,
          data: {
            schools: [
              { id: 'sch_1', name: 'Alpha Academy', affiliationStatus: 'active' },
              { id: 'sch_2', name: 'Beta High', affiliationStatus: 'active' },
            ],
            hasMore: true,
            nextCursor: 'cursor_page_2',
            syncedAt: '2026-12-11T10:00:00.000Z',
          },
        };
      }
      if (cursor === 'cursor_page_2') {
        return {
          ok: true,
          status: 200,
          retriesUsed: 0,
          data: {
            schools: [
              { id: 'sch_2', name: 'Beta High Updated', affiliationStatus: 'suspended' },
              { id: 'sch_3', name: 'Gamma STEM', affiliationStatus: 'active' },
            ],
            hasMore: false,
            nextCursor: null,
            syncedAt: '2026-12-11T10:01:00.000Z',
          },
        };
      }
      throw new Error(`Unexpected cursor: ${cursor}`);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.pagesFetched, 2);
  assert.deepEqual(receivedCursors, [undefined, 'cursor_page_2']);
  assert.equal(res.schools.length, 3);
  const sch2 = res.schools.find((s) => s.id === 'sch_2');
  assert.equal(sch2?.name, 'Beta High Updated');
  assert.equal(sch2?.affiliationStatus, 'suspended');
});


test('27.1 V1.1 school directory fields and nested pagination normalize correctly', async () => {
  const active = normalizeOfficialSchoolRecord({
    schoolId: 'sch_v11_001',
    schoolName: 'Lagos STEM Academy',
    affiliationStatus: 'APPROVED_ACTIVE',
    location: { address: '12 Example Road', city: 'Lagos', state: 'Lagos' },
  });
  const suspended = normalizeOfficialSchoolRecord({
    schoolId: 'sch_v11_002',
    schoolName: 'Suspended Academy',
    affiliationStatus: 'SUSPENDED',
  });
  const deaffiliated = normalizeOfficialSchoolRecord({
    schoolId: 'sch_v11_003',
    schoolName: 'Former Academy',
    affiliationStatus: 'DE_AFFILIATED',
  });
  assert.equal(active?.id, 'sch_v11_001');
  assert.equal(active?.name, 'Lagos STEM Academy');
  assert.equal(active?.location, '12 Example Road, Lagos, Lagos');
  assert.equal(active?.affiliationStatus, 'active');
  assert.equal(suspended?.affiliationStatus, 'suspended');
  assert.equal(deaffiliated?.affiliationStatus, 'deaffiliated');
  assert.equal(normalizeOfficialSchoolRecord({
    schoolId: 'sch_unknown',
    schoolName: 'Unknown Status School',
    affiliationStatus: 'PENDING_REVIEW',
  }), null);

  const cursors: Array<string | undefined> = [];
  const result = await fetchAllPaginatedOfficialSchools({
    limit: 1,
    fetchPage: async ({ cursor }) => {
      cursors.push(cursor);
      const first = !cursor;
      return {
        ok: true,
        status: 200,
        retriesUsed: 0,
        data: {
          schools: [{
            schoolId: first ? 'sch_v11_001' : 'sch_v11_002',
            schoolName: first ? 'Lagos STEM Academy' : 'Suspended Academy',
            affiliationStatus: first ? 'APPROVED_ACTIVE' : 'SUSPENDED',
          }],
          pagination: {
            limit: 1,
            hasMore: first,
            nextCursor: first ? 'sch_v11_001' : null,
            returnedCount: 1,
          },
          syncMeta: {
            updatedSince: null,
            includeInactive: true,
            generatedAt: first ? '2026-12-17T00:00:00.000Z' : '2026-12-17T00:01:00.000Z',
          },
        },
      };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(cursors, [undefined, 'sch_v11_001']);
  assert.equal(result.schools.length, 2);
  assert.equal(result.schools.find((school) => school.id === 'sch_v11_002')?.affiliationStatus, 'suspended');
  assert.equal(result.syncedAt, '2026-12-17T00:01:00.000Z');
});

test('27.2 student search and identity-link submission use the current signed V1.1 contracts', async () => {
  const envKeys = ['JBS_INTEGRATION_API_BASE_URL', 'JBS_OUTBOUND_HMAC_SECRET', 'JBS_OUTBOUND_KEY_ID'] as const;
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.JBS_INTEGRATION_API_BASE_URL = 'https://jaystarblissstudios.com';
  process.env.JBS_OUTBOUND_HMAC_SECRET = 'test-outbound-secret-123456789';
  process.env.JBS_OUTBOUND_KEY_ID = 'jbs-bb-k1';

  try {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method || 'GET');
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      requests.push({ url, method, body });
      const payload = url.includes('/students/search')
        ? { apiVersion: 'v1', results: [] }
        : { apiVersion: 'v1', request: { requestId: 'link_req_001', status: 'PENDING_JAYSTARBLISS_APPROVAL' } };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const search = await searchJaystarblissStudents({
      query: 'Ayo Bello',
      searchBy: 'name',
      requestedByAdminId: 'bb-admin-01',
      requestedByAdminName: 'Build Buds Admin',
      fetchImpl,
    });
    assert.equal(search.ok, true);
    assert.equal(requests[0].method, 'POST');
    assert.ok(requests[0].url.endsWith('/api/v1/integrations/build-buds/students/search'));
    assert.equal(requests[0].body.query, 'Ayo Bello');
    assert.equal(requests[0].body.searchType, 'name');

    const link = await submitIdentityLinkRequestToJaystarbliss({
      payload: {
        requestId: 'link_req_001',
        idempotencyKey: 'link_req_001',
        buildBudsUid: 'bb-user-01',
        buildBudsDisplayName: 'Ayo Bello',
        jaystarblissStudentId: 'JBS-STU-001',
        requestedByAdminUid: 'bb-admin-01',
        requestedByAdminEmail: 'admin@buildbuds.example',
        requestedByAdminName: 'Build Buds Admin',
      },
      fetchImpl,
    });
    assert.equal(link.ok, true);
    assert.equal(link.data?.requestId, 'link_req_001');
    assert.equal(link.data?.status, 'PENDING_JAYSTARBLISS_APPROVAL');
    assert.equal(requests[1].method, 'POST');
    assert.ok(requests[1].url.endsWith('/api/v1/integrations/build-buds/identity-link-requests'));
    assert.deepEqual(requests[1].body.requestedByBuildBudsAdmin, {
      adminId: 'bb-admin-01',
      adminName: 'Build Buds Admin',
      adminEmail: 'admin@buildbuds.example',
    });

    const schools = await fetchOfficialSchoolsFromJaystarbliss({
      since: '2026-12-01T00:00:00.000Z',
      cursor: 'school_cursor_1',
      limit: 50,
      fetchImpl,
    });
    assert.equal(schools.ok, true);
    assert.equal(requests[2].method, 'GET');
    assert.ok(requests[2].url.includes('updatedSince=2026-12-01T00%3A00%3A00.000Z'));
    assert.ok(requests[2].url.includes('cursor=school_cursor_1'));
    assert.ok(requests[2].url.includes('includeInactive=true'));
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('28. School affiliation alone NEVER grants Private Hub access & global session logout blocks publishing', async () => {
  // School affiliation only must be denied even if upstream sets ambiguous booleans
  const schoolOnlyRes = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'jbs_school_only',
      email: 'student@school.org',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'jbs_school_only', status: 'active' }),
      getIdentityLink: async () => makeStudentLink({ buildBudsUid: 'jbs_school_only' }),
      authorizeWithJaystarbliss: async () => ({
        ok: true,
        status: 200,
        retriesUsed: 0,
        data: {
          jaystarblissStudentId: 'stu-001',
          authorized: true,
          identityStatus: 'active_private_hub',
          privateHubAccess: true,
          explicitPrivateHubGrant: false,
          schoolAffiliationOnly: true,
        },
      }),
      persistEntitlementCheck: async () => {},
    },
  });
  assert.equal(schoolOnlyRes.allowed, false);
  assert.equal(schoolOnlyRes.httpStatus, 403);
  assert.equal(schoolOnlyRes.privateHubAccess, false);

  // Global logout webhook invalidation blocks action with 401
  const loggedOutRes = await evaluateStudentPublishingEntitlement({
    verifiedUser: {
      uid: 'jbs_logged_out',
      email: 'student@school.org',
      emailVerified: true,
      isAdmin: false,
    },
    action: 'publish_post',
    deps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getUserRecord: async () => ({ uid: 'jbs_logged_out', status: 'active' }),
      getIdentityLink: async () =>
        makeStudentLink({
          buildBudsUid: 'jbs_logged_out',
          verifiedAt: '2026-12-10T10:00:00.000Z',
          sessionInvalidatedAt: '2026-12-11T10:00:00.000Z',
        }),
    },
  });
  assert.equal(loggedOutRes.allowed, false);
  assert.equal(loggedOutRes.httpStatus, 401);
});

test('29. Showcase forwarding blocks unverified consent, validates Cloudinary asset ownership, and protects legal names', () => {
  assert.equal(
    validateShowcasePublicityConsent(makeStudentLink({ publicityPermission: 'private_only' })).allowed,
    false
  );
  assert.equal(
    validateShowcasePublicityConsent(
      makeStudentLink({ publicityPermission: 'parent_consent_required' })
    ).allowed,
    false
  );
  assert.equal(
    validateShowcasePublicityConsent(makeStudentLink({ publicityPermission: 'unknown' })).allowed,
    false
  );

  const validConsent = validateShowcasePublicityConsent(
    makeStudentLink({
      publicityPermission: 'approved',
      approvedPublicityPreference: 'first_name_initial',
      publicityConsentEvidence: {
        consentRecordId: 'con_123',
        grantedAt: '2026-09-01T00:00:00.000Z',
        verifiedAt: '2026-12-11T10:00:00.000Z',
        source: 'jaystarbliss_identity_link',
      },
    })
  );
  assert.equal(validConsent.allowed, true);
  assert.equal(validConsent.evidence?.consentRecordId, 'con_123');

  // Asset ownership validation
  const ownedAsset = {
    publicId: 'build-buds/student-projects/demo_01',
    secureUrl:
      'https://res.cloudinary.com/demo/image/upload/v1/build-buds/student-projects/demo_01.webp',
    resourceType: 'image' as const,
    ownerUid: 'jbs_stu_001',
    format: 'webp',
    width: 1200,
    height: 800,
    bytes: 50000,
  };
  assert.equal(
    validateCloudinaryAssetOwnership({
      mediaAssets: [ownedAsset],
      expectedAuthorUid: 'jbs_stu_001',
    }).valid,
    true
  );
  // Cross-student asset rejected
  assert.equal(
    validateCloudinaryAssetOwnership({
      mediaAssets: [{ ...ownedAsset, ownerUid: 'jbs_other_student' }],
      expectedAuthorUid: 'jbs_stu_001',
    }).valid,
    false
  );
  // Out-of-folder asset rejected
  assert.equal(
    validateCloudinaryAssetOwnership({
      mediaAssets: [{ ...ownedAsset, publicId: 'other-app/private/leak_01' }],
      expectedAuthorUid: 'jbs_stu_001',
    }).valid,
    false
  );

  // Public display attribution respects preference
  assert.equal(
    resolveApprovedPublicDisplayName({
      preference: 'first_name_initial',
      nickname: 'Ada Lovelace',
    }),
    'Ada L.'
  );
  assert.equal(
    resolveApprovedPublicDisplayName({
      preference: 'school_attributed_only',
      nickname: 'Ada Lovelace',
      schoolName: 'Sunrise STEM Academy',
    }),
    'Student Builder (Sunrise STEM Academy)'
  );
});

test('30. Cloudinary V1.1 signing policy governs student_project images (5 MB) + videos (25 MB) and image-only profile media (2 MB)', () => {
  const projImg = resolveCloudinaryUploadPolicy('student_project', 'image');
  assert.equal(projImg.resourceType, 'image');
  assert.equal(projImg.maxBytes, 5 * 1024 * 1024);
  assert.equal(projImg.requiresPrivateHubEntitlement, true);

  const projVid = resolveCloudinaryUploadPolicy('student_project', 'video');
  assert.equal(projVid.resourceType, 'video');
  assert.equal(projVid.maxBytes, 25 * 1024 * 1024);
  assert.equal(projVid.requiresPrivateHubEntitlement, true);

  const profilePol = resolveCloudinaryUploadPolicy('profile_media', 'video');
  assert.deepEqual(profilePol.allowedResourceTypes, ['image']);
  assert.equal(profilePol.maxBytes, 2 * 1024 * 1024);
  assert.equal(profilePol.requiresPrivateHubEntitlement, false);
});

test('31. Admin Center health status NEVER reports connected without verified live communication', () => {
  assert.equal(
    computeHonestIntegrationHealthStatus({
      jaystarblissApiConfigured: false,
      firebaseAdminConfigured: false,
      cloudinaryConfigured: false,
      lastVerifiedCommunicationAt: null,
    }),
    'waiting_for_configuration'
  );

  assert.equal(
    computeHonestIntegrationHealthStatus({
      jaystarblissApiConfigured: true,
      firebaseAdminConfigured: true,
      cloudinaryConfigured: true,
      lastVerifiedCommunicationAt: null,
    }),
    'configured_unverified'
  );

  assert.equal(
    computeHonestIntegrationHealthStatus({
      jaystarblissApiConfigured: true,
      firebaseAdminConfigured: true,
      cloudinaryConfigured: true,
      lastVerifiedCommunicationAt: '2026-12-11T12:00:00.000Z',
    }),
    'connected'
  );
});

test('32. SSO V1.1 uses directional JBS_OUTBOUND_HMAC_SECRET + independent JBS_SSO_STATE_SECRET and sends state + nonce + X-JBS-Service-Id on exchange', async () => {
  const prevBase = process.env.JBS_INTEGRATION_API_BASE_URL;
  const prevOutSecret = process.env.JBS_OUTBOUND_HMAC_SECRET;
  const prevInSecret = process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET;
  const prevSsoSecret = process.env.JBS_SSO_STATE_SECRET;
  const prevSso = process.env.JBS_SSO_AUTHORIZE_URL;
  const prevNodeEnv = process.env.NODE_ENV;

  try {
    process.env.JBS_INTEGRATION_API_BASE_URL = 'https://jaystarblissstudios.com';
    process.env.JBS_OUTBOUND_HMAC_SECRET = 'test-outbound-sso-v11-32-chars-min';
    delete process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET;
    delete process.env.JBS_SSO_STATE_SECRET;
    delete process.env.JBS_SSO_AUTHORIZE_URL;

    // Missing JBS_SSO_STATE_SECRET disables SSO even when outbound HMAC secret is set
    const incompleteCfg = getJaystarblissConfigState();
    assert.equal(incompleteCfg.outboundConfigured, true);
    assert.equal(incompleteCfg.ssoStateSecretConfigured, false);
    assert.equal(incompleteCfg.ssoConfigured, false);
    assert.equal(incompleteCfg.inboundWebhookConfigured, false);

    // Production fail-closed check when JBS_SSO_STATE_SECRET is absent
    process.env.NODE_ENV = 'production';
    const prodRejected = verifySignedSsoStateToken('abc.def');
    assert.equal(prodRejected.valid, false);
    assert.match(prodRejected.error || '', /JBS_SSO_STATE_SECRET/i);
    process.env.NODE_ENV = prevNodeEnv;

    process.env.JBS_SSO_STATE_SECRET = 'independent-sso-state-secret-32chars';
    const cfg = getJaystarblissConfigState();
    assert.equal(cfg.ssoAuthorizeUrl, 'https://jaystarblissstudios.com/sso/build-buds');
    assert.equal(cfg.serviceId, BUILD_BUDS_SERVICE_ID);
    assert.equal(cfg.ssoConfigured, true);

    let capturedBody = '';
    let capturedHeaders: Record<string, string> = {};
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = String(init?.body || '');
      capturedHeaders = (init?.headers || {}) as Record<string, string>;
      return new Response(
        JSON.stringify({
          jaystarblissStudentId: 'stu_999',
          identityStatus: 'active_private_hub',
          privateHubAccess: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await exchangeJaystarblissSsoCode({
      code: 'single_use_code_12345',
      redirectUri: 'https://buildbuds.jaystarblissstudios.com/auth/jaystarbliss/callback',
      state: 'full_length_signed_state_token_preserved',
      nonce: 'nonce_v11_000111222',
      fetchImpl: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(capturedHeaders['X-JBS-Service-Id'], BUILD_BUDS_SERVICE_ID);
    assert.equal(capturedHeaders['X-JBS-Key-Id'], 'jbs-bb-k1');
    const parsed = JSON.parse(capturedBody);
    assert.equal(parsed.state, 'full_length_signed_state_token_preserved');
    assert.equal(parsed.nonce, 'nonce_v11_000111222');
    assert.equal(parsed.code, 'single_use_code_12345');
  } finally {
    if (prevBase === undefined) delete process.env.JBS_INTEGRATION_API_BASE_URL;
    else process.env.JBS_INTEGRATION_API_BASE_URL = prevBase;
    if (prevOutSecret === undefined) delete process.env.JBS_OUTBOUND_HMAC_SECRET;
    else process.env.JBS_OUTBOUND_HMAC_SECRET = prevOutSecret;
    if (prevInSecret === undefined) delete process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET;
    else process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET = prevInSecret;
    if (prevSsoSecret === undefined) delete process.env.JBS_SSO_STATE_SECRET;
    else process.env.JBS_SSO_STATE_SECRET = prevSsoSecret;
    if (prevSso === undefined) delete process.env.JBS_SSO_AUTHORIZE_URL;
    else process.env.JBS_SSO_AUTHORIZE_URL = prevSso;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
});

test('33. Directional Key IDs default cleanly (outbound jbs-bb-k1, inbound webhook jbs-wh-k1) and prevent cross-direction fallback', () => {
  const prevOutKey = process.env.JBS_OUTBOUND_KEY_ID;
  const prevInKey = process.env.JBS_INBOUND_WEBHOOK_KEY_ID;
  const prevOutSecret = process.env.JBS_OUTBOUND_HMAC_SECRET;
  const prevInSecret = process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET;
  try {
    delete process.env.JBS_OUTBOUND_KEY_ID;
    delete process.env.JBS_INBOUND_WEBHOOK_KEY_ID;
    assert.equal(getOutboundKeyId(), 'jbs-bb-k1');
    assert.equal(getInboundKeyIdDisplay(), 'jbs-wh-k1');

    process.env.JBS_OUTBOUND_KEY_ID = 'jbs-bb-k2';
    process.env.JBS_INBOUND_WEBHOOK_KEY_ID = 'jbs-wh-k2';
    assert.equal(getOutboundKeyId(), 'jbs-bb-k2');
    assert.equal(getInboundKeyIdDisplay(), 'jbs-wh-k2');

    // Configuring ONLY outbound secret must NEVER authenticate inbound webhooks
    process.env.JBS_OUTBOUND_HMAC_SECRET = 'outbound-only-secret-32-chars-min';
    delete process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET;
    const rawBody = JSON.stringify({
      apiVersion: 'v1',
      eventId: 'evt_isolation_001',
      eventType: 'school.approved',
      payload: { id: 'sch_1', name: 'Test School' },
    });
    const signedWithOutboundSecret = signWebhookRequest({
      eventId: 'evt_isolation_001',
      body: rawBody,
      secret: process.env.JBS_OUTBOUND_HMAC_SECRET,
      serviceId: JAYSTARBLISS_SERVICE_ID,
      keyId: 'jbs-wh-k2',
    });
    const crossDirCheck = verifyWebhookSignature({
      headers: signedWithOutboundSecret,
      rawBody,
      expectedServiceId: JAYSTARBLISS_SERVICE_ID,
      replayNamespace: 'test_cross_dir',
    });
    assert.equal(crossDirCheck.valid, false);
    assert.match(crossDirCheck.error || '', /JBS_INBOUND_WEBHOOK_HMAC_SECRET/i);
  } finally {
    if (prevOutKey === undefined) delete process.env.JBS_OUTBOUND_KEY_ID;
    else process.env.JBS_OUTBOUND_KEY_ID = prevOutKey;
    if (prevInKey === undefined) delete process.env.JBS_INBOUND_WEBHOOK_KEY_ID;
    else process.env.JBS_INBOUND_WEBHOOK_KEY_ID = prevInKey;
    if (prevOutSecret === undefined) delete process.env.JBS_OUTBOUND_HMAC_SECRET;
    else process.env.JBS_OUTBOUND_HMAC_SECRET = prevOutSecret;
    if (prevInSecret === undefined) delete process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET;
    else process.env.JBS_INBOUND_WEBHOOK_HMAC_SECRET = prevInSecret;
  }
});

test('34. resolveBuildBudsUidForSso requires approved ACTIVE 1-to-1 identity link and blocks unlinked, pending, revoked, manual-link, disabled, or mismatched accounts', async () => {
  // 1. Approved ACTIVE 1-to-1 link preserves existing Build Buds UID
  const active = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: 'stu_001',
    deps: {
      getStudentIndex: async () => ({ buildBudsUid: 'existing_uid_001', linkStatus: 'ACTIVE' }),
      getIdentityLink: async () => ({
        buildBudsUid: 'existing_uid_001',
        jaystarblissStudentId: 'stu_001',
        linkStatus: 'ACTIVE',
        linkSource: 'jaystarbliss_approved_link',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
      }),
      getUserDoc: async () => ({ uid: 'existing_uid_001', status: 'active' }),
    },
  });
  assert.equal(active.ok, true);
  assert.equal(active.buildBudsUid, 'existing_uid_001');
  assert.equal(active.resolutionSource, 'approved_active_identity_link');

  // 2. Unlinked student MUST fail closed with 403 IDENTITY_LINK_REQUIRED (no shadow jbs_ UID, no email adoption)
  const unlinked = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: 'stu_brand_new',
    deps: {
      getStudentIndex: async () => null,
    },
  });
  assert.equal(unlinked.ok, false);
  assert.equal(unlinked.httpStatus, 403);
  assert.equal(unlinked.code, 'IDENTITY_LINK_REQUIRED');
  assert.equal(unlinked.buildBudsUid, undefined);

  // 3. Pending Jaystarbliss approval link MUST be denied with IDENTITY_LINK_PENDING
  const pending = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: 'stu_pending',
    deps: {
      getStudentIndex: async () => ({ buildBudsUid: 'uid_pending', linkStatus: 'PENDING_JAYSTARBLISS_APPROVAL' }),
      getIdentityLink: async () => ({
        buildBudsUid: 'uid_pending',
        jaystarblissStudentId: 'stu_pending',
        linkStatus: 'PENDING_JAYSTARBLISS_APPROVAL',
        identityStatus: 'registered_student',
      }),
      getUserDoc: async () => ({ uid: 'uid_pending', status: 'active' }),
    },
  });
  assert.equal(pending.ok, false);
  assert.equal(pending.httpStatus, 403);
  assert.equal(pending.code, 'IDENTITY_LINK_REQUIRED');

  // 4. Revoked or legacy admin_manual_link MUST fail closed
  assert.equal(
    isApprovedActiveIdentityLinkRecord(
      {
        jaystarblissStudentId: 'stu_manual',
        linkStatus: 'ACTIVE',
        linkSource: 'admin_manual_link',
        identityStatus: 'active_private_hub',
      },
      'stu_manual'
    ),
    false
  );
  const revoked = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: 'stu_revoked',
    deps: {
      getStudentIndex: async () => ({ buildBudsUid: 'uid_revoked', linkStatus: 'REVOKED' }),
      getIdentityLink: async () => ({
        buildBudsUid: 'uid_revoked',
        jaystarblissStudentId: 'stu_revoked',
        linkStatus: 'REVOKED',
        identityStatus: 'suspended_or_revoked',
      }),
      getUserDoc: async () => ({ uid: 'uid_revoked', status: 'active' }),
    },
  });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.code, 'IDENTITY_LINK_REVOKED');

  // 5. Conflicting / replaced mapping (studentIndex points to UID bound to another studentId) fails with 409
  const conflict = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: 'stu_attacker',
    deps: {
      getStudentIndex: async () => ({ buildBudsUid: 'uid_victim', linkStatus: 'ACTIVE' }),
      getIdentityLink: async () => ({
        buildBudsUid: 'uid_victim',
        jaystarblissStudentId: 'stu_different_owner',
        linkStatus: 'ACTIVE',
        identityStatus: 'active_private_hub',
      }),
      getUserDoc: async () => ({ uid: 'uid_victim', status: 'active' }),
    },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.httpStatus, 409);
  assert.equal(conflict.code, 'IDENTITY_LINK_CONFLICT');

  // 6. Banned/suspended Build Buds user MUST fail closed even with ACTIVE link
  const disabled = await resolveBuildBudsUidForSso({
    jaystarblissStudentId: 'stu_banned',
    deps: {
      getStudentIndex: async () => ({ buildBudsUid: 'uid_banned', linkStatus: 'ACTIVE' }),
      getIdentityLink: async () => ({
        buildBudsUid: 'uid_banned',
        jaystarblissStudentId: 'stu_banned',
        linkStatus: 'ACTIVE',
        identityStatus: 'active_private_hub',
      }),
      getUserDoc: async () => ({ uid: 'uid_banned', status: 'banned' }),
    },
  });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'ACCOUNT_DISABLED');

  // 7. Exchange source code NEVER derives emailVerified from email presence or auto-creates jbs_ UIDs
  const exchangeSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'api/sso/jaystarbliss/exchange.ts'),
    'utf8'
  );
  assert.doesNotMatch(exchangeSrc, /emailVerified:\s*Boolean\(email\)/);
  assert.doesNotMatch(exchangeSrc, /deriveStableBuildBudsUidForStudent/);
});

test('35. Admin health degrades when active sync failure is flagged and SSO endpoints enforce fail-closed ssoChallenges', () => {
  assert.equal(
    computeHonestIntegrationHealthStatus({
      jaystarblissApiConfigured: true,
      firebaseAdminConfigured: true,
      cloudinaryConfigured: true,
      lastVerifiedCommunicationAt: '2026-12-11T12:00:00.000Z',
      hasActiveFailure: true,
    }),
    'degraded'
  );

  const ssoStartSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'api/sso/jaystarbliss/start.ts'),
    'utf8'
  );
  const ssoExchangeSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'api/sso/jaystarbliss/exchange.ts'),
    'utf8'
  );
  assert.match(ssoStartSrc, /ssoChallenges\/\$\{nonce\}/);
  assert.match(ssoExchangeSrc, /adminConsumeSsoChallengeAtomically/);
  assert.match(ssoExchangeSrc, /ssoConfirmedAt/);
});

test('36. Webhook compatibility enforces X-JBS-Event-Id + X-JBS-Delivery-Id + raw body immutability, and server Firebase fallback works without unprefixed FIREBASE_* env vars', async () => {
  clearReplayNonceCacheForTests();
  const webhookSecret = 'jbs-wh-compat-test-secret-32-chars';
  const rawBody = JSON.stringify({
    apiVersion: 'v1',
    eventId: 'evt_compat_2026_01',
    eventType: 'school.approved',
    occurredAt: '2026-12-12T05:00:00.000Z',
    payload: { id: 'sch_compat_1', name: 'Harmony Stem School', affiliationStatus: 'active' },
  });

  const signedHeaders = signWebhookRequest({
    eventId: 'evt_compat_2026_01',
    deliveryId: 'dlv_compat_2026_01',
    body: rawBody,
    secret: webhookSecret,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k1',
  });

  // All 8 required V1.1 webhook headers are present
  for (const requiredHeader of [
    'X-JBS-Event-Id',
    'X-JBS-Delivery-Id',
    'X-JBS-API-Version',
    'X-JBS-Service-Id',
    'X-JBS-Key-Id',
    'X-JBS-Timestamp',
    'X-JBS-Nonce',
    'X-JBS-Signature',
  ] as const) {
    assert.ok(signedHeaders[requiredHeader], `Missing required header ${requiredHeader}`);
  }

  // Valid signed webhook passes verification
  const validCheck = verifyWebhookSignature({
    headers: signedHeaders,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    primarySecret: webhookSecret,
    replayNamespace: 'test_compat_valid',
  });
  assert.equal(validCheck.valid, true);
  assert.equal(validCheck.eventId, 'evt_compat_2026_01');
  assert.equal(validCheck.deliveryId, 'dlv_compat_2026_01');

  // Missing X-JBS-Event-Id MUST be rejected (never weakened)
  const { 'X-JBS-Event-Id': _omittedEventId, ...headersWithoutEventId } = signedHeaders;
  const missingEventIdCheck = verifyWebhookSignature({
    headers: headersWithoutEventId,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    primarySecret: webhookSecret,
    replayNamespace: 'test_compat_no_evtid',
  });
  assert.equal(missingEventIdCheck.valid, false);
  assert.match(missingEventIdCheck.error || '', /X-JBS-Event-Id/i);

  // Missing X-JBS-Delivery-Id MUST be rejected
  const { 'X-JBS-Delivery-Id': _omittedDeliveryId, ...headersWithoutDeliveryId } = signedHeaders;
  const missingDeliveryIdCheck = verifyWebhookSignature({
    headers: headersWithoutDeliveryId,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    primarySecret: webhookSecret,
    replayNamespace: 'test_compat_no_dlvid',
  });
  assert.equal(missingDeliveryIdCheck.valid, false);
  assert.match(missingDeliveryIdCheck.error || '', /X-JBS-Delivery-Id/i);

  // Even a single extra whitespace byte in raw JSON body breaks signature verification
  const tamperedRawBody = `${rawBody} `;
  const freshSignedForTamper = signWebhookRequest({
    eventId: 'evt_compat_2026_01',
    deliveryId: 'dlv_compat_2026_02',
    body: rawBody,
    secret: webhookSecret,
    serviceId: JAYSTARBLISS_SERVICE_ID,
    keyId: 'jbs-wh-k1',
  });
  const tamperedCheck = verifyWebhookSignature({
    headers: freshSignedForTamper,
    rawBody: tamperedRawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    expectedKeyId: 'jbs-wh-k1',
    primarySecret: webhookSecret,
    replayNamespace: 'test_compat_tampered',
  });
  assert.equal(tamperedCheck.valid, false);

  // Netlify API bridge preserves raw body for webhooks and incoming S2S share routes
  const netlifyApiSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'netlify/functions/api.ts'),
    'utf8'
  );
  assert.match(netlifyApiSrc, /RAW_BODY_ROUTES\s*=\s*new Set<string>/);
  assert.ok(netlifyApiSrc.includes("'v1/integrations/jaystarbliss/webhooks'"));
  assert.ok(netlifyApiSrc.includes("'v1/integrations/jaystarbliss/share-content'"));
  assert.ok(netlifyApiSrc.includes("'v1/integrations/jaystarbliss/share-destinations'"));

  // Server Firestore Admin config resolves cleanly from firebase-applet-config.json without unprefixed FIREBASE_* env vars
  const { getProjectAndDatabase } = await import('../../api/_lib/firestoreAdmin.ts');
  const prevProj = process.env.FIREBASE_PROJECT_ID;
  const prevDb = process.env.FIREBASE_DATABASE_ID;
  const prevViteProj = process.env.VITE_FIREBASE_PROJECT_ID;
  const prevViteDb = process.env.VITE_FIREBASE_DATABASE_ID;
  try {
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_DATABASE_ID;
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    delete process.env.VITE_FIREBASE_DATABASE_ID;
    const resolved = getProjectAndDatabase();
    assert.equal(resolved.projectId, 'gen-lang-client-0316321920');
    assert.equal(resolved.databaseId, 'ai-studio-buildbuds-a4725ca5-9593-48cb-bfe5-18796b5f77ee');
  } finally {
    if (prevProj === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = prevProj;
    if (prevDb === undefined) delete process.env.FIREBASE_DATABASE_ID;
    else process.env.FIREBASE_DATABASE_ID = prevDb;
    if (prevViteProj === undefined) delete process.env.VITE_FIREBASE_PROJECT_ID;
    else process.env.VITE_FIREBASE_PROJECT_ID = prevViteProj;
    if (prevViteDb === undefined) delete process.env.VITE_FIREBASE_DATABASE_ID;
    else process.env.VITE_FIREBASE_DATABASE_ID = prevViteDb;
  }
});

test('37. Two-sided admin student linking enforces admin auth, rejects manual fallback overrides, searches with masked emails, and supports deterministic idempotency keys', async () => {
  // 1. Unauthenticated / non-admin requests to both link and search endpoints are rejected with 403
  const mockLink = createMockRes();
  await adminLinkStudentIdentityHandler(
    makeReq({
      method: 'POST',
      url: '/api/admin/link-student-identity',
      headers: {},
      body: { targetUid: 'uid_student_1', jaystarblissStudentId: 'stu_jbs_001' },
    }),
    mockLink.res
  );
  assert.equal(mockLink.getStatus(), 403);

  const mockSearch = createMockRes();
  await searchJaystarblissStudentsHandler(
    makeReq({
      method: 'GET',
      url: '/api/admin/search-jaystarbliss-students?q=ada',
      headers: {},
    }),
    mockSearch.res
  );
  assert.equal(mockSearch.getStatus(), 403);

  // 2. Deterministic idempotency key for link/unlink retries
  const key1 = buildDeterministicLinkIdempotencyKey({
    requestType: 'link',
    buildBudsUid: 'uid_student_001',
    jaystarblissStudentId: 'JBS-STU-001',
    requestId: 'ilr_link_abc123',
  });
  const key2 = buildDeterministicLinkIdempotencyKey({
    requestType: 'link',
    buildBudsUid: 'uid_student_001',
    jaystarblissStudentId: 'JBS-STU-001',
    requestId: 'ilr_link_abc123',
  });
  assert.equal(key1, key2);
  assert.match(key1, /^bb_link_ilr_link_abc123_/);

  // 3. Handler source explicitly rejects allowManualFallback & grantPrivateHubAccess and never activates locally
  const linkSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'api/admin/link-student-identity.ts'),
    'utf8'
  );
  assert.match(linkSrc, /allowManualFallback === true \|\| body\.grantPrivateHubAccess === true/);
  assert.match(linkSrc, /PENDING_JAYSTARBLISS_APPROVAL/);
  assert.match(linkSrc, /SYNC_FAILED/);
  assert.match(linkSrc, /submitIdentityLinkRequestToJaystarbliss/);
  assert.match(linkSrc, /submitIdentityUnlinkRequestToJaystarbliss/);

  // 4. Student email masking & name-only/multi-match disambiguation
  assert.equal(maskEmailAddress('adaeze.okafor@academy.edu'), 'ad***r@academy.edu');
  assert.equal(maskEmailAddress('ab@x.io'), 'a***@x.io');
  assert.equal(maskEmailAddress(''), '');

  const multiAmbiguity = evaluateStudentSearchAmbiguity({
    query: 'Adaeze',
    searchBy: 'name',
    results: [
      {
        jaystarblissStudentId: 'JBS-100',
        fullName: 'Adaeze Okafor',
        maskedEmail: 'a***r@s***.edu',
        schoolName: 'Sunrise Academy',
        verificationStatus: 'verified',
        identityStatus: 'active_private_hub',
        alreadyLinkedToBuildBudsUid: null,
      },
      {
        jaystarblissStudentId: 'JBS-101',
        fullName: 'Adaeze Bello',
        maskedEmail: 'a***o@l***.edu',
        schoolName: 'Lagoon STEM',
        verificationStatus: 'verified',
        identityStatus: 'active_private_hub',
        alreadyLinkedToBuildBudsUid: null,
      },
    ],
  });
  assert.equal(multiAmbiguity.requiresAdditionalVerification, true);

  const exactIdLookup = evaluateStudentSearchAmbiguity({
    query: 'JBS-100',
    searchBy: 'student_id',
    results: [
      {
        jaystarblissStudentId: 'JBS-100',
        fullName: 'Adaeze Okafor',
        maskedEmail: 'a***r@s***.edu',
        schoolName: 'Sunrise Academy',
        verificationStatus: 'verified',
        identityStatus: 'active_private_hub',
        alreadyLinkedToBuildBudsUid: null,
      },
    ],
  });
  assert.equal(exactIdLookup.requiresAdditionalVerification, false);
});

test('38. Webhook endpoint handles identity_link.approved, identity_link.rejected, and identity_link.revoked/unlinked atomically', () => {
  const webhookSrc = fs.readFileSync(
    path.join(WORKSPACE_ROOT, 'api/v1/integrations/jaystarbliss/webhooks.ts'),
    'utf8'
  );
  assert.match(webhookSrc, /identity_link\.approved/);
  assert.match(webhookSrc, /identity_link\.rejected/);
  assert.match(webhookSrc, /identity_link\.revoked/);
  assert.match(webhookSrc, /identity_link\.unlinked/);
  assert.match(webhookSrc, /identity_link\.verification_requested/);
  assert.match(webhookSrc, /ADDITIONAL_VERIFICATION_REQUESTED/);
  assert.match(webhookSrc, /acknowledged: true/);
  assert.match(webhookSrc, /adminActivateIdentityLinkAtomically/);
  assert.match(webhookSrc, /adminRevokeIdentityLinkAtomically/);

  const parsedApproved = parseCanonicalWebhookEnvelope(
    JSON.stringify({
      apiVersion: 'v1',
      eventId: 'evt_il_approve_001',
      eventType: 'identity_link.approved',
      occurredAt: '2026-12-16T10:00:00.000Z',
      payload: {
        requestId: 'ilr_link_001',
        buildBudsUid: 'uid_student_001',
        jaystarblissStudentId: 'JBS-STU-001',
        privateHubAccess: true,
        identityStatus: 'active_private_hub',
      },
    })
  );
  assert.equal(parsedApproved.valid, true);
  assert.equal(parsedApproved.envelope?.eventType, 'identity_link.approved');

  const parsedRejected = parseCanonicalWebhookEnvelope(
    JSON.stringify({
      apiVersion: 'v1',
      eventId: 'evt_il_reject_001',
      eventType: 'identity_link.rejected',
      occurredAt: '2026-12-16T10:05:00.000Z',
      payload: {
        requestId: 'ilr_link_001',
        buildBudsUid: 'uid_student_001',
        jaystarblissStudentId: 'JBS-STU-001',
        reason: 'Student ID mismatch with official roster',
      },
    })
  );
  assert.equal(parsedRejected.valid, true);
  assert.equal(parsedRejected.envelope?.eventType, 'identity_link.rejected');

  const parsedVerification = parseCanonicalWebhookEnvelope(
    JSON.stringify({
      apiVersion: 'v1',
      eventId: 'evt_il_verify_001',
      eventType: 'identity_link.verification_requested',
      payload: {
        requestId: 'ilr_link_001',
        buildBudsUid: 'uid_student_001',
        jaystarblissStudentId: 'JBS-STU-001',
        reason: 'Please provide an updated school identity document.',
      },
    })
  );
  assert.equal(parsedVerification.valid, true);
  assert.equal(parsedVerification.envelope?.eventType, 'identity_link.verification_requested');
});

test('39. Reverse SSO portal handoff enforces HTTPS Jaystarbliss host matching and rejects tokens or secrets in URLs', () => {
  assert.equal(
    validatePortalHandoffUrl(
      'https://jaystarblissstudios.com/portal/sso/complete?code=one_time_opaque_code_123',
      'jaystarblissstudios.com'
    ),
    true
  );
  // Reject non-matching subdomain (strict exact host matching)
  assert.equal(
    validatePortalHandoffUrl(
      'https://portal.jaystarblissstudios.com/auth/handoff?state=abc',
      'jaystarblissstudios.com'
    ),
    false
  );
  // Reject non-HTTPS
  assert.equal(
    validatePortalHandoffUrl('http://jaystarblissstudios.com/portal', 'jaystarblissstudios.com'),
    false
  );
  // Reject untrusted host (open redirect prevention)
  assert.equal(
    validatePortalHandoffUrl('https://evil.example.com/portal', 'jaystarblissstudios.com'),
    false
  );
  // Reject Firebase tokens or secrets embedded in URL query params
  assert.equal(
    validatePortalHandoffUrl(
      'https://jaystarblissstudios.com/portal?idToken=eyJhbGciOiJSUzI1NiJ9',
      'jaystarblissstudios.com'
    ),
    false
  );
  assert.equal(
    validatePortalHandoffUrl(
      'https://jaystarblissstudios.com/portal?customToken=secret123',
      'jaystarblissstudios.com'
    ),
    false
  );
  assert.equal(
    validatePortalHandoffUrl(
      'https://jaystarblissstudios.com/portal?secret=supersecret',
      'jaystarblissstudios.com'
    ),
    false
  );
});

test('40. Incoming share destination discovery excludes locked/kicked channels and non-member private groups, while exposing permitted channels, public/member groups, and community_feed', async () => {
  const destinations = filterPermittedShareDestinations({
    buildBudsUid: 'uid_stu_share_1',
    canPublishToCommunityFeed: true,
    channels: [
      { id: 'projects', name: 'Project Showcase', isLocked: false, kickedUserIds: [] },
      { id: 'locked-ch', name: 'Locked Room', isLocked: true, kickedUserIds: [] },
      { id: 'kicked-ch', name: 'Kicked Room', isLocked: false, kickedUserIds: ['uid_stu_share_1'] },
      { id: 'news', name: 'News', isLocked: false, kickedUserIds: [] },
    ],
    groups: [
      { id: 'grp_public', channelId: 'projects', name: 'Open Robotics', isPrivate: false },
      {
        id: 'grp_priv_member',
        channelId: 'projects',
        name: 'Team Alpha',
        isPrivate: true,
        memberIds: ['uid_stu_share_1', 'uid_other'],
      },
      {
        id: 'grp_priv_stranger',
        channelId: 'projects',
        name: 'Secret Team Beta',
        isPrivate: true,
        memberIds: ['uid_other'],
      },
      {
        id: 'grp_under_kicked',
        channelId: 'kicked-ch',
        name: 'Orphan Group',
        isPrivate: false,
      },
    ],
  });

  const ids = destinations.map((d) => `${d.destinationType}:${d.destinationId}`);
  assert.ok(ids.includes('community_feed:project-showcases'));
  assert.ok(ids.includes('channel:projects'));
  assert.ok(ids.includes('group:grp_public'));
  assert.ok(ids.includes('group:grp_priv_member'));

  assert.ok(!ids.includes('channel:locked-ch'));
  assert.ok(!ids.includes('channel:kicked-ch'));
  assert.ok(!ids.includes('channel:news'));
  assert.ok(!ids.includes('group:grp_priv_stranger'));
  assert.ok(!ids.includes('group:grp_under_kicked'));

  // Unlinked student fails closed with 403
  const unlinkedRes = await resolvePermittedShareDestinationsForStudent({
    jaystarblissStudentId: 'stu_unlinked_404',
    deps: {
      ssoDeps: {
        getStudentIndex: async () => null,
      },
    },
  });
  assert.equal(unlinkedRes.ok, false);
  assert.equal(unlinkedRes.httpStatus, 403);
});

test('41. Incoming Jaystarbliss share-content rejects private/restricted submissions, unauthorized non-owners, non-HTTPS URLs, and non-member private groups, and deduplicates idempotently', async () => {
  // 1. Private / restricted submission rejected with 403
  const privateCheck = validateIncomingSharePayload({
    idempotencyKey: 'idem_priv_1',
    jaystarblissStudentId: 'stu_001',
    sourceSubmissionId: 'sub_priv_1',
    destinationType: 'channel',
    destinationId: 'projects',
    title: 'Private Assignment',
    summary: 'Should not be shared',
    submissionVisibility: 'private',
  });
  assert.equal(privateCheck.valid, false);
  assert.equal(privateCheck.httpStatus, 403);

  // 2. Non-owner without sharePermissionConfirmed rejected with 403
  const nonOwnerCheck = validateIncomingSharePayload({
    idempotencyKey: 'idem_owner_1',
    jaystarblissStudentId: 'stu_001',
    ownerJaystarblissStudentId: 'stu_different_owner',
    sourceSubmissionId: 'sub_other_1',
    destinationType: 'channel',
    destinationId: 'projects',
    title: 'Someone Else Project',
    summary: 'Unauthorized share attempt',
  });
  assert.equal(nonOwnerCheck.valid, false);
  assert.equal(nonOwnerCheck.httpStatus, 403);

  // 3. Non-HTTPS or localhost project URL rejected with 400
  const badUrlCheck = validateIncomingSharePayload({
    idempotencyKey: 'idem_url_1',
    jaystarblissStudentId: 'stu_001',
    sourceSubmissionId: 'sub_url_1',
    destinationType: 'channel',
    destinationId: 'projects',
    title: 'Bad URL Project',
    summary: 'Testing SSRF guard',
    projectUrl: 'http://127.0.0.1:8080/internal',
  });
  assert.equal(badUrlCheck.valid, false);
  assert.equal(badUrlCheck.httpStatus, 400);

  // 4. Full flow: private group non-member rejected with 403; permitted share succeeds with sourceSystem & deduplicates on retry
  const ledgerStore = new Map<string, Record<string, unknown>>();
  const writtenRecords: Array<{ path: string; data: Record<string, unknown> }> = [];
  const sharedDeps = {
    ssoDeps: {
      getStudentIndex: async () => ({ buildBudsUid: 'uid_stu_001', linkStatus: 'ACTIVE' }),
      getIdentityLink: async () => ({
        buildBudsUid: 'uid_stu_001',
        jaystarblissStudentId: 'stu_001',
        linkStatus: 'ACTIVE',
        linkSource: 'jaystarbliss_approved_link',
        identityStatus: 'active_private_hub',
        privateHubAccess: true,
        explicitPrivateHubGrant: true,
      }),
      getUserDoc: async () => ({
        uid: 'uid_stu_001',
        displayName: 'Adaeze',
        schoolName: 'Sunrise Academy',
        status: 'active',
      }),
    },
    entitlementDeps: {
      isAdminStoreConfigured: () => true,
      isJaystarblissApiConfigured: () => true,
      getIdentityLink: async () =>
        makeStudentLink({ buildBudsUid: 'uid_stu_001', jaystarblissStudentId: 'stu_001' }),
      getUserRecord: async () => ({ status: 'active', publishingDisabled: false }),
      authorizeWithJaystarbliss: async () => ({
        ok: true,
        status: 200,
        retriesUsed: 0,
        data: {
          authorized: true,
          jaystarblissStudentId: 'stu_001',
          identityStatus: 'active_private_hub' as const,
          privateHubAccess: true,
          explicitPrivateHubGrant: true,
          schoolId: 'sch-001',
          schoolName: 'Sunrise Academy',
        },
      }),
      persistEntitlementCheck: async () => {},
    },
    getUserDoc: async () => ({
      uid: 'uid_stu_001',
      displayName: 'Adaeze',
      avatarColor: '#FDE047',
      schoolName: 'Sunrise Academy',
      status: 'active',
    }),
    getChannelDoc: async (channelId: string) => ({
      exists: true,
      data: { id: channelId, name: 'Projects', isLocked: false, kickedUserIds: [] },
    }),
    getGroupDoc: async (groupId: string) => ({
      exists: true,
      data:
        groupId === 'grp_secret'
          ? { id: 'grp_secret', channelId: 'projects', isPrivate: true, memberIds: ['uid_other'] }
          : { id: groupId, channelId: 'projects', isPrivate: true, memberIds: ['uid_stu_001'] },
    }),
    getShareLedgerDoc: async (docId: string) => ({
      exists: ledgerStore.has(docId),
      data: ledgerStore.get(docId) || null,
    }),
    createShareLedgerIfAbsent: async (docId: string, data: Record<string, unknown>) => {
      if (ledgerStore.has(docId)) return false;
      ledgerStore.set(docId, data);
      return true;
    },
    writeShareLedger: async (docId: string, data: Record<string, unknown>) => {
      ledgerStore.set(docId, { ...(ledgerStore.get(docId) || {}), ...data });
    },
    writeDestinationRecord: async (docPath: string, data: Record<string, unknown>) => {
      writtenRecords.push({ path: docPath, data });
    },
  };

  // Non-member private group denied
  const forbiddenGroup = await processIncomingJaystarblissShare({
    payload: {
      idempotencyKey: 'idem_priv_grp_denied',
      jaystarblissStudentId: 'stu_001',
      sourceSubmissionId: 'sub_100',
      destinationType: 'group',
      destinationId: 'grp_secret',
      title: 'Solar Drone',
      summary: 'Built a lightweight solar drone prototype.',
      projectUrl: 'https://solar-drone.example.com',
    },
    deps: sharedDeps,
  });
  assert.equal(forbiddenGroup.ok, false);
  assert.equal(forbiddenGroup.httpStatus, 403);

  // Permitted community_feed share succeeds and tags sourceSystem='jaystarbliss-studios'
  const firstShare = await processIncomingJaystarblissShare({
    payload: {
      idempotencyKey: 'idem_feed_ok_001',
      jaystarblissStudentId: 'stu_001',
      sourceSubmissionId: 'sub_200',
      destinationType: 'community_feed',
      destinationId: 'project-showcases',
      title: 'Solar Drone',
      summary: 'Built a lightweight solar drone prototype for clean energy monitoring.',
      projectUrl: 'https://solar-drone.example.com',
      coverImageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/solar.png',
    },
    deps: sharedDeps,
  });
  assert.equal(firstShare.ok, true);
  assert.equal(firstShare.deduplicated, false);
  assert.equal(writtenRecords.length, 1);
  assert.equal(writtenRecords[0].data.sourceSystem, 'jaystarbliss-studios');
  assert.equal(writtenRecords[0].data.sourceSubmissionId, 'sub_200');

  // Replaying same idempotencyKey deduplicates cleanly without creating a second record
  const replayShare = await processIncomingJaystarblissShare({
    payload: {
      idempotencyKey: 'idem_feed_ok_001',
      jaystarblissStudentId: 'stu_001',
      sourceSubmissionId: 'sub_200',
      destinationType: 'community_feed',
      destinationId: 'project-showcases',
      title: 'Solar Drone',
      summary: 'Built a lightweight solar drone prototype for clean energy monitoring.',
      projectUrl: 'https://solar-drone.example.com',
    },
    deps: sharedDeps,
  });
  assert.equal(replayShare.ok, true);
  assert.equal(replayShare.deduplicated, true);
  assert.equal(replayShare.createdRecordId, firstShare.createdRecordId);
  assert.equal(writtenRecords.length, 1);
});

test('42. Link preview SSRF protection blocks localhost/private/metadata IPs and enforces HTTPS image extraction priority', () => {
  // SSRF IP guards
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.12'), true);
  assert.equal(isPrivateOrReservedIp('172.16.4.2'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.55'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);

  assert.equal(validatePublicFetchUrlSyntax('http://localhost:3000/secret').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('https://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('javascript:alert(1)').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('https://scratch.mit.edu/projects/12345').valid, true);

  // OG HTTPS image wins over Twitter image
  const ogPreview = extractPreviewMetadataFromHtml(
    `<html><head>
      <meta property="og:title" content="Space Explorer Game" />
      <meta property="og:description" content="Explore distant planets in 2D." />
      <meta property="og:image" content="https://cdn.example.com/og-banner.png" />
      <meta name="twitter:image" content="https://cdn.example.com/tw-banner.png" />
    </head></html>`,
    'https://space-explorer.example.com/play'
  );
  assert.equal(ogPreview.image, 'https://cdn.example.com/og-banner.png');
  assert.equal(ogPreview.imageSource, 'og');

  // Insecure HTTP OG image is rejected; falls back cleanly to HTTPS Twitter image
  const twFallback = extractPreviewMetadataFromHtml(
    `<html><head>
      <meta property="og:image" content="http://insecure.example.com/img.png" />
      <meta name="twitter:image" content="https://cdn.example.com/tw-safe.png" />
    </head></html>`,
    'https://space-explorer.example.com/play'
  );
  assert.equal(twFallback.image, 'https://cdn.example.com/tw-safe.png');
  assert.equal(twFallback.imageSource, 'twitter');

  // No safe HTTPS image -> imageSource='none' (clean fallback, no fake screenshot)
  const noImg = extractPreviewMetadataFromHtml(
    `<html><head><title>Plain App</title><meta property="og:image" content="http://127.0.0.1/img.png" /></head></html>`,
    'https://plain-app.example.com'
  );
  assert.equal(noImg.image, '');
  assert.equal(noImg.imageSource, 'none');
});

test('43. ProjectPreviewHero resolves deterministic 4-tier priority (uploaded -> OG -> Twitter -> verified -> branded fallback) with graceful broken-URL degradation', () => {
  const basePost = {
    title: 'Solar Racer',
    summary: 'High-speed arcade racing game.',
    websiteUrl: 'https://solar-racer.example.com',
    categoryName: 'Games',
    media: [
      {
        publicId: 'buildbuds/public-posts/racer',
        secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/racer.png',
        width: 1200,
        height: 675,
        format: 'png',
        bytes: 120000,
        ownerUid: 'uid_stu_001',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
    ],
    linkPreview: {
      url: 'https://solar-racer.example.com',
      title: 'Solar Racer',
      description: 'Arcade game',
      image: 'https://cdn.example.com/og-racer.png',
      imageSource: 'og' as const,
      domain: 'solar-racer.example.com',
    },
  };

  // Tier 1: Uploaded Cloudinary image has highest priority
  const t1 = resolveProjectPreviewSource(basePost);
  assert.equal(t1.tier, 'uploaded_image');
  assert.equal(t1.imageUrl, basePost.media[0].secureUrl);

  // Tier 2: When uploaded image fails/is absent, OG image is selected
  const t2 = resolveProjectPreviewSource(basePost, { [basePost.media[0].secureUrl]: true });
  assert.equal(t2.tier, 'og_image');
  assert.equal(t2.imageUrl, 'https://cdn.example.com/og-racer.png');

  // Tier 3: Twitter card image when imageSource='twitter'
  const t3 = resolveProjectPreviewSource({
    ...basePost,
    media: [],
    linkPreview: {
      ...basePost.linkPreview,
      image: 'https://cdn.example.com/tw-racer.png',
      imageSource: 'twitter',
    },
  });
  assert.equal(t3.tier, 'twitter_image');

  // Tier 5: Branded Build Buds fallback card when all images fail or none exist
  const t5 = resolveProjectPreviewSource(
    { ...basePost, media: [] },
    { 'https://cdn.example.com/og-racer.png': true }
  );
  assert.equal(t5.tier, 'fallback_card');
  assert.equal(t5.imageUrl, undefined);
  assert.equal(t5.domain, 'solar-racer.example.com');
});

test('44. SEO metadata, canonical URLs, noindex private routes, robots.txt, sitemap.xml, and 1200x630 Build Buds OG banner are properly configured', () => {
  // Public routes are indexable and use exact Build Buds canonical origin
  const homeSeo = resolveRouteSeoMetadata('/');
  assert.equal(homeSeo.canonicalUrl, `${BUILD_BUDS_CANONICAL_ORIGIN}/`);
  assert.equal(homeSeo.robots, 'index, follow');
  assert.equal(BUILD_BUDS_SOCIAL_CARD_URL, `${BUILD_BUDS_CANONICAL_ORIGIN}/og-buildbuds.png`);

  const communitySeo = resolveRouteSeoMetadata('/community');
  assert.equal(communitySeo.canonicalUrl, `${BUILD_BUDS_CANONICAL_ORIGIN}/community`);
  assert.equal(communitySeo.robots, 'index, follow');

  // Private & auth routes MUST be noindex, nofollow
  for (const privatePath of [
    '/hub',
    '/hub/channels',
    '/admin',
    '/admin/ecosystem',
    '/student-access',
    '/student-access/status',
    '/auth/jaystarbliss/callback',
    '/login',
  ]) {
    assert.equal(isPrivateNoIndexRoute(privatePath), true, `Expected ${privatePath} to be noindex`);
    assert.equal(resolveRouteSeoMetadata(privatePath).robots, 'noindex, nofollow');
  }

  // index.html has canonical URL, Build Buds social card, and Organization JSON-LD linking Jaystarbliss Studios
  const indexHtml = fs.readFileSync(path.join(WORKSPACE_ROOT, 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('https://buildbuds.jaystarblissstudios.com/'));
  assert.ok(indexHtml.includes('https://buildbuds.jaystarblissstudios.com/og-buildbuds.png'));
  assert.ok(indexHtml.includes('application/ld+json'));
  assert.ok(indexHtml.includes('Jaystarbliss Studios'));
  assert.ok(indexHtml.includes('https://jaystarblissstudios.com'));

  // robots.txt & sitemap.xml exist and protect private routes
  const robotsTxt = fs.readFileSync(path.join(WORKSPACE_ROOT, 'public/robots.txt'), 'utf8');
  assert.match(robotsTxt, /Disallow:\s*\/hub/);
  assert.match(robotsTxt, /Disallow:\s*\/admin/);
  assert.match(robotsTxt, /Disallow:\s*\/auth\//);
  assert.match(robotsTxt, /Sitemap:\s*https:\/\/buildbuds\.jaystarblissstudios\.com\/sitemap\.xml/);

  const sitemapXml = fs.readFileSync(path.join(WORKSPACE_ROOT, 'public/sitemap.xml'), 'utf8');
  assert.ok(sitemapXml.includes('https://buildbuds.jaystarblissstudios.com/'));
  assert.ok(!sitemapXml.includes('/hub'));
  assert.ok(!sitemapXml.includes('/admin'));

  // Verify public/og-buildbuds.png is a real 1200x630 PNG (IHDR bytes 16..23)
  const ogPng = fs.readFileSync(path.join(WORKSPACE_ROOT, 'public/og-buildbuds.png'));
  assert.equal(ogPng.readUInt32BE(0), 0x89504e47, 'Expected PNG magic signature');
  assert.equal(ogPng.readUInt32BE(16), 1200, 'Expected OG banner width 1200');
  assert.equal(ogPng.readUInt32BE(20), 630, 'Expected OG banner height 630');
});

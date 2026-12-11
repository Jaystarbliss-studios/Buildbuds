import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_ROOT = process.cwd();
const RULES = fs.readFileSync(path.join(WORKSPACE_ROOT, 'firestore.rules'), 'utf8');
const BLUEPRINT = JSON.parse(
  fs.readFileSync(path.join(WORKSPACE_ROOT, 'firebase-blueprint.json'), 'utf8')
) as { firestore: Record<string, unknown> };

test('firestore.rules enforces isNotRevokedByJaystarbliss() inside isApprovedStudent()', () => {
  assert.match(RULES, /function isNotRevokedByJaystarbliss\(\)/);
  const helperStart = RULES.indexOf('function isNotRevokedByJaystarbliss()');
  const helperBlock = RULES.slice(helperStart, helperStart + 700);
  assert.match(helperBlock, /jaystarblissIdentityLinks/);
  assert.match(helperBlock, /active_private_hub/);
  assert.match(helperBlock, /privateHubAccess/);
  assert.match(helperBlock, /explicitPrivateHubGrant/);

  const approvedStart = RULES.indexOf('function isApprovedStudent()');
  const approvedBlock = RULES.slice(approvedStart, approvedStart + 1200);
  assert.match(approvedBlock, /isNotRevokedByJaystarbliss\(\)/);
  assert.match(approvedBlock, /isAdmin\(\)/);
  assert.match(approvedBlock, /isGlobalModeratorUser\(\)/);
});

test('firestore.rules denies direct client creation of student posts and showcase submissions', () => {
  const publicPostsStart = RULES.indexOf('match /publicPosts/{postId}');
  const publicPostsBlock = RULES.slice(publicPostsStart, publicPostsStart + 1400);
  assert.match(
    publicPostsBlock,
    /allow create: if[\s\S]*postId\.matches\('\^seed-\.\*'\)[\s\S]*isAdmin\(\);/
  );
  assert.doesNotMatch(publicPostsBlock, /allow create:[\s\S]*isApprovedStudent\(\)/);

  const showcaseStart = RULES.indexOf('match /showcaseSubmissions/{submissionId}');
  const showcaseBlock = RULES.slice(showcaseStart, showcaseStart + 500);
  assert.match(showcaseBlock, /allow create, update, delete: if isAdmin\(\)/);
});

test('firestore.rules enforces server-only write denial on all V1.1 ecosystem collections', () => {
  const serverWriteDenied = [
    'match /jaystarblissIdentityLinks/{userId}',
    'match /officialSchools/{schoolId}',
    'match /jaystarblissShowcaseForwards/{forwardId}',
    'match /integrationStatus/{docId}',
    'match /integrationDiagnostics/{eventId}',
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
  ];

  for (const matcher of completelyServerOnly) {
    const idx = RULES.indexOf(matcher);
    assert.ok(idx !== -1, `Missing server-only rule block: ${matcher}`);
    const block = RULES.slice(idx, idx + 250);
    assert.match(block, /allow read, write: if false;/, `Expected read+write denial in ${matcher}`);
  }
});

test('firebase-blueprint.json includes all V1.1 server-only ecosystem collections', () => {
  const requiredPaths = [
    '/jaystarblissIdentityLinks/{userId}',
    '/jaystarblissStudentIndex/{studentId}',
    '/officialSchools/{schoolId}',
    '/jaystarblissShowcaseForwards/{forwardId}',
    '/integrationStatus/{docId}',
    '/integrationDiagnostics/{eventId}',
    '/ssoChallenges/{nonceId}',
    '/integrationReplayNonces/{nonceId}',
    '/integrationProcessedEvents/{eventId}',
    '/cloudinaryAssetRegistry/{assetId}',
  ];
  for (const p of requiredPaths) {
    assert.ok(p in BLUEPRINT.firestore, `Missing blueprint collection path: ${p}`);
  }
});

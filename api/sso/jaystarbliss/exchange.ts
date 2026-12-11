import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  validateStrictSsoRedirectUri,
  verifySignedSsoStateToken,
} from '../../_lib/ecosystemSecurity.ts';
import {
  exchangeJaystarblissSsoCode,
  getJaystarblissConfigState,
  recordIntegrationDiagnostic,
} from '../../_lib/jaystarblissClient.ts';
import {
  adminConsumeSsoChallengeAtomically,
  adminEnsureFirebaseAuthUser,
  adminGetDoc,
  adminMintFirebaseCustomToken,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../../_lib/firestoreAdmin.ts';
import type { JaystarblissIdentityLink } from '../../../src/types/ecosystem.ts';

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
 * Generates a deterministic, stable Build Buds UID for a Jaystarbliss student when no existing
 * mapping exists. Never derives identity from mutable displayName or email.
 */
export function deriveStableBuildBudsUidForStudent(jaystarblissStudentId: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`jbs-student-v1:${jaystarblissStudentId.trim()}`)
    .digest('hex')
    .slice(0, 28);
  return `jbs_${hash}`;
}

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

  const rl = checkRateLimit('sso_exchange_global', 40, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many SSO exchange requests. Please try again soon.' });
  }

  const cfg = getJaystarblissConfigState();
  if (!cfg.configured) {
    return res.status(503).json({
      error:
        'Jaystarbliss Studios SSO backend is not yet configured (missing JBS_INTEGRATION_API_BASE_URL or JBS_INTEGRATION_HMAC_SECRET).',
    });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error:
        'Build Buds server Firebase Admin credentials (FB_ADMIN_SERVICE_ACCOUNT_JSON) are required to mint Firebase Custom Tokens for SSO.',
    });
  }

  const body = parseBody(req.body);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  const state = typeof body.state === 'string' ? body.state.trim() : '';
  const callbackNonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';

  if (!code || code.length < 8 || code.length > 512) {
    return res.status(400).json({ error: 'Missing or invalid single-use authorization code.' });
  }
  if (!state || state.length > 1024) {
    return res.status(400).json({ error: 'Missing or malformed SSO state parameter.' });
  }

  // 1. Validate full-length signed state, expiration, and single-use nonce
  const stateVerification = verifySignedSsoStateToken(state);
  if (!stateVerification.valid || !stateVerification.payload) {
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'denied',
      httpStatus: 400,
      message: stateVerification.error || 'Rejected invalid or replayed SSO state.',
    });
    return res.status(400).json({ error: stateVerification.error || 'Invalid SSO state.' });
  }

  const { nonce, redirectUri, returnTo } = stateVerification.payload;

  // Verify callback nonce matches signed state nonce when returned by Jaystarbliss
  if (callbackNonce && callbackNonce !== nonce) {
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'denied',
      httpStatus: 400,
      message: 'SSO callback nonce did not match the signed state nonce.',
    });
    return res.status(400).json({
      error: 'SSO nonce verification failed. Please start sign-in again.',
    });
  }

  // Validate redirect URI strictly again
  const redirectCheck = validateStrictSsoRedirectUri(redirectUri);
  if (!redirectCheck.valid || !redirectCheck.normalized) {
    return res.status(400).json({ error: redirectCheck.error || 'Invalid redirect URI.' });
  }

  // Atomically consume single-use Firestore SSO challenge across serverless instances
  try {
    const consumeRes = await adminConsumeSsoChallengeAtomically(nonce);
    if (consumeRes.status === 'already_used') {
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 409,
        message: 'Blocked replayed SSO challenge nonce across serverless instance.',
      });
      return res.status(409).json({
        error: 'This SSO sign-in link has already been used. Please sign in again.',
      });
    }
    if (consumeRes.status === 'expired') {
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 400,
        message: 'Blocked expired SSO challenge nonce.',
      });
      return res.status(400).json({
        error: 'This SSO sign-in link has expired. Please start sign-in again.',
      });
    }
  } catch {
    // Non-fatal if challenge doc wasn't created; state HMAC + Jaystarbliss single-use code enforce safety
  }

  // 2. Exchange single-use 60s code directly with Jaystarbliss Studios over V1.1 HMAC-signed HTTPS
  // Pass full state + nonce + redirectUri so Jaystarbliss verifies exact challenge binding
  const exchangeResult = await exchangeJaystarblissSsoCode({
    code,
    redirectUri: redirectCheck.normalized,
    state,
    nonce,
  });

  if (!exchangeResult.ok || !exchangeResult.data || !exchangeResult.data.jaystarblissStudentId) {
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'failed',
      httpStatus: exchangeResult.status,
      message: exchangeResult.error || 'Jaystarbliss SSO code exchange rejected.',
    });
    const outStatus =
      exchangeResult.status === 400 ||
      exchangeResult.status === 401 ||
      exchangeResult.status === 403 ||
      exchangeResult.status === 409
        ? exchangeResult.status
        : 502;
    return res.status(outStatus).json({
      error: exchangeResult.error || 'Could not validate Jaystarbliss SSO authorization code.',
    });
  }

  const studentPayload = exchangeResult.data;
  const jaystarblissStudentId = String(studentPayload.jaystarblissStudentId).trim();
  const nowIso = new Date().toISOString();

  // 3. Resolve existing Build Buds UID by stable jaystarblissStudentId (never mutable name/email)
  let buildBudsUid = '';
  const indexSnap = await adminGetDoc(`jaystarblissStudentIndex/${jaystarblissStudentId}`);
  if (indexSnap.exists && indexSnap.data && typeof indexSnap.data.buildBudsUid === 'string') {
    buildBudsUid = indexSnap.data.buildBudsUid;
  } else {
    buildBudsUid = deriveStableBuildBudsUidForStudent(jaystarblissStudentId);
  }

  // Ensure independent Build Buds Firebase Auth user exists for this UID
  await adminEnsureFirebaseAuthUser({
    uid: buildBudsUid,
    email: studentPayload.email,
    displayName: studentPayload.displayName,
  });

  // 4. Upsert dedicated server-owned identity mapping (`jaystarblissIdentityLinks/{buildBudsUid}`)
  // CRITICAL: SSO authentication or school affiliation alone NEVER grants Private Hub access.
  const strictlyHasPrivateHub =
    studentPayload.identityStatus === 'active_private_hub' &&
    studentPayload.privateHubAccess === true &&
    studentPayload.explicitPrivateHubGrant !== false &&
    studentPayload.schoolAffiliationOnly !== true;

  const existingLinkSnap = await adminGetDoc(`jaystarblissIdentityLinks/${buildBudsUid}`);
  const linkedAt =
    existingLinkSnap.exists && typeof existingLinkSnap.data?.linkedAt === 'string'
      ? existingLinkSnap.data.linkedAt
      : nowIso;

  const identityLink: JaystarblissIdentityLink = {
    buildBudsUid,
    jaystarblissStudentId,
    verifiedAt: studentPayload.verifiedAt || nowIso,
    identityStatus: studentPayload.identityStatus || 'registered_student',
    privateHubAccess: strictlyHasPrivateHub,
    explicitPrivateHubGrant: strictlyHasPrivateHub,
    entitlementCheckedAt: nowIso,
    entitlementLastUpdatedAt: studentPayload.entitlementLastUpdatedAt || nowIso,
    ...(studentPayload.displayName ? { displayName: studentPayload.displayName } : {}),
    ...(studentPayload.approvedPublicityPreference
      ? { approvedPublicityPreference: studentPayload.approvedPublicityPreference }
      : {}),
    ...(studentPayload.schoolId ? { schoolId: studentPayload.schoolId } : {}),
    ...(studentPayload.schoolName ? { schoolName: studentPayload.schoolName } : {}),
    publicityPermission: studentPayload.publicityPermission || 'unknown',
    ...(studentPayload.publicityConsentEvidence
      ? { publicityConsentEvidence: studentPayload.publicityConsentEvidence }
      : {}),
    linkedAt,
    updatedAt: nowIso,
  };

  await adminSetDoc(
    `jaystarblissIdentityLinks/${buildBudsUid}`,
    identityLink as unknown as Record<string, unknown>
  );
  await adminSetDoc(`jaystarblissStudentIndex/${jaystarblissStudentId}`, {
    jaystarblissStudentId,
    buildBudsUid,
    updatedAt: nowIso,
  });

  // Sync Private Hub membership document strictly according to authoritative entitlement
  if (strictlyHasPrivateHub) {
    await adminSetDoc(
      `communityMemberships/${buildBudsUid}`,
      {
        uid: buildBudsUid,
        displayName: studentPayload.displayName || 'Builder',
        status: 'approved',
        approvedBy: 'jaystarbliss_sso',
        approvedAt: nowIso,
        schoolName: studentPayload.schoolName || '',
        updatedAt: nowIso,
      },
      { merge: true }
    );
  } else if (studentPayload.identityStatus === 'suspended_or_revoked') {
    await adminSetDoc(
      `communityMemberships/${buildBudsUid}`,
      {
        uid: buildBudsUid,
        status: 'revoked',
        updatedAt: nowIso,
      },
      { merge: true }
    );
  }

  // 5. Mint Firebase Auth Custom Token for the independent Build Buds Firebase project
  // Never pass auth tokens in URL query parameters — return in HTTPS POST JSON response body only.
  const customToken = adminMintFirebaseCustomToken(buildBudsUid, {
    ssoProvider: 'jaystarbliss',
    jaystarblissStudentId,
  });

  await recordIntegrationDiagnostic({
    category: 'sso',
    action: 'sso_exchange',
    status: 'success',
    httpStatus: 200,
    actorUid: buildBudsUid,
    message: `SSO completed for student link (status: ${identityLink.identityStatus}, privateHubAccess: ${strictlyHasPrivateHub}).`,
  });

  return res.status(200).json({
    customToken,
    returnTo,
    identityLink: {
      buildBudsUid: identityLink.buildBudsUid,
      identityStatus: identityLink.identityStatus,
      privateHubAccess: identityLink.privateHubAccess,
      schoolName: identityLink.schoolName || '',
      entitlementCheckedAt: identityLink.entitlementCheckedAt,
    },
  });
}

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

  if (!code || code.length < 8 || code.length > 512) {
    return res.status(400).json({ error: 'Missing or invalid single-use authorization code.' });
  }
  if (!state) {
    return res.status(400).json({ error: 'Missing SSO state parameter.' });
  }

  // 1. Validate signed state, expiration, and single-use nonce (replay protection)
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

  // Validate redirect URI strictly again
  const redirectCheck = validateStrictSsoRedirectUri(redirectUri);
  if (!redirectCheck.valid || !redirectCheck.normalized) {
    return res.status(400).json({ error: redirectCheck.error || 'Invalid redirect URI.' });
  }

  // Check Firestore challenge record if present (prevents multi-instance replay across serverless functions)
  try {
    const challengeSnap = await adminGetDoc(`ssoChallenges/${nonce}`);
    if (challengeSnap.exists && challengeSnap.data) {
      if (challengeSnap.data.used === true) {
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
      await adminSetDoc(
        `ssoChallenges/${nonce}`,
        { used: true, usedAt: new Date().toISOString() },
        { merge: true }
      );
    }
  } catch {
    // Non-fatal if challenge doc wasn't created; state HMAC + Jaystarbliss single-use code still enforce replay safety
  }

  // 2. Exchange single-use authorization code directly with Jaystarbliss Studios over signed HTTPS
  const exchangeResult = await exchangeJaystarblissSsoCode({
    code,
    redirectUri: redirectCheck.normalized,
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
    return res.status(exchangeResult.status === 401 || exchangeResult.status === 403 ? 401 : 502).json({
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
  // CRITICAL: SSO authentication alone NEVER grants posting permission unless `identityStatus === 'active_private_hub'`
  const strictlyHasPrivateHub =
    studentPayload.identityStatus === 'active_private_hub' &&
    studentPayload.privateHubAccess === true;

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
    entitlementCheckedAt: nowIso,
    entitlementLastUpdatedAt: studentPayload.entitlementLastUpdatedAt || nowIso,
    ...(studentPayload.displayName ? { displayName: studentPayload.displayName } : {}),
    ...(studentPayload.schoolId ? { schoolId: studentPayload.schoolId } : {}),
    ...(studentPayload.schoolName ? { schoolName: studentPayload.schoolName } : {}),
    publicityPermission: studentPayload.publicityPermission || 'unknown',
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

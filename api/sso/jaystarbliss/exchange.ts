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
  markVerifiedJaystarblissCommunication,
  recordIntegrationDiagnostic,
} from '../../_lib/jaystarblissClient.ts';
import {
  adminConsumeSsoChallengeAtomically,
  adminEnsureFirebaseAuthUser,
  adminGetDoc,
  adminLookupFirebaseAuthUserByEmail,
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

export interface ResolveBuildBudsUidResult {
  ok: boolean;
  buildBudsUid?: string;
  resolutionSource?: 'existing_index' | 'existing_verified_email' | 'derived_student_uid';
  conflictError?: string;
}

/**
 * Resolves the authoritative Build Buds UID for a verified Jaystarbliss student without creating
 * duplicate Auth or Firestore profile records:
 * 1. Check `jaystarblissStudentIndex/{studentId}` first.
 * 2. Otherwise, if Jaystarbliss provides a verified email matching an existing Build Buds Auth
 *    account (whose identity link is not bound to a different `jaystarblissStudentId`), adopt that UID.
 * 3. Otherwise derive a deterministic `jbs_<hash>` UID from the immutable `jaystarblissStudentId`.
 */
export async function resolveBuildBudsUidForSso(params: {
  jaystarblissStudentId: string;
  email?: string;
  emailVerified?: boolean;
  deps?: {
    getStudentIndex?: (studentId: string) => Promise<{ buildBudsUid?: string } | null>;
    lookupAuthUserByEmail?: (
      email: string
    ) => Promise<{ uid: string; email: string; emailVerified: boolean } | null>;
    getIdentityLink?: (uid: string) => Promise<{ jaystarblissStudentId?: string } | null>;
  };
}): Promise<ResolveBuildBudsUidResult> {
  const cleanStudentId = params.jaystarblissStudentId.trim();
  const getStudentIndex =
    params.deps?.getStudentIndex ||
    (async (studentId: string) => {
      const snap = await adminGetDoc(`jaystarblissStudentIndex/${studentId}`);
      return snap.exists && snap.data ? (snap.data as { buildBudsUid?: string }) : null;
    });

  const existingIndex = await getStudentIndex(cleanStudentId);
  if (existingIndex && typeof existingIndex.buildBudsUid === 'string' && existingIndex.buildBudsUid.trim()) {
    return {
      ok: true,
      buildBudsUid: existingIndex.buildBudsUid.trim(),
      resolutionSource: 'existing_index',
    };
  }

  const cleanEmail = typeof params.email === 'string' ? params.email.trim().toLowerCase() : '';
  if (cleanEmail && params.emailVerified !== false) {
    const lookupByEmail =
      params.deps?.lookupAuthUserByEmail || adminLookupFirebaseAuthUserByEmail;
    const existingAuthUser = await lookupByEmail(cleanEmail);
    if (existingAuthUser && existingAuthUser.uid && existingAuthUser.emailVerified) {
      const getIdentityLink =
        params.deps?.getIdentityLink ||
        (async (uid: string) => {
          const snap = await adminGetDoc(`jaystarblissIdentityLinks/${uid}`);
          return snap.exists && snap.data ? (snap.data as { jaystarblissStudentId?: string }) : null;
        });
      const existingLink = await getIdentityLink(existingAuthUser.uid);
      if (
        existingLink &&
        existingLink.jaystarblissStudentId &&
        existingLink.jaystarblissStudentId.trim() !== cleanStudentId
      ) {
        return {
          ok: false,
          conflictError:
            'This email address is already linked to a different Jaystarbliss Studios student identity.',
        };
      }
      return {
        ok: true,
        buildBudsUid: existingAuthUser.uid,
        resolutionSource: 'existing_verified_email',
      };
    }
  }

  return {
    ok: true,
    buildBudsUid: deriveStableBuildBudsUidForStudent(cleanStudentId),
    resolutionSource: 'derived_student_uid',
  };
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
  if (!cfg.ssoConfigured) {
    return res.status(503).json({
      error:
        'Jaystarbliss Studios SSO backend is not yet configured (missing JBS_INTEGRATION_API_BASE_URL, JBS_OUTBOUND_HMAC_SECRET, or JBS_SSO_STATE_SECRET).',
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

  // Atomically consume single-use Firestore SSO challenge across serverless instances (FAIL-CLOSED)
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
    if (consumeRes.status === 'not_found' || !consumeRes.challenge) {
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 400,
        message: 'Blocked unrecognized SSO challenge nonce (not found in ssoChallenges).',
      });
      return res.status(400).json({
        error: 'Invalid or unrecognized SSO sign-in session. Please start sign-in again.',
      });
    }
    const storedRedirect =
      typeof consumeRes.challenge.redirectUri === 'string'
        ? consumeRes.challenge.redirectUri
        : '';
    const storedStateHash =
      typeof consumeRes.challenge.stateSha256 === 'string'
        ? consumeRes.challenge.stateSha256
        : '';
    const incomingStateHash = crypto.createHash('sha256').update(state).digest('hex');
    if (
      (storedRedirect && storedRedirect !== redirectCheck.normalized) ||
      (storedStateHash && storedStateHash !== incomingStateHash)
    ) {
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 400,
        message: 'SSO state or redirectUri did not match persisted challenge binding.',
      });
      return res.status(400).json({
        error: 'SSO challenge binding mismatch. Please start sign-in again.',
      });
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Failed to consume SSO challenge.';
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'failed',
      httpStatus: 503,
      message: `SSO exchange aborted (fail-closed): ${errMsg}`,
    });
    return res.status(503).json({
      error: 'Unable to verify SSO sign-in challenge right now. Please try again shortly.',
    });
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

  // 3. Resolve existing Build Buds UID safely (stable index -> verified email match -> derived UID)
  const resolution = await resolveBuildBudsUidForSso({
    jaystarblissStudentId,
    email: studentPayload.email,
    emailVerified: Boolean(studentPayload.email),
  });

  if (!resolution.ok || !resolution.buildBudsUid) {
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'denied',
      httpStatus: 409,
      message: resolution.conflictError || 'SSO account linking conflict.',
    });
    return res.status(409).json({
      error:
        resolution.conflictError ||
        'Account linking conflict prevented SSO sign-in. Please contact support.',
    });
  }

  const buildBudsUid = resolution.buildBudsUid;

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

  const [existingLinkSnap, existingUserSnap] = await Promise.all([
    adminGetDoc(`jaystarblissIdentityLinks/${buildBudsUid}`),
    adminGetDoc(`users/${buildBudsUid}`),
  ]);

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
    resolutionSource: resolution.resolutionSource || 'derived_student_uid',
    updatedAt: nowIso,
  });

  // Sync authoritative profile attributes onto `users/{buildBudsUid}` without overwriting custom nickname
  const existingUserData = existingUserSnap.data || {};
  const fallbackName =
    (typeof existingUserData.displayName === 'string' && existingUserData.displayName.trim()) ||
    studentPayload.displayName ||
    'Builder';
  const userProfileUpdate: Record<string, unknown> = {
    uid: buildBudsUid,
    displayName: fallbackName,
    ...(!existingUserData.fullName && studentPayload.displayName
      ? { fullName: studentPayload.displayName }
      : {}),
    ...(studentPayload.email ? { email: studentPayload.email } : {}),
    ...(studentPayload.schoolId ? { schoolId: studentPayload.schoolId } : {}),
    ...(studentPayload.schoolName
      ? { schoolName: studentPayload.schoolName, schoolNameVerified: true }
      : {}),
    accountType: strictlyHasPrivateHub
      ? 'student'
      : existingUserData.accountType === 'student'
        ? 'public'
        : existingUserData.accountType || 'public',
    isApprovedStudent: strictlyHasPrivateHub,
    studentAccessStatus: strictlyHasPrivateHub
      ? 'approved'
      : studentPayload.identityStatus === 'suspended_or_revoked'
        ? 'suspended'
        : existingUserData.studentAccessStatus || 'not_requested',
    lastSsoAuthAt: nowIso,
    updatedAt: nowIso,
    ...(existingUserSnap.exists ? {} : { createdAt: nowIso, status: 'active', role: 'member' }),
  };
  await adminSetDoc(`users/${buildBudsUid}`, userProfileUpdate, { merge: true });

  // Sync Private Hub membership document strictly according to authoritative entitlement
  if (strictlyHasPrivateHub) {
    await adminSetDoc(
      `communityMemberships/${buildBudsUid}`,
      {
        uid: buildBudsUid,
        displayName: fallbackName,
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

  await markVerifiedJaystarblissCommunication({
    lastVerifiedStudentAuthAt: nowIso,
    ssoConfirmedAt: nowIso,
  });

  await recordIntegrationDiagnostic({
    category: 'sso',
    action: 'sso_exchange',
    status: 'success',
    httpStatus: 200,
    actorUid: buildBudsUid,
    message: `SSO completed for student link (source: ${resolution.resolutionSource}, status: ${identityLink.identityStatus}, privateHubAccess: ${strictlyHasPrivateHub}).`,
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

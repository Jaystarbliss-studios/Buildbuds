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
  recordIntegrationFailureCounter,
} from '../../_lib/jaystarblissClient.ts';
import {
  adminConsumeSsoChallengeAtomically,
  adminGetDoc,
  adminMintFirebaseCustomToken,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../../_lib/firestoreAdmin.ts';
import type { IdentityLinkLifecycleStatus, JaystarblissIdentityLink } from '../../../src/types/ecosystem.ts';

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

const NON_ACTIVE_LINK_STATUSES = new Set<string>([
  'DRAFT',
  'PENDING_JAYSTARBLISS_APPROVAL',
  'APPROVED_SYNC_PENDING',
  'REJECTED',
  'SYNC_FAILED',
  'REVOKED',
]);

export function isApprovedActiveIdentityLinkRecord(
  link: Partial<JaystarblissIdentityLink> | Record<string, unknown> | null | undefined,
  expectedStudentId?: string
): boolean {
  if (!link || typeof link !== 'object') return false;
  const studentId = String(link.jaystarblissStudentId || '').trim();
  if (!studentId) return false;
  if (expectedStudentId && studentId !== expectedStudentId.trim()) return false;

  const rawLinkStatus =
    typeof link.linkStatus === 'string' ? link.linkStatus.trim().toUpperCase() : '';
  if (rawLinkStatus && NON_ACTIVE_LINK_STATUSES.has(rawLinkStatus)) {
    return false;
  }
  if (rawLinkStatus && rawLinkStatus !== 'ACTIVE') {
    return false;
  }
  if (String(link.linkSource || '') === 'admin_manual_link') {
    return false;
  }
  if (String(link.identityStatus || '') === 'suspended_or_revoked') {
    return false;
  }
  return true;
}

export interface ResolveBuildBudsUidResult {
  ok: boolean;
  buildBudsUid?: string;
  resolutionSource?: 'approved_active_identity_link';
  code?:
    | 'IDENTITY_LINK_REQUIRED'
    | 'IDENTITY_LINK_PENDING'
    | 'IDENTITY_LINK_REVOKED'
    | 'IDENTITY_LINK_CONFLICT'
    | 'ACCOUNT_DISABLED';
  httpStatus?: number;
  conflictError?: string;
}

/**
 * Resolves the authoritative Build Buds UID for a verified Jaystarbliss SSO sign-in.
 *
 * Strict P0 security invariants:
 * - Authenticates ONLY when an approved ACTIVE 1-to-1 identity link exists across
 *   `jaystarblissStudentIndex/{studentId}` and `jaystarblissIdentityLinks/{buildBudsUid}`.
 * - Confirms both UID and Jaystarbliss Student ID match, neither link nor Build Buds user is
 *   suspended/revoked/disabled, and the mapping has not been replaced.
 * - NEVER derives `emailVerified` from email presence.
 * - NEVER silently adopts an existing Build Buds account by email.
 * - NEVER auto-creates a derived `jbs_*` shadow UID during SSO.
 */
export interface SsoLookupDeps {
  getStudentIndex?: (
    studentId: string
  ) => Promise<{ buildBudsUid?: string; linkStatus?: string } | null>;
  getIdentityLink?: (uid: string) => Promise<Record<string, unknown> | null>;
  getUserDoc?: (uid: string) => Promise<Record<string, unknown> | null>;
}

export async function resolveBuildBudsUidForSso(params: {
  jaystarblissStudentId: string;
  deps?: SsoLookupDeps;
}): Promise<ResolveBuildBudsUidResult> {
  const cleanStudentId = params.jaystarblissStudentId.trim();
  if (!cleanStudentId) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_REQUIRED',
      httpStatus: 403,
      conflictError: 'Missing Jaystarbliss Student ID.',
    };
  }

  const getStudentIndex =
    params.deps?.getStudentIndex ||
    (async (studentId: string) => {
      const snap = await adminGetDoc(`jaystarblissStudentIndex/${studentId}`);
      return snap.exists && snap.data
        ? (snap.data as { buildBudsUid?: string; linkStatus?: string })
        : null;
    });

  const getIdentityLink =
    params.deps?.getIdentityLink ||
    (async (uid: string) => {
      const snap = await adminGetDoc(`jaystarblissIdentityLinks/${uid}`);
      return snap.exists && snap.data ? snap.data : null;
    });

  const getUserDoc =
    params.deps?.getUserDoc ||
    (async (uid: string) => {
      const snap = await adminGetDoc(`users/${uid}`);
      return snap.exists && snap.data ? snap.data : null;
    });

  const existingIndex = await getStudentIndex(cleanStudentId);
  if (
    !existingIndex ||
    typeof existingIndex.buildBudsUid !== 'string' ||
    !existingIndex.buildBudsUid.trim()
  ) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_REQUIRED',
      httpStatus: 403,
      conflictError:
        'Your Jaystarbliss Studios student account is not yet linked to a Build Buds account. Sign in to Build Buds normally or ask an administrator to complete two-sided identity linking first.',
    };
  }

  const buildBudsUid = existingIndex.buildBudsUid.trim();
  const [identityLink, userDoc] = await Promise.all([
    getIdentityLink(buildBudsUid),
    getUserDoc(buildBudsUid),
  ]);

  if (!identityLink) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_CONFLICT',
      httpStatus: 409,
      conflictError:
        'Identity link record is missing or out of sync. Please ask an administrator to verify your Jaystarbliss link.',
    };
  }

  // Confirm 1-to-1 bidirectional UID <-> Student ID match (not replaced)
  if (String(identityLink.jaystarblissStudentId || '').trim() !== cleanStudentId) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_CONFLICT',
      httpStatus: 409,
      conflictError:
        'This Build Buds identity link has been replaced or does not match your Jaystarbliss Student ID.',
    };
  }

  // Check explicit lifecycle status
  const rawLinkStatus = String(identityLink.linkStatus || 'ACTIVE').toUpperCase() as
    | IdentityLinkLifecycleStatus
    | string;
  if (
    rawLinkStatus === 'DRAFT' ||
    rawLinkStatus === 'PENDING_JAYSTARBLISS_APPROVAL' ||
    rawLinkStatus === 'APPROVED_SYNC_PENDING' ||
    rawLinkStatus === 'SYNC_FAILED'
  ) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_REQUIRED',
      httpStatus: 403,
      conflictError:
        'Your Jaystarbliss Studios identity link is still awaiting approval or activation. Please wait for confirmation before using SSO.',
    };
  }

  if (
    rawLinkStatus === 'REVOKED' ||
    rawLinkStatus === 'REJECTED' ||
    String(identityLink.identityStatus || '') === 'suspended_or_revoked'
  ) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_REVOKED',
      httpStatus: 403,
      conflictError:
        'Your Jaystarbliss Studios student link is suspended, rejected, or revoked. SSO sign-in is disabled.',
    };
  }

  if (!isApprovedActiveIdentityLinkRecord(identityLink, cleanStudentId)) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_REQUIRED',
      httpStatus: 403,
      conflictError:
        'An approved active Jaystarbliss Studios identity link is required for SSO sign-in.',
    };
  }

  // Confirm Build Buds account exists and is not suspended/banned/disabled
  if (!userDoc) {
    return {
      ok: false,
      code: 'IDENTITY_LINK_CONFLICT',
      httpStatus: 409,
      conflictError:
        'Linked Build Buds account profile could not be found. Please contact an administrator.',
    };
  }

  const userStatus = String(userDoc.status || 'active').toLowerCase();
  if (userStatus === 'banned' || userStatus === 'suspended' || userStatus === 'disabled') {
    return {
      ok: false,
      code: 'ACCOUNT_DISABLED',
      httpStatus: 403,
      conflictError:
        'This Build Buds account is currently suspended or disabled and cannot sign in via SSO.',
    };
  }

  return {
    ok: true,
    buildBudsUid,
    resolutionSource: 'approved_active_identity_link',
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
  const nowIso = new Date().toISOString();

  if (!code || code.length < 8 || code.length > 512) {
    return res.status(400).json({ error: 'Missing or invalid single-use authorization code.' });
  }
  if (!state || state.length > 1024) {
    return res.status(400).json({ error: 'Missing or malformed SSO state parameter.' });
  }

  // 1. Validate full-length signed state, expiration, and single-use nonce
  const stateVerification = verifySignedSsoStateToken(state);
  if (!stateVerification.valid || !stateVerification.payload) {
    const errMsg = stateVerification.error || 'Rejected invalid or replayed SSO state.';
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'denied',
      httpStatus: 400,
      message: errMsg,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
    });
    return res.status(400).json({ error: stateVerification.error || 'Invalid SSO state.' });
  }

  const { nonce, redirectUri, returnTo } = stateVerification.payload;

  // Verify callback nonce matches signed state nonce when returned by Jaystarbliss
  if (callbackNonce && callbackNonce !== nonce) {
    const errMsg = 'SSO callback nonce did not match the signed state nonce.';
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'denied',
      httpStatus: 400,
      message: errMsg,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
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
      const errMsg = 'Blocked replayed SSO challenge nonce across serverless instance.';
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 409,
        message: errMsg,
      });
      await recordIntegrationFailureCounter({
        counterField: 'failedSsoCount',
        extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
      });
      return res.status(409).json({
        error: 'This SSO sign-in link has already been used. Please sign in again.',
      });
    }
    if (consumeRes.status === 'expired') {
      const errMsg = 'Blocked expired SSO challenge nonce.';
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 400,
        message: errMsg,
      });
      await recordIntegrationFailureCounter({
        counterField: 'failedSsoCount',
        extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
      });
      return res.status(400).json({
        error: 'This SSO sign-in link has expired. Please start sign-in again.',
      });
    }
    if (consumeRes.status === 'not_found' || !consumeRes.challenge) {
      const errMsg = 'Blocked unrecognized SSO challenge nonce (not found in ssoChallenges).';
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 400,
        message: errMsg,
      });
      await recordIntegrationFailureCounter({
        counterField: 'failedSsoCount',
        extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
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
      const errMsg = 'SSO state or redirectUri did not match persisted challenge binding.';
      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'sso_exchange',
        status: 'denied',
        httpStatus: 400,
        message: errMsg,
      });
      await recordIntegrationFailureCounter({
        counterField: 'failedSsoCount',
        extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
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
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
    });
    return res.status(503).json({
      error: 'Unable to verify SSO sign-in challenge right now. Please try again shortly.',
    });
  }

  // 2. Exchange single-use 60s code directly with Jaystarbliss Studios over V1.1 HMAC-signed HTTPS
  const exchangeResult = await exchangeJaystarblissSsoCode({
    code,
    redirectUri: redirectCheck.normalized,
    state,
    nonce,
  });

  if (!exchangeResult.ok || !exchangeResult.data || !exchangeResult.data.jaystarblissStudentId) {
    const errMsg = exchangeResult.error || 'Jaystarbliss SSO code exchange rejected.';
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'failed',
      httpStatus: exchangeResult.status,
      message: errMsg,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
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

  // Fail closed immediately if Jaystarbliss reports the student is suspended or revoked
  if (studentPayload.identityStatus === 'suspended_or_revoked') {
    const errMsg = 'Jaystarbliss Studios reports this student account is suspended or revoked.';
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'denied',
      httpStatus: 403,
      message: errMsg,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
    });
    return res.status(403).json({
      code: 'IDENTITY_LINK_REVOKED',
      error: errMsg,
    });
  }

  // 3. Resolve existing Build Buds UID strictly from an approved ACTIVE 1-to-1 identity link.
  //    NEVER silently adopt by email, NEVER derive emailVerified from email presence,
  //    NEVER auto-create a jbs_* shadow UID during SSO.
  const resolution = await resolveBuildBudsUidForSso({ jaystarblissStudentId });

  if (!resolution.ok || !resolution.buildBudsUid) {
    const outStatus = resolution.httpStatus || 403;
    const errMsg = resolution.conflictError || 'Approved Jaystarbliss identity link required.';
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'sso_exchange',
      status: 'denied',
      httpStatus: outStatus,
      message: `SSO blocked (${resolution.code || 'IDENTITY_LINK_REQUIRED'}) for ${jaystarblissStudentId}: ${errMsg}`,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: { lastSsoError: errMsg, lastSsoErrorAt: nowIso },
    });
    return res.status(outStatus).json({
      code: resolution.code || 'IDENTITY_LINK_REQUIRED',
      linkingUrl: '/student-access',
      jaystarblissStudentId,
      error: errMsg,
    });
  }

  const buildBudsUid = resolution.buildBudsUid;

  // 4. Refresh authoritative entitlement metadata on the existing approved ACTIVE link
  //    CRITICAL: SSO authentication or school affiliation alone NEVER grants Private Hub access.
  const strictlyHasPrivateHub =
    studentPayload.identityStatus === 'active_private_hub' &&
    studentPayload.privateHubAccess === true &&
    studentPayload.explicitPrivateHubGrant !== false &&
    studentPayload.schoolAffiliationOnly !== true;

  const [existingLinkSnap, existingUserSnap] = await Promise.all([
    adminGetDoc(`jaystarblissIdentityLinks/${buildBudsUid}`),
    adminGetDoc(`users/${buildBudsUid}`),
  ]);

  const existingLinkData = existingLinkSnap.data || {};
  const linkedAt =
    typeof existingLinkData.linkedAt === 'string' ? existingLinkData.linkedAt : nowIso;

  const identityLinkPatch: Record<string, unknown> = {
    buildBudsUid,
    jaystarblissStudentId,
    linkStatus: 'ACTIVE',
    verifiedAt: studentPayload.verifiedAt || String(existingLinkData.verifiedAt || nowIso),
    identityStatus: studentPayload.identityStatus || 'registered_student',
    privateHubAccess: strictlyHasPrivateHub,
    explicitPrivateHubGrant: strictlyHasPrivateHub,
    entitlementCheckedAt: nowIso,
    entitlementLastUpdatedAt: studentPayload.entitlementLastUpdatedAt || nowIso,
    lastSsoAuthAt: nowIso,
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

  await adminSetDoc(`jaystarblissIdentityLinks/${buildBudsUid}`, identityLinkPatch, {
    merge: true,
  });

  // Sync non-destructive profile metadata onto existing Build Buds user doc (preserving custom nickname & history)
  const existingUserData = existingUserSnap.data || {};
  const fallbackName =
    (typeof existingUserData.displayName === 'string' && existingUserData.displayName.trim()) ||
    studentPayload.displayName ||
    'Builder';

  await adminSetDoc(
    `users/${buildBudsUid}`,
    {
      ...(studentPayload.schoolId ? { schoolId: studentPayload.schoolId } : {}),
      ...(studentPayload.schoolName
        ? { schoolName: studentPayload.schoolName, schoolNameVerified: true }
        : {}),
      accountType: strictlyHasPrivateHub ? 'student' : 'public',
      isApprovedStudent: strictlyHasPrivateHub,
      studentAccessStatus: strictlyHasPrivateHub ? 'approved' : 'not_requested',
      lastSsoAuthAt: nowIso,
      updatedAt: nowIso,
    },
    { merge: true }
  );

  // Reflect authoritative entitlement in Private Hub membership mirror
  await adminSetDoc(
    `communityMemberships/${buildBudsUid}`,
    strictlyHasPrivateHub
      ? {
          uid: buildBudsUid,
          displayName: fallbackName,
          status: 'approved',
          approvedBy: 'jaystarbliss_sso',
          approvedAt: nowIso,
          privateHubAccess: true,
          jaystarblissStudentId,
          jaystarblissIdentityStatus: studentPayload.identityStatus,
          schoolName: studentPayload.schoolName || '',
          updatedAt: nowIso,
        }
      : {
          uid: buildBudsUid,
          status: 'revoked',
          privateHubAccess: false,
          jaystarblissStudentId,
          jaystarblissIdentityStatus: studentPayload.identityStatus || 'registered_student',
          updatedAt: nowIso,
        },
    { merge: true }
  );

  // 5. Mint Firebase Auth Custom Token for the existing mapped Build Buds UID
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
    message: `SSO completed for approved active identity link (${jaystarblissStudentId}, status: ${identityLinkPatch.identityStatus}, privateHubAccess: ${strictlyHasPrivateHub}).`,
  });

  return res.status(200).json({
    customToken,
    returnTo,
    identityLink: {
      buildBudsUid,
      linkStatus: 'ACTIVE',
      identityStatus: identityLinkPatch.identityStatus,
      privateHubAccess: strictlyHasPrivateHub,
      schoolName: studentPayload.schoolName || '',
      entitlementCheckedAt: nowIso,
    },
  });
}

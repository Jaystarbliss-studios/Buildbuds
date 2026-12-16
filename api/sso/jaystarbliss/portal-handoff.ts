import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../../_lib/firebaseAuthVerifier.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  isSecureHttpsUrl,
  sanitizePlainText,
} from '../../_lib/ecosystemSecurity.ts';
import { adminGetDoc, isFirestoreAdminConfigured } from '../../_lib/firestoreAdmin.ts';
import {
  getJaystarblissConfigState,
  initiateJaystarblissPortalHandoff,
  recordIntegrationDiagnostic,
  recordIntegrationFailureCounter,
} from '../../_lib/jaystarblissClient.ts';

function isSafePortalReturnPath(val: unknown): string {
  const s = typeof val === 'string' ? val.trim() : '';
  if (!s || !s.startsWith('/') || s.startsWith('//') || s.includes('://')) {
    return '/dashboard';
  }
  return s.slice(0, 200);
}

export function validatePortalHandoffUrl(handoffUrl: string, expectedHost: string | null): boolean {
  if (!isSecureHttpsUrl(handoffUrl, true)) return false;
  try {
    const parsed = new URL(handoffUrl);
    if (expectedHost && parsed.host.toLowerCase() !== expectedHost.toLowerCase()) {
      return false;
    }
    // Never allow Firebase tokens or HMAC secrets in query params or hash
    const lowerUrl = handoffUrl.toLowerCase();
    if (
      lowerUrl.includes('customtoken=') ||
      lowerUrl.includes('idtoken=') ||
      lowerUrl.includes('firebase_token=') ||
      lowerUrl.includes('hmac=') ||
      lowerUrl.includes('secret=')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Reverse SSO Handoff Endpoint: Build Buds -> Jaystarbliss Studios.
 * Route: POST /api/sso/jaystarbliss/portal-handoff
 *
 * Security invariants:
 * - Requires authenticated Build Buds user (Firebase ID token in Authorization header).
 * - Requires an ACTIVE, approved 1-to-1 identity link (`jaystarblissIdentityLinks/{uid}` +
 *   matching `jaystarblissStudentIndex/{studentId}`), not suspended, revoked, disabled, or replaced.
 * - Uses authenticated HTTPS V1.1 server-to-server request to mint a short-lived Jaystarbliss handoff URL.
 * - Never places Firebase ID tokens, Custom Tokens, HMAC secrets, or credentials in URLs.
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

  const rl = checkRateLimit(`sso-portal-handoff:${verifiedUser.uid}`, 15, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many SSO handoff requests. Please wait a moment.' });
  }

  const cfg = getJaystarblissConfigState();
  if (!cfg.outboundConfigured || !isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Jaystarbliss Studios SSO handoff is not configured yet.',
    });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}) as Record<
      string,
      unknown
    >;
  } catch {
    body = {};
  }

  const returnTo = isSafePortalReturnPath(body.returnTo);
  const nowIso = new Date().toISOString();

  // Verify user account is active and holds an ACTIVE approved 1-to-1 identity link
  const [userSnap, linkSnap] = await Promise.all([
    adminGetDoc(`users/${verifiedUser.uid}`),
    adminGetDoc(`jaystarblissIdentityLinks/${verifiedUser.uid}`),
  ]);

  if (!userSnap.exists || !userSnap.data) {
    return res.status(404).json({ error: 'Build Buds user profile not found.' });
  }

  const accountStatus = String(userSnap.data.status || 'active').toLowerCase();
  if (accountStatus === 'banned' || accountStatus === 'suspended' || accountStatus === 'disabled') {
    return res.status(403).json({
      error: 'Your Build Buds account is currently suspended or disabled.',
    });
  }

  if (!linkSnap.exists || !linkSnap.data) {
    return res.status(403).json({
      code: 'IDENTITY_LINK_REQUIRED',
      error:
        'Your Build Buds account is not yet linked to an official Jaystarbliss Studios student record.',
    });
  }

  const linkData = linkSnap.data;
  const studentId = sanitizePlainText(linkData.jaystarblissStudentId, 120);
  const linkStatus = String(linkData.linkStatus || 'ACTIVE');
  const identityStatus = String(linkData.identityStatus || '');

  const isApprovedActive =
    Boolean(studentId) &&
    linkStatus === 'ACTIVE' &&
    identityStatus !== 'suspended_or_revoked';

  if (!isApprovedActive) {
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'portal_handoff',
      status: 'denied',
      httpStatus: 403,
      actorUid: verifiedUser.uid,
      message: `Blocked reverse SSO handoff: linkStatus=${linkStatus}, identityStatus=${identityStatus}.`,
    });
    return res.status(403).json({
      code: linkStatus === 'REVOKED' || identityStatus === 'suspended_or_revoked'
        ? 'IDENTITY_LINK_REVOKED'
        : 'IDENTITY_LINK_REQUIRED',
      error:
        linkStatus === 'REVOKED' || identityStatus === 'suspended_or_revoked'
          ? 'Your Jaystarbliss Studios student link is suspended or revoked.'
          : 'Your Jaystarbliss Studios identity link is not yet active.',
    });
  }

  // Confirm 1-to-1 reverse index has not been replaced
  const indexSnap = await adminGetDoc(`jaystarblissStudentIndex/${studentId}`);
  if (!indexSnap.exists || String(indexSnap.data?.buildBudsUid || '') !== verifiedUser.uid) {
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: {
        lastSsoError: 'Reverse index mismatch during Build Buds -> Jaystarbliss portal handoff.',
        lastSsoErrorAt: nowIso,
      },
    });
    return res.status(409).json({
      error: 'Identity link consistency check failed. Please contact an administrator.',
    });
  }

  const idempotencyKey = `portal_handoff_${verifiedUser.uid.slice(0, 12)}_${crypto
    .randomBytes(8)
    .toString('hex')}`;

  const handoffRes = await initiateJaystarblissPortalHandoff({
    buildBudsUid: verifiedUser.uid,
    jaystarblissStudentId: studentId,
    returnTo,
    idempotencyKey,
  });

  if (!handoffRes.ok || !handoffRes.data?.handoffUrl) {
    const errMsg =
      handoffRes.error || 'Jaystarbliss Studios could not issue a portal SSO handoff right now.';
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: {
        lastSsoError: errMsg,
        lastSsoErrorAt: nowIso,
      },
    });
    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'portal_handoff',
      status: 'failed',
      httpStatus: handoffRes.status,
      actorUid: verifiedUser.uid,
      message: errMsg,
    });
    return res.status(handoffRes.status >= 400 && handoffRes.status < 600 ? handoffRes.status : 502).json({
      error: errMsg,
    });
  }

  if (!validatePortalHandoffUrl(handoffRes.data.handoffUrl, cfg.baseHost)) {
    await recordIntegrationFailureCounter({
      counterField: 'failedSsoCount',
      extraFields: {
        lastSsoError: 'Rejected invalid or unsafe portal handoff URL from Jaystarbliss.',
        lastSsoErrorAt: nowIso,
      },
    });
    return res.status(502).json({
      error: 'Received an invalid handoff URL from Jaystarbliss Studios.',
    });
  }

  await recordIntegrationDiagnostic({
    category: 'sso',
    action: 'portal_handoff',
    status: 'success',
    httpStatus: 200,
    actorUid: verifiedUser.uid,
    message: `Issued reverse SSO handoff to Jaystarbliss Studios portal for linked student ${studentId}.`,
  });

  return res.status(200).json({
    handoffUrl: handoffRes.data.handoffUrl,
    ...(handoffRes.data.expiresAt ? { expiresAt: handoffRes.data.expiresAt } : {}),
  });
}

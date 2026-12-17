import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  sanitizePlainText,
} from '../_lib/ecosystemSecurity.ts';
import {
  adminGetDoc,
  adminQueryCollectionEquals,
  adminRevokeIdentityLinkAtomically,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import {
  maskEmailAddress,
  recordIntegrationDiagnostic,
  recordIntegrationFailureCounter,
  submitIdentityLinkRequestToJaystarbliss,
  submitIdentityUnlinkRequestToJaystarbliss,
} from '../_lib/jaystarblissClient.ts';
import type {
  IdentityLinkLifecycleStatus,
  JaystarblissIdentityLinkRequest,
} from '../../src/types/ecosystem.ts';

function isSafeDocId(val: string): boolean {
  return /^[a-zA-Z0-9._-]{2,128}$/.test(val);
}

function buildLinkRequestId(
  requestType: 'link' | 'unlink',
  buildBudsUid: string,
  jaystarblissStudentId: string
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${requestType}:${buildBudsUid}:${jaystarblissStudentId}:${Date.now()}`)
    .digest('hex')
    .slice(0, 16);
  return `ilr_${requestType}_${hash}`;
}

export function buildDeterministicLinkIdempotencyKey(params: {
  requestType: 'link' | 'unlink';
  buildBudsUid: string;
  jaystarblissStudentId: string;
  requestId: string;
}): string {
  return `bb_${params.requestType}_${params.requestId}_${params.buildBudsUid.slice(0, 12)}_${params.jaystarblissStudentId.slice(0, 24)}`;
}

/**
 * Authoritative Two-Sided Student Identity Linking Endpoint (P0 Hardened).
 * Route: POST /api/admin/link-student-identity
 *
 * Security invariants:
 * - NO manual fallback, NO local Private Hub entitlement override, NO direct activation on admin entry.
 * - Build Buds Super Admin submits an identity-link (or revocation/unlink) request with status
 *   `PENDING_JAYSTARBLISS_APPROVAL` to Jaystarbliss Studios.
 * - Active `jaystarblissIdentityLinks/{uid}` and `jaystarblissStudentIndex/{studentId}` mappings are
 *   activated ONLY via signed, idempotent Jaystarbliss approval webhook (`identity_link.approved`) in a
 *   single Firestore transaction.
 * - Build Buds Super Admin can NEVER override a Jaystarbliss rejection, suspension, or revocation,
 *   and can NEVER directly delete an active mapping to bypass Jaystarbliss authority.
 * - Preserves the student's existing Build Buds UID, projects, posts, messages, and history.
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
  if (!verifiedUser || !verifiedUser.isAdmin) {
    return res.status(403).json({
      error: 'Only authorized Build Buds Super Admins can manage student identity link requests.',
    });
  }

  const rl = checkRateLimit(`admin-link-student:${verifiedUser.uid}`, 30, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many requests. Please wait a moment.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error:
        'Server Firestore Admin credentials (FB_ADMIN_SERVICE_ACCOUNT_JSON) must be configured to manage student identity links.',
    });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}) as Record<
      string,
      unknown
    >;
  } catch {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }

  // Reject any attempt to pass removed manual override flags
  if (body.allowManualFallback === true || body.grantPrivateHubAccess === true) {
    return res.status(400).json({
      error:
        'Manual entitlement overrides and local fallback linking have been removed. Official student links and Private Hub access are strictly authorized by Jaystarbliss Studios.',
    });
  }

  const rawAction = sanitizePlainText(body.action || 'request_link', 32).toLowerCase();
  const action =
    rawAction === 'link'
      ? 'request_link'
      : rawAction === 'unlink'
        ? 'request_unlink'
        : rawAction;

  if (action !== 'request_link' && action !== 'request_unlink' && action !== 'retry_sync') {
    return res.status(400).json({
      error: 'action must be "request_link", "request_unlink", or "retry_sync".',
    });
  }

  const nowIso = new Date().toISOString();

  // =========================================================================
  // ACTION: RETRY_SYNC (idempotent retry of a SYNC_FAILED or pending request)
  // =========================================================================
  if (action === 'retry_sync') {
    const requestId = sanitizePlainText(body.requestId, 128);
    if (!requestId || !isSafeDocId(requestId)) {
      return res.status(400).json({ error: 'Valid requestId is required for retry_sync.' });
    }

    const reqSnap = await adminGetDoc(`jaystarblissIdentityLinkRequests/${requestId}`);
    if (!reqSnap.exists || !reqSnap.data) {
      return res.status(404).json({ error: 'Identity link request not found.' });
    }

    const existingReq = reqSnap.data as unknown as JaystarblissIdentityLinkRequest;
    if (
      existingReq.status === 'ACTIVE' ||
      existingReq.status === 'REJECTED' ||
      existingReq.status === 'REVOKED'
    ) {
      return res.status(409).json({
        error: `Cannot retry request in terminal status "${existingReq.status}".`,
        request: existingReq,
      });
    }

    const nextRetryCount = (Number(existingReq.retryCount) || 0) + 1;

    if (existingReq.requestType === 'unlink') {
      const apiRes = await submitIdentityUnlinkRequestToJaystarbliss({
        payload: {
          requestId: existingReq.id,
          idempotencyKey: existingReq.idempotencyKey,
          buildBudsUid: existingReq.buildBudsUid,
          jaystarblissStudentId: existingReq.jaystarblissStudentId,
          reason: existingReq.adminNote || 'Build Buds admin requested unlink',
          requestedByAdminUid: existingReq.requestedByAdminUid,
          requestedByAdminEmail: existingReq.requestedByAdminEmail,
          requestedByAdminName: verifiedUser.displayName || 'Build Buds Administrator',
        },
      });

      if (!apiRes.ok) {
        const failedReq: JaystarblissIdentityLinkRequest = {
          ...existingReq,
          status: 'SYNC_FAILED',
          syncError: sanitizePlainText(apiRes.error || 'Jaystarbliss revoke sync failed.', 300),
          retryCount: nextRetryCount,
          updatedAt: nowIso,
        };
        await adminSetDoc(
          `jaystarblissIdentityLinkRequests/${existingReq.id}`,
          failedReq as unknown as Record<string, unknown>
        );
        await recordIntegrationFailureCounter({
          counterField: 'failedIdentitySyncCount',
          extraFields: {
            lastIdentitySyncError: failedReq.syncError,
            lastIdentitySyncErrorAt: nowIso,
          },
        });
        return res.status(apiRes.status >= 400 && apiRes.status < 600 ? apiRes.status : 502).json({
          error: failedReq.syncError,
          request: failedReq,
        });
      }

      if (apiRes.data?.status === 'REVOKED') {
        await adminRevokeIdentityLinkAtomically({
          buildBudsUid: existingReq.buildBudsUid,
          jaystarblissStudentId: existingReq.jaystarblissStudentId,
          reason: existingReq.adminNote || 'Revoked by Jaystarbliss Studios upon admin request',
          nowIso,
          requestId: existingReq.id,
        });
        const updatedReq: JaystarblissIdentityLinkRequest = {
          ...existingReq,
          status: 'REVOKED',
          externalRequestId: apiRes.data.externalRequestId || existingReq.externalRequestId,
          syncError: '',
          retryCount: nextRetryCount,
          revokedAt: nowIso,
          decidedAt: nowIso,
          updatedAt: nowIso,
        };
        return res.status(200).json({
          ok: true,
          request: updatedReq,
          message: 'Jaystarbliss Studios confirmed identity link revocation.',
        });
      }

      const pendingReq: JaystarblissIdentityLinkRequest = {
        ...existingReq,
        status: 'PENDING_JAYSTARBLISS_APPROVAL',
        externalRequestId: apiRes.data?.externalRequestId || existingReq.externalRequestId,
        syncError: '',
        retryCount: nextRetryCount,
        updatedAt: nowIso,
      };
      await adminSetDoc(
        `jaystarblissIdentityLinkRequests/${existingReq.id}`,
        pendingReq as unknown as Record<string, unknown>
      );
      return res.status(200).json({
        ok: true,
        request: pendingReq,
        message: 'Revocation request re-synced and is awaiting Jaystarbliss Studios approval.',
      });
    }

    // Retry link request submission
    const apiRes = await submitIdentityLinkRequestToJaystarbliss({
      payload: {
        requestId: existingReq.id,
        idempotencyKey: existingReq.idempotencyKey,
        buildBudsUid: existingReq.buildBudsUid,
        buildBudsDisplayName: existingReq.buildBudsDisplayName,
        buildBudsEmailMasked: existingReq.buildBudsEmailMasked,
        jaystarblissStudentId: existingReq.jaystarblissStudentId,
        schoolId: existingReq.jaystarblissSchoolId,
        schoolName: existingReq.jaystarblissSchoolName,
        requestedByAdminUid: existingReq.requestedByAdminUid,
        requestedByAdminEmail: existingReq.requestedByAdminEmail,
         requestedByAdminName: verifiedUser.displayName || 'Build Buds Administrator',
        adminNote: existingReq.adminNote,
      },
    });

    if (!apiRes.ok) {
      const nextStatus: IdentityLinkLifecycleStatus =
        apiRes.status === 403 || apiRes.status === 422 ? 'REJECTED' : 'SYNC_FAILED';
      const updatedReq: JaystarblissIdentityLinkRequest = {
        ...existingReq,
        status: nextStatus,
        syncError: nextStatus === 'SYNC_FAILED' ? sanitizePlainText(apiRes.error, 300) : '',
        decisionReason:
          nextStatus === 'REJECTED'
            ? sanitizePlainText(apiRes.error || 'Rejected by Jaystarbliss Studios.', 300)
            : existingReq.decisionReason,
        retryCount: nextRetryCount,
        updatedAt: nowIso,
      };
      await adminSetDoc(
        `jaystarblissIdentityLinkRequests/${existingReq.id}`,
        updatedReq as unknown as Record<string, unknown>
      );
      await recordIntegrationFailureCounter({
        counterField: 'failedIdentitySyncCount',
        extraFields: {
          lastIdentitySyncError: sanitizePlainText(apiRes.error, 300),
          lastIdentitySyncErrorAt: nowIso,
        },
      });
      return res.status(apiRes.status >= 400 && apiRes.status < 600 ? apiRes.status : 502).json({
        error: apiRes.error || 'Retry failed.',
        request: updatedReq,
      });
    }

    const syncedStatus: IdentityLinkLifecycleStatus =
      apiRes.data?.status === 'REJECTED'
        ? 'REJECTED'
        : apiRes.data?.status === 'APPROVED_SYNC_PENDING'
          ? 'APPROVED_SYNC_PENDING'
          : 'PENDING_JAYSTARBLISS_APPROVAL';

    const updatedReq: JaystarblissIdentityLinkRequest = {
      ...existingReq,
      status: syncedStatus,
      externalRequestId: apiRes.data?.externalRequestId || existingReq.externalRequestId,
      syncError: '',
      retryCount: nextRetryCount,
      updatedAt: nowIso,
    };
    await adminSetDoc(
      `jaystarblissIdentityLinkRequests/${existingReq.id}`,
      updatedReq as unknown as Record<string, unknown>
    );
    return res.status(200).json({
      ok: true,
      request: updatedReq,
      message:
        'Identity link request re-synced with Jaystarbliss Studios and is awaiting Super Admin approval.',
    });
  }

  // Validate target Build Buds UID
  const buildBudsUid = sanitizePlainText(body.buildBudsUid, 128);
  if (!buildBudsUid || !isSafeDocId(buildBudsUid)) {
    return res.status(400).json({ error: 'A valid buildBudsUid is required.' });
  }

  const [userSnap, existingLinkSnap] = await Promise.all([
    adminGetDoc(`users/${buildBudsUid}`),
    adminGetDoc(`jaystarblissIdentityLinks/${buildBudsUid}`),
  ]);

  if (!userSnap.exists || !userSnap.data) {
    return res.status(404).json({ error: 'Build Buds account not found.' });
  }

  const userProfile = userSnap.data;
  const existingLink = existingLinkSnap.exists ? existingLinkSnap.data : null;
  const existingLinkStatus = String(existingLink?.linkStatus || (existingLink ? 'ACTIVE' : ''));
  const hasActiveExistingLink = Boolean(
    existingLink &&
      existingLink.jaystarblissStudentId &&
      existingLinkStatus !== 'REVOKED' &&
      existingLinkStatus !== 'REJECTED'
  );

  // =========================================================================
  // ACTION: REQUEST_UNLINK (authoritative revocation request to Jaystarbliss)
  // =========================================================================
  if (action === 'request_unlink') {
    if (!hasActiveExistingLink || !existingLink) {
      return res.status(404).json({
        error: 'This Build Buds account does not have an active Jaystarbliss Studios link to revoke.',
      });
    }

    const studentId = String(existingLink.jaystarblissStudentId);
    const reason = sanitizePlainText(
      body.adminNote || body.reason || 'Requested unlink by Build Buds Super Admin',
      300
    );

    const requestId = buildLinkRequestId('unlink', buildBudsUid, studentId);
    const idempotencyKey = buildDeterministicLinkIdempotencyKey({
      requestType: 'unlink',
      buildBudsUid,
      jaystarblissStudentId: studentId,
      requestId,
    });

    const baseRequest: JaystarblissIdentityLinkRequest = {
      id: requestId,
      idempotencyKey,
      requestType: 'unlink',
      status: 'PENDING_JAYSTARBLISS_APPROVAL',
      buildBudsUid,
      buildBudsDisplayName: String(userProfile.displayName || 'Builder'),
      jaystarblissStudentId: studentId,
      jaystarblissSchoolId: String(existingLink.schoolId || ''),
      jaystarblissSchoolName: String(existingLink.schoolName || ''),
      requestedByAdminUid: verifiedUser.uid,
      requestedByAdminEmail: verifiedUser.email,
      adminNote: reason,
      retryCount: 0,
      requestedAt: nowIso,
      updatedAt: nowIso,
    };

    await adminSetDoc(
      `jaystarblissIdentityLinkRequests/${requestId}`,
      baseRequest as unknown as Record<string, unknown>
    );

    const apiRes = await submitIdentityUnlinkRequestToJaystarbliss({
      payload: {
        requestId,
        idempotencyKey,
        buildBudsUid,
        jaystarblissStudentId: studentId,
        reason,
        requestedByAdminUid: verifiedUser.uid,
        requestedByAdminEmail: verifiedUser.email,
        requestedByAdminName: verifiedUser.displayName || 'Build Buds Administrator',
      },
    });

    if (!apiRes.ok) {
      const failedRequest: JaystarblissIdentityLinkRequest = {
        ...baseRequest,
        status: 'SYNC_FAILED',
        syncError: sanitizePlainText(
          apiRes.error || 'Could not deliver unlink request to Jaystarbliss Studios.',
          300
        ),
        updatedAt: nowIso,
      };
      await adminSetDoc(
        `jaystarblissIdentityLinkRequests/${requestId}`,
        failedRequest as unknown as Record<string, unknown>
      );
      await recordIntegrationFailureCounter({
        counterField: 'failedIdentitySyncCount',
        extraFields: {
          lastIdentitySyncError: failedRequest.syncError,
          lastIdentitySyncErrorAt: nowIso,
        },
      });
      await recordIntegrationDiagnostic({
        category: 'identity_link',
        action: 'request_unlink_student',
        status: apiRes.notConfigured ? 'not_configured' : 'failed',
        httpStatus: apiRes.status,
        actorUid: verifiedUser.uid,
        correlationId: requestId,
        message: `Unlink request for ${buildBudsUid} (${studentId}) could not reach Jaystarbliss Studios: ${failedRequest.syncError}`,
      });
      return res.status(apiRes.status >= 400 && apiRes.status < 600 ? apiRes.status : 502).json({
        error:
          failedRequest.syncError ||
          'Unlink request could not reach Jaystarbliss Studios. Active mapping was preserved; retry once connection is restored.',
        request: failedRequest,
      });
    }

    if (apiRes.data?.status === 'REVOKED') {
      await adminRevokeIdentityLinkAtomically({
        buildBudsUid,
        jaystarblissStudentId: studentId,
        reason,
        nowIso,
        requestId,
      });
      const revokedRequest: JaystarblissIdentityLinkRequest = {
        ...baseRequest,
        status: 'REVOKED',
        externalRequestId: apiRes.data.externalRequestId,
        revokedAt: nowIso,
        decidedAt: nowIso,
        updatedAt: nowIso,
      };
      await recordIntegrationDiagnostic({
        category: 'identity_link',
        action: 'request_unlink_student',
        status: 'success',
        httpStatus: 200,
        actorUid: verifiedUser.uid,
        correlationId: requestId,
        message: `Jaystarbliss Studios confirmed revocation of link between ${buildBudsUid} and ${studentId}.`,
      });
      return res.status(200).json({
        ok: true,
        revoked: true,
        request: revokedRequest,
        message:
          'Jaystarbliss Studios confirmed the unlink/revocation request. Audit history has been retained.',
      });
    }

    const pendingUnlink: JaystarblissIdentityLinkRequest = {
      ...baseRequest,
      status: 'PENDING_JAYSTARBLISS_APPROVAL',
      externalRequestId: apiRes.data?.externalRequestId,
      updatedAt: nowIso,
    };
    await adminSetDoc(
      `jaystarblissIdentityLinkRequests/${requestId}`,
      pendingUnlink as unknown as Record<string, unknown>
    );

    await adminSetDoc(`adminAuditLogs/jbs_unlink_req_${requestId}`, {
      action: 'request_jaystarbliss_identity_unlink',
      targetUid: buildBudsUid,
      targetName: String(userProfile.displayName || 'Builder'),
      targetEmail: '',
      adminUid: verifiedUser.uid,
      adminEmail: verifiedUser.email,
      reason: `Submitted authoritative unlink request ${requestId} to Jaystarbliss for ${studentId}: ${reason}`,
      verifiedAgainstOfficialRecords: true,
      createdAt: nowIso,
    });

    await recordIntegrationDiagnostic({
      category: 'identity_link',
      action: 'request_unlink_student',
      status: 'success',
      httpStatus: 202,
      actorUid: verifiedUser.uid,
      correlationId: requestId,
      message: `Submitted authoritative unlink request ${requestId} for ${buildBudsUid} (${studentId}) awaiting Jaystarbliss Studios confirmation.`,
    });

    return res.status(202).json({
      ok: true,
      revoked: false,
      request: pendingUnlink,
      message:
        'Unlink request submitted to Jaystarbliss Studios. The active link will be revoked once Jaystarbliss confirms via signed webhook.',
    });
  }

  // =========================================================================
  // ACTION: REQUEST_LINK (Two-sided request awaiting Jaystarbliss Super Admin)
  // =========================================================================
  const jaystarblissStudentId = sanitizePlainText(body.jaystarblissStudentId, 120);
  if (!jaystarblissStudentId || !isSafeDocId(jaystarblissStudentId)) {
    return res.status(400).json({
      error:
        'A valid official jaystarblissStudentId (letters, numbers, ".", "_", "-") is required.',
    });
  }

  // Never allow overriding a revoked/suspended student identity link locally
  if (
    existingLink &&
    existingLink.identityStatus === 'suspended_or_revoked' &&
    String(existingLink.jaystarblissStudentId || '') === jaystarblissStudentId &&
    existingLinkStatus !== 'REVOKED'
  ) {
    return res.status(403).json({
      error:
        'This student account is suspended or revoked by Jaystarbliss Studios. Reinstatement must originate from Jaystarbliss Studios.',
    });
  }

  // Enforce 1-to-1 invariant on Build Buds account side
  if (
    hasActiveExistingLink &&
    existingLink &&
    String(existingLink.jaystarblissStudentId) !== jaystarblissStudentId
  ) {
    return res.status(409).json({
      error: `This Build Buds account is already actively linked to Jaystarbliss Student ID "${existingLink.jaystarblissStudentId}". Submit an unlink request first before linking a different student.`,
    });
  }

  if (
    hasActiveExistingLink &&
    existingLink &&
    String(existingLink.jaystarblissStudentId) === jaystarblissStudentId
  ) {
    return res.status(409).json({
      error: `This Build Buds account is already actively linked to Jaystarbliss Student ID "${jaystarblissStudentId}".`,
    });
  }

  // Enforce 1-to-1 invariant on Jaystarbliss Student ID side
  const studentIndexSnap = await adminGetDoc(`jaystarblissStudentIndex/${jaystarblissStudentId}`);
  if (
    studentIndexSnap.exists &&
    studentIndexSnap.data?.buildBudsUid &&
    String(studentIndexSnap.data.buildBudsUid) !== buildBudsUid
  ) {
    return res.status(409).json({
      error: `Jaystarbliss Student ID "${jaystarblissStudentId}" is already linked to another Build Buds account.`,
    });
  }

  // Check for existing pending link request for either the Build Buds UID or Jaystarbliss Student ID
  const [pendingByUid, pendingByStudent] = await Promise.all([
    adminQueryCollectionEquals('jaystarblissIdentityLinkRequests', 'buildBudsUid', buildBudsUid, 20),
    adminQueryCollectionEquals(
      'jaystarblissIdentityLinkRequests',
      'jaystarblissStudentId',
      jaystarblissStudentId,
      20
    ),
  ]);

  const activePendingStatuses = new Set(['PENDING_JAYSTARBLISS_APPROVAL', 'APPROVED_SYNC_PENDING']);
  const conflictingPendingUid = pendingByUid.find(
    (r) =>
      r.data.requestType === 'link' &&
      activePendingStatuses.has(String(r.data.status || '')) &&
      String(r.data.jaystarblissStudentId || '') !== jaystarblissStudentId
  );
  if (conflictingPendingUid) {
    return res.status(409).json({
      error: `This Build Buds account already has a pending identity-link request (${conflictingPendingUid.id}) for Student ID "${conflictingPendingUid.data.jaystarblissStudentId}".`,
    });
  }

  const conflictingPendingStudent = pendingByStudent.find(
    (r) =>
      r.data.requestType === 'link' &&
      activePendingStatuses.has(String(r.data.status || '')) &&
      String(r.data.buildBudsUid || '') !== buildBudsUid
  );
  if (conflictingPendingStudent) {
    return res.status(409).json({
      error: `Jaystarbliss Student ID "${jaystarblissStudentId}" already has a pending link request (${conflictingPendingStudent.id}) for another Build Buds account.`,
    });
  }

  // Idempotent return if an identical pending link request already exists
  const existingIdenticalPending = pendingByUid.find(
    (r) =>
      r.data.requestType === 'link' &&
      activePendingStatuses.has(String(r.data.status || '')) &&
      String(r.data.jaystarblissStudentId || '') === jaystarblissStudentId
  );
  if (existingIdenticalPending) {
    return res.status(200).json({
      ok: true,
      duplicate: true,
      request: existingIdenticalPending.data,
      message:
        'An identical identity-link request is already pending Jaystarbliss Studios Super Admin approval.',
    });
  }

  const jaystarblissStudentName = sanitizePlainText(body.jaystarblissStudentName, 120);
  const jaystarblissSchoolId = sanitizePlainText(body.schoolId, 120);
  const jaystarblissSchoolName = sanitizePlainText(body.schoolName, 140);
  const jaystarblissEmailMasked = sanitizePlainText(body.jaystarblissEmailMasked, 120);
  const adminNote = sanitizePlainText(body.adminNote, 300);

  const requestId = buildLinkRequestId('link', buildBudsUid, jaystarblissStudentId);
  const idempotencyKey = buildDeterministicLinkIdempotencyKey({
    requestType: 'link',
    buildBudsUid,
    jaystarblissStudentId,
    requestId,
  });

  const buildBudsEmailMasked = maskEmailAddress(
    typeof userProfile.email === 'string' ? userProfile.email : ''
  );

  // Step 1: Persist durable request starting in PENDING_JAYSTARBLISS_APPROVAL (never ACTIVE locally!)
  const linkRequest: JaystarblissIdentityLinkRequest = {
    id: requestId,
    idempotencyKey,
    requestType: 'link',
    status: 'PENDING_JAYSTARBLISS_APPROVAL',
    buildBudsUid,
    buildBudsDisplayName: String(userProfile.displayName || 'Builder'),
    ...(buildBudsEmailMasked ? { buildBudsEmailMasked } : {}),
    jaystarblissStudentId,
    ...(jaystarblissStudentName ? { jaystarblissStudentName } : {}),
    ...(jaystarblissSchoolId ? { jaystarblissSchoolId } : {}),
    ...(jaystarblissSchoolName ? { jaystarblissSchoolName } : {}),
    ...(jaystarblissEmailMasked ? { jaystarblissEmailMasked } : {}),
    requestedByAdminUid: verifiedUser.uid,
    requestedByAdminEmail: verifiedUser.email,
    ...(adminNote ? { adminNote } : {}),
    retryCount: 0,
    requestedAt: nowIso,
    updatedAt: nowIso,
  };

  await adminSetDoc(
    `jaystarblissIdentityLinkRequests/${requestId}`,
    linkRequest as unknown as Record<string, unknown>
  );

  // Step 2: Send authenticated HTTPS request to Jaystarbliss Studios for Super Admin review
  const apiRes = await submitIdentityLinkRequestToJaystarbliss({
    payload: {
      requestId,
      idempotencyKey,
      buildBudsUid,
      buildBudsDisplayName: linkRequest.buildBudsDisplayName,
      buildBudsEmailMasked: linkRequest.buildBudsEmailMasked,
      jaystarblissStudentId,
      schoolId: jaystarblissSchoolId || undefined,
      schoolName: jaystarblissSchoolName || undefined,
      requestedByAdminUid: verifiedUser.uid,
      requestedByAdminEmail: verifiedUser.email,
       requestedByAdminName: verifiedUser.displayName || 'Build Buds Administrator',
      adminNote: adminNote || undefined,
    },
  });

  if (!apiRes.ok) {
    const isHardRejection = apiRes.status === 403 || apiRes.status === 409 || apiRes.status === 422;
    const failedStatus: IdentityLinkLifecycleStatus = isHardRejection ? 'REJECTED' : 'SYNC_FAILED';
    const safeError = sanitizePlainText(
      apiRes.error || 'Could not deliver identity-link request to Jaystarbliss Studios.',
      300
    );

    const updatedReq: JaystarblissIdentityLinkRequest = {
      ...linkRequest,
      status: failedStatus,
      ...(isHardRejection
        ? { decisionReason: safeError, decidedAt: nowIso }
        : { syncError: safeError }),
      updatedAt: nowIso,
    };

    await adminSetDoc(
      `jaystarblissIdentityLinkRequests/${requestId}`,
      updatedReq as unknown as Record<string, unknown>
    );

    await recordIntegrationFailureCounter({
      counterField: 'failedIdentitySyncCount',
      extraFields: {
        lastIdentitySyncError: safeError,
        lastIdentitySyncErrorAt: nowIso,
      },
    });

    await recordIntegrationDiagnostic({
      category: 'identity_link',
      action: 'submit_identity_link_request',
      status: apiRes.notConfigured ? 'not_configured' : isHardRejection ? 'denied' : 'failed',
      httpStatus: apiRes.status,
      retryCount: apiRes.retriesUsed,
      actorUid: verifiedUser.uid,
      correlationId: requestId,
      message: `Identity link request ${requestId} (${buildBudsUid} -> ${jaystarblissStudentId}) ended in ${failedStatus}: ${safeError}`,
    });

    return res.status(apiRes.status >= 400 && apiRes.status < 600 ? apiRes.status : 502).json({
      error: isHardRejection
        ? `Jaystarbliss Studios rejected the identity-link request: ${safeError}`
        : `Identity-link request saved as SYNC_FAILED and NOT activated locally. Retry once Jaystarbliss is reachable. (${safeError})`,
      request: updatedReq,
    });
  }

  const confirmedStatus: IdentityLinkLifecycleStatus =
    apiRes.data?.status === 'REJECTED'
      ? 'REJECTED'
      : apiRes.data?.status === 'APPROVED_SYNC_PENDING'
        ? 'APPROVED_SYNC_PENDING'
        : 'PENDING_JAYSTARBLISS_APPROVAL';

  const finalizedReq: JaystarblissIdentityLinkRequest = {
    ...linkRequest,
    status: confirmedStatus,
    ...(apiRes.data?.externalRequestId ? { externalRequestId: apiRes.data.externalRequestId } : {}),
    ...(confirmedStatus === 'REJECTED'
      ? {
          decisionReason: sanitizePlainText(
            apiRes.data?.message || 'Rejected by Jaystarbliss Studios.',
            300
          ),
          decidedAt: nowIso,
        }
      : {}),
    updatedAt: nowIso,
  };

  await adminSetDoc(
    `jaystarblissIdentityLinkRequests/${requestId}`,
    finalizedReq as unknown as Record<string, unknown>
  );

  await adminSetDoc(`adminAuditLogs/jbs_link_req_${requestId}`, {
    action: 'submit_jaystarbliss_identity_link_request',
    targetUid: buildBudsUid,
    targetName: String(userProfile.displayName || 'Builder'),
    targetEmail: '',
    adminUid: verifiedUser.uid,
    adminEmail: verifiedUser.email,
    reason: `Submitted identity link request ${requestId} for Jaystarbliss Student ID "${jaystarblissStudentId}" (${confirmedStatus}).${
      adminNote ? ` Note: ${adminNote}` : ''
    }`,
    verifiedAgainstOfficialRecords: true,
    createdAt: nowIso,
  });

  await recordIntegrationDiagnostic({
    category: 'identity_link',
    action: 'submit_identity_link_request',
    status: confirmedStatus === 'REJECTED' ? 'denied' : 'success',
    httpStatus: confirmedStatus === 'REJECTED' ? 403 : 202,
    actorUid: verifiedUser.uid,
    correlationId: requestId,
    message: `Submitted identity link request ${requestId} for ${buildBudsUid} -> ${jaystarblissStudentId} (${confirmedStatus}).`,
  });

  if (confirmedStatus === 'REJECTED') {
    return res.status(403).json({
      error: finalizedReq.decisionReason || 'Jaystarbliss Studios rejected this identity link request.',
      request: finalizedReq,
    });
  }

  return res.status(202).json({
    ok: true,
    request: finalizedReq,
    message: `Identity-link request submitted to Jaystarbliss Studios for ${userProfile.displayName || 'student'} (${jaystarblissStudentId}). The link will activate automatically once a Jaystarbliss Super Admin approves it.`,
  });
}

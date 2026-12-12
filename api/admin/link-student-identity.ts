import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
} from '../_lib/ecosystemSecurity.ts';
import {
  adminDeleteDoc,
  adminGetDoc,
  adminSetDoc,
  buildAutoFirestoreId,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import {
  authorizeStudentPostWithJaystarbliss,
  getJaystarblissConfigState,
  recordIntegrationDiagnostic,
} from '../_lib/jaystarblissClient.ts';
import type {
  JaystarblissIdentityLink,
  PublicityAttributionPreference,
  PublicityConsentEvidence,
  PublicityPermissionStatus,
  StudentEntitlementState,
} from '../../src/types/ecosystem.ts';

const SAFE_DOC_ID_RE = /^[a-zA-Z0-9._:@-]{2,128}$/;

export interface AdminLinkStudentRequest {
  action?: 'link' | 'unlink';
  targetUid?: string;
  jaystarblissStudentId?: string;
  schoolId?: string;
  schoolName?: string;
  grantPrivateHubAccess?: boolean;
  verifyWithJaystarbliss?: boolean;
  allowManualFallback?: boolean;
  replaceExistingLink?: boolean;
  revokePrivateHubAccess?: boolean;
  adminNote?: string;
}

export interface ValidatedAdminLinkInput {
  action: 'link' | 'unlink';
  targetUid: string;
  jaystarblissStudentId: string;
  schoolId: string;
  schoolName: string;
  grantPrivateHubAccess: boolean;
  verifyWithJaystarbliss: boolean;
  allowManualFallback: boolean;
  replaceExistingLink: boolean;
  revokePrivateHubAccess: boolean;
  adminNote: string;
}

/**
 * Strictly validates and normalizes incoming admin student-link requests.
 * Rejects path-traversal characters, overly long strings, or malformed IDs.
 */
export function validateAdminStudentLinkRequest(
  raw: unknown
): { valid: true; input: ValidatedAdminLinkInput } | { valid: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, error: 'Request body must be a JSON object.' };
  }

  const body = raw as AdminLinkStudentRequest;
  const actionRaw = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'link';
  if (actionRaw !== 'link' && actionRaw !== 'unlink') {
    return { valid: false, error: 'Invalid action. Use "link" or "unlink".' };
  }
  const action: 'link' | 'unlink' = actionRaw;

  const targetUid = typeof body.targetUid === 'string' ? body.targetUid.trim() : '';
  if (!targetUid || !SAFE_DOC_ID_RE.test(targetUid) || targetUid === '.' || targetUid === '..') {
    return {
      valid: false,
      error: 'A valid Build Buds user UID (2–128 safe characters) is required.',
    };
  }

  const jaystarblissStudentId =
    typeof body.jaystarblissStudentId === 'string' ? body.jaystarblissStudentId.trim() : '';
  if (action === 'link') {
    if (
      !jaystarblissStudentId ||
      !SAFE_DOC_ID_RE.test(jaystarblissStudentId) ||
      jaystarblissStudentId === '.' ||
      jaystarblissStudentId === '..'
    ) {
      return {
        valid: false,
        error:
          'A valid official Jaystarbliss Studios Student ID (2–128 characters: letters, numbers, -, _, ., :, @) is required.',
      };
    }
  }

  const schoolId = typeof body.schoolId === 'string' ? body.schoolId.trim().slice(0, 128) : '';
  const schoolName =
    typeof body.schoolName === 'string'
      ? body.schoolName.trim().replace(/\s+/g, ' ').slice(0, 160)
      : '';
  const adminNote =
    typeof body.adminNote === 'string'
      ? body.adminNote.trim().replace(/\s+/g, ' ').slice(0, 300)
      : '';

  return {
    valid: true,
    input: {
      action,
      targetUid,
      jaystarblissStudentId,
      schoolId,
      schoolName,
      grantPrivateHubAccess: body.grantPrivateHubAccess !== false,
      verifyWithJaystarbliss: body.verifyWithJaystarbliss !== false,
      allowManualFallback: body.allowManualFallback !== false,
      replaceExistingLink: body.replaceExistingLink === true,
      revokePrivateHubAccess: body.revokePrivateHubAccess === true,
      adminNote,
    },
  };
}

/**
 * Evaluates 1-to-1 identity link conflict rules before mutating Firestore.
 */
export function evaluateIdentityLinkConflict(params: {
  targetUid: string;
  jaystarblissStudentId: string;
  replaceExistingLink: boolean;
  existingLinkForTargetUid: { jaystarblissStudentId?: string } | null;
  existingIndexForStudentId: { buildBudsUid?: string } | null;
}): { conflict: false; previousStudentIdToRemove: string | null } | { conflict: true; error: string } {
  const indexOwnerUid =
    typeof params.existingIndexForStudentId?.buildBudsUid === 'string'
      ? params.existingIndexForStudentId.buildBudsUid.trim()
      : '';

  if (indexOwnerUid && indexOwnerUid !== params.targetUid) {
    return {
      conflict: true,
      error: `Jaystarbliss Student ID "${params.jaystarblissStudentId}" is already linked to another Build Buds account (${indexOwnerUid}). Unlink it from that account first.`,
    };
  }

  const existingStudentId =
    typeof params.existingLinkForTargetUid?.jaystarblissStudentId === 'string'
      ? params.existingLinkForTargetUid.jaystarblissStudentId.trim()
      : '';

  if (existingStudentId && existingStudentId !== params.jaystarblissStudentId) {
    if (!params.replaceExistingLink) {
      return {
        conflict: true,
        error: `This Build Buds account is already linked to Jaystarbliss Student ID "${existingStudentId}". Enable "Replace existing link" or unlink the current ID first.`,
      };
    }
    return {
      conflict: false,
      previousStudentIdToRemove: existingStudentId,
    };
  }

  return {
    conflict: false,
    previousStudentIdToRemove: null,
  };
}

/**
 * Builds the canonical `jaystarblissIdentityLinks/{targetUid}` document payload for admin-linked students.
 */
export function buildAdminLinkedIdentityRecord(params: {
  targetUid: string;
  jaystarblissStudentId: string;
  displayName?: string;
  schoolId?: string;
  schoolName?: string;
  privateHubAccess: boolean;
  identityStatus: StudentEntitlementState;
  publicityPermission?: PublicityPermissionStatus;
  approvedPublicityPreference?: PublicityAttributionPreference;
  publicityConsentEvidence?: PublicityConsentEvidence;
  adminUid: string;
  adminEmail: string;
  linkSource: 'admin_manual_link' | 'admin_verified_jaystarbliss';
  adminNote?: string;
  existingLinkedAt?: string;
  nowIso?: string;
}): JaystarblissIdentityLink {
  const nowIso = params.nowIso || new Date().toISOString();
  return {
    buildBudsUid: params.targetUid,
    jaystarblissStudentId: params.jaystarblissStudentId,
    verifiedAt: nowIso,
    identityStatus: params.identityStatus,
    privateHubAccess: params.privateHubAccess,
    explicitPrivateHubGrant: params.privateHubAccess,
    entitlementCheckedAt: nowIso,
    entitlementLastUpdatedAt: nowIso,
    ...(params.displayName ? { displayName: params.displayName } : {}),
    ...(params.schoolId ? { schoolId: params.schoolId } : {}),
    ...(params.schoolName ? { schoolName: params.schoolName } : {}),
    ...(params.publicityPermission ? { publicityPermission: params.publicityPermission } : {}),
    ...(params.approvedPublicityPreference
      ? { approvedPublicityPreference: params.approvedPublicityPreference }
      : {}),
    ...(params.publicityConsentEvidence
      ? { publicityConsentEvidence: params.publicityConsentEvidence }
      : {}),
    linkSource: params.linkSource,
    linkedByAdminUid: params.adminUid,
    linkedByAdminEmail: params.adminEmail,
    ...(params.adminNote ? { adminNote: params.adminNote } : {}),
    linkedAt: params.existingLinkedAt || nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Admin-only endpoint to link or unlink an existing Build Buds account to/from an official
 * Jaystarbliss Studios Student ID with 1-to-1 conflict protection and audit logging.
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
    return res.status(403).json({ error: 'Authorized Build Buds administrator required.' });
  }

  const rate = checkRateLimit(`admin_link_student:${verifiedUser.uid}`, 30, 60_000);
  if (!rate.allowed) {
    return res.status(429).json({
      error: 'Too many account-linking requests. Please wait a minute and try again.',
    });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error:
        'Server Firestore Admin credentials (FB_ADMIN_SERVICE_ACCOUNT_JSON) are required to link or unlink Jaystarbliss Studios student identities.',
    });
  }

  const validation = validateAdminStudentLinkRequest(req.body);
  if (!validation.valid) {
    return res.status(400).json({ error: validation.error });
  }

  const { input } = validation;
  const nowIso = new Date().toISOString();

  if (input.action === 'unlink') {
    try {
      const [userSnap, existingLinkSnap] = await Promise.all([
        adminGetDoc(`users/${input.targetUid}`),
        adminGetDoc(`jaystarblissIdentityLinks/${input.targetUid}`),
      ]);

      if (!existingLinkSnap.exists || !existingLinkSnap.data) {
        return res.status(404).json({
          error: 'This Build Buds account is not currently linked to a Jaystarbliss Studios student ID.',
        });
      }

      const oldStudentId =
        typeof existingLinkSnap.data.jaystarblissStudentId === 'string'
          ? existingLinkSnap.data.jaystarblissStudentId.trim()
          : '';

      await adminDeleteDoc(`jaystarblissIdentityLinks/${input.targetUid}`);
      if (oldStudentId && SAFE_DOC_ID_RE.test(oldStudentId)) {
        const indexSnap = await adminGetDoc(`jaystarblissStudentIndex/${oldStudentId}`);
        if (
          indexSnap.exists &&
          indexSnap.data &&
          String(indexSnap.data.buildBudsUid || '').trim() === input.targetUid
        ) {
          await adminDeleteDoc(`jaystarblissStudentIndex/${oldStudentId}`);
        }
      }

      if (input.revokePrivateHubAccess && userSnap.exists) {
        await Promise.all([
          adminSetDoc(
            `users/${input.targetUid}`,
            {
              accountType: 'public',
              isApprovedStudent: false,
              studentAccessStatus: 'revoked',
              updatedAt: nowIso,
            },
            { merge: true }
          ),
          adminSetDoc(
            `communityMemberships/${input.targetUid}`,
            {
              uid: input.targetUid,
              status: 'revoked',
              revokedBy: verifiedUser.uid,
              revokedAt: nowIso,
              updatedAt: nowIso,
            },
            { merge: true }
          ),
        ]);
      }

      const auditId = `audit_${buildAutoFirestoreId()}`;
      await adminSetDoc(`adminAuditLogs/${auditId}`, {
        id: auditId,
        action: 'admin_unlink_jaystarbliss_student',
        targetUid: input.targetUid,
        jaystarblissStudentId: oldStudentId,
        revokePrivateHubAccess: input.revokePrivateHubAccess,
        adminNote: input.adminNote,
        performedByUid: verifiedUser.uid,
        performedByEmail: verifiedUser.email || '',
        createdAt: nowIso,
      }).catch(() => undefined);

      await recordIntegrationDiagnostic({
        category: 'sso',
        action: 'admin_unlink_student_identity',
        status: 'success',
        actorUid: verifiedUser.uid,
        message: `Admin unlinked Build Buds UID ${input.targetUid} from Jaystarbliss Student ID ${oldStudentId || 'unknown'}${
          input.revokePrivateHubAccess ? ' and revoked Private Hub access' : ''
        }.`,
      });

      return res.status(200).json({
        ok: true,
        action: 'unlink',
        targetUid: input.targetUid,
        unlinkedStudentId: oldStudentId,
        revokedPrivateHubAccess: input.revokePrivateHubAccess,
        message: `Unlinked Jaystarbliss Student ID "${oldStudentId}" from this account.`,
      });
    } catch (err) {
      return res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Could not unlink Jaystarbliss Studios account.',
      });
    }
  }

  // Action: LINK existing Build Buds student account to official Jaystarbliss Studios Student ID
  try {
    const [userSnap, existingLinkSnap, existingIndexSnap] = await Promise.all([
      adminGetDoc(`users/${input.targetUid}`),
      adminGetDoc(`jaystarblissIdentityLinks/${input.targetUid}`),
      adminGetDoc(`jaystarblissStudentIndex/${input.jaystarblissStudentId}`),
    ]);

    if (!userSnap.exists || !userSnap.data) {
      return res.status(404).json({
        error: `Build Buds user account "${input.targetUid}" was not found.`,
      });
    }

    const conflictCheck = evaluateIdentityLinkConflict({
      targetUid: input.targetUid,
      jaystarblissStudentId: input.jaystarblissStudentId,
      replaceExistingLink: input.replaceExistingLink,
      existingLinkForTargetUid: existingLinkSnap.exists
        ? (existingLinkSnap.data as { jaystarblissStudentId?: string })
        : null,
      existingIndexForStudentId: existingIndexSnap.exists
        ? (existingIndexSnap.data as { buildBudsUid?: string })
        : null,
    });

    if (conflictCheck.conflict) {
      return res.status(409).json({ error: conflictCheck.error });
    }

    let resolvedSchoolId = input.schoolId;
    let resolvedSchoolName = input.schoolName;
    if (resolvedSchoolId && !resolvedSchoolName) {
      const schoolSnap = await adminGetDoc(`officialSchools/${resolvedSchoolId}`).catch(() => null);
      if (schoolSnap?.exists && schoolSnap.data && typeof schoolSnap.data.name === 'string') {
        resolvedSchoolName = schoolSnap.data.name.trim();
      }
    }

    let effectivePrivateHubAccess = input.grantPrivateHubAccess;
    let effectiveIdentityStatus: StudentEntitlementState = effectivePrivateHubAccess
      ? 'active_private_hub'
      : 'identity_verified';
    let linkSource: 'admin_manual_link' | 'admin_verified_jaystarbliss' = 'admin_manual_link';
    let verificationMode: 'jaystarbliss_live' | 'admin_manual' = 'admin_manual';
    let verificationNote = 'Linked authoritatively by Build Buds Super Admin.';
    let publicityPermission: PublicityPermissionStatus | undefined;
    let approvedPublicityPreference: PublicityAttributionPreference | undefined;
    let publicityConsentEvidence: PublicityConsentEvidence | undefined;

    const jbsCfg = getJaystarblissConfigState();
    if (input.verifyWithJaystarbliss && jbsCfg.outboundConfigured) {
      const liveCheck = await authorizeStudentPostWithJaystarbliss({
        jaystarblissStudentId: input.jaystarblissStudentId,
        buildBudsUid: input.targetUid,
        action: 'publish_post',
      });

      if (liveCheck.ok && liveCheck.data) {
        if (liveCheck.data.identityStatus === 'suspended_or_revoked') {
          await recordIntegrationDiagnostic({
            category: 'entitlement',
            action: 'admin_link_student_identity',
            status: 'denied',
            actorUid: verifiedUser.uid,
            message: `Blocked linking ${input.targetUid} -> ${input.jaystarblissStudentId}: Jaystarbliss Studios reports student is suspended_or_revoked.`,
          });
          return res.status(409).json({
            error:
              'Jaystarbliss Studios reports this Student ID is currently suspended or revoked. Restore the student in Jaystarbliss Studios before linking.',
          });
        }

        linkSource = 'admin_verified_jaystarbliss';
        verificationMode = 'jaystarbliss_live';
        verificationNote = 'Verified live against Jaystarbliss Studios Integration API.';
        if (liveCheck.data.schoolId) resolvedSchoolId = liveCheck.data.schoolId;
        if (liveCheck.data.schoolName) resolvedSchoolName = liveCheck.data.schoolName;
        if (liveCheck.data.publicityPermission) {
          publicityPermission = liveCheck.data.publicityPermission;
        }
        if (liveCheck.data.approvedPublicityPreference) {
          approvedPublicityPreference = liveCheck.data.approvedPublicityPreference;
        }
        if (liveCheck.data.publicityConsentEvidence) {
          publicityConsentEvidence = liveCheck.data.publicityConsentEvidence;
        }

        if (liveCheck.data.privateHubAccess === true) {
          effectivePrivateHubAccess = true;
          effectiveIdentityStatus = 'active_private_hub';
        } else if (!input.grantPrivateHubAccess) {
          effectivePrivateHubAccess = false;
          effectiveIdentityStatus = liveCheck.data.identityStatus || 'identity_verified';
        } else {
          // Live API responded but student does not yet have active Private Hub grant on JBS side;
          // respect JBS live entitlement status unless admin explicitly chose manual fallback.
          effectivePrivateHubAccess = input.allowManualFallback ? input.grantPrivateHubAccess : false;
          effectiveIdentityStatus = effectivePrivateHubAccess
            ? 'active_private_hub'
            : liveCheck.data.identityStatus || 'identity_verified';
        }
      } else if (!input.allowManualFallback) {
        return res.status(502).json({
          error:
            liveCheck.error ||
            'Could not verify this Student ID with Jaystarbliss Studios right now.',
        });
      } else {
        verificationNote = `Jaystarbliss API unreachable (${liveCheck.error || 'unconfigured'}); saved via authoritative Build Buds Super Admin manual link.`;
      }
    } else if (input.verifyWithJaystarbliss && !jbsCfg.outboundConfigured) {
      verificationNote =
        'Jaystarbliss Outbound API not configured yet; saved via authoritative Build Buds Super Admin manual link.';
    }

    const userData = userSnap.data;
    const targetDisplayName =
      typeof userData.displayName === 'string' && userData.displayName.trim()
        ? userData.displayName.trim()
        : typeof userData.username === 'string'
          ? userData.username.trim()
          : '';
    const existingSchoolName =
      typeof userData.schoolName === 'string' ? userData.schoolName.trim() : '';
    const finalSchoolName = resolvedSchoolName || existingSchoolName;

    const existingLinkedAt =
      existingLinkSnap.exists &&
      existingLinkSnap.data &&
      typeof existingLinkSnap.data.linkedAt === 'string'
        ? existingLinkSnap.data.linkedAt
        : undefined;

    const identityLink = buildAdminLinkedIdentityRecord({
      targetUid: input.targetUid,
      jaystarblissStudentId: input.jaystarblissStudentId,
      displayName: targetDisplayName || undefined,
      schoolId: resolvedSchoolId || undefined,
      schoolName: finalSchoolName || undefined,
      privateHubAccess: effectivePrivateHubAccess,
      identityStatus: effectiveIdentityStatus,
      publicityPermission,
      approvedPublicityPreference,
      publicityConsentEvidence,
      adminUid: verifiedUser.uid,
      adminEmail: verifiedUser.email || '',
      linkSource,
      adminNote: input.adminNote || undefined,
      existingLinkedAt,
      nowIso,
    });

    // Clean up old reverse-index doc if admin replaced an existing link with a new student ID
    if (
      conflictCheck.previousStudentIdToRemove &&
      SAFE_DOC_ID_RE.test(conflictCheck.previousStudentIdToRemove)
    ) {
      await adminDeleteDoc(`jaystarblissStudentIndex/${conflictCheck.previousStudentIdToRemove}`).catch(
        () => undefined
      );
    }

    // Write identity link + reverse index + user profile & hub membership updates
    const userUpdate: Record<string, unknown> = {
      updatedAt: nowIso,
    };
    if (effectivePrivateHubAccess) {
      userUpdate.accountType = 'student';
      userUpdate.isApprovedStudent = true;
      userUpdate.studentAccessStatus = 'approved';
    }
    if (finalSchoolName) {
      userUpdate.schoolName = finalSchoolName;
      userUpdate.schoolNameVerified = true;
    }
    if (resolvedSchoolId) {
      userUpdate.schoolId = resolvedSchoolId;
    }

    const writes: Promise<unknown>[] = [
      adminSetDoc(
        `jaystarblissIdentityLinks/${input.targetUid}`,
        identityLink as unknown as Record<string, unknown>
      ),
      adminSetDoc(`jaystarblissStudentIndex/${input.jaystarblissStudentId}`, {
        jaystarblissStudentId: input.jaystarblissStudentId,
        buildBudsUid: input.targetUid,
        resolutionSource: 'admin_linked_existing_account',
        linkedByAdminUid: verifiedUser.uid,
        linkedByAdminEmail: verifiedUser.email || '',
        updatedAt: nowIso,
      }),
      adminSetDoc(`users/${input.targetUid}`, userUpdate, { merge: true }),
    ];

    if (effectivePrivateHubAccess) {
      writes.push(
        adminSetDoc(
          `communityMemberships/${input.targetUid}`,
          {
            uid: input.targetUid,
            displayName: targetDisplayName || 'Builder',
            ...(typeof userData.email === 'string' ? { email: userData.email } : {}),
            ...(finalSchoolName ? { schoolName: finalSchoolName } : {}),
            status: 'approved',
            approvedBy: verifiedUser.uid,
            approvedAt: nowIso,
            updatedAt: nowIso,
          },
          { merge: true }
        )
      );
    }

    await Promise.all(writes);

    const auditId = `audit_${buildAutoFirestoreId()}`;
    await adminSetDoc(`adminAuditLogs/${auditId}`, {
      id: auditId,
      action: 'admin_link_jaystarbliss_student',
      targetUid: input.targetUid,
      targetDisplayName: targetDisplayName || input.targetUid,
      jaystarblissStudentId: input.jaystarblissStudentId,
      previousStudentId: conflictCheck.previousStudentIdToRemove || null,
      schoolId: resolvedSchoolId || null,
      schoolName: finalSchoolName || null,
      privateHubAccess: effectivePrivateHubAccess,
      verificationMode,
      adminNote: input.adminNote || '',
      performedByUid: verifiedUser.uid,
      performedByEmail: verifiedUser.email || '',
      createdAt: nowIso,
    }).catch(() => undefined);

    await recordIntegrationDiagnostic({
      category: 'sso',
      action: 'admin_link_student_identity',
      status: 'success',
      actorUid: verifiedUser.uid,
      message: `Linked Build Buds account ${targetDisplayName || input.targetUid} (${input.targetUid}) to official Jaystarbliss Student ID "${input.jaystarblissStudentId}" (${verificationMode}).`,
    });

    return res.status(200).json({
      ok: true,
      action: 'link',
      identityLink,
      verificationMode,
      verificationNote,
      message: `Successfully linked ${targetDisplayName || 'account'} to Jaystarbliss Student ID "${input.jaystarblissStudentId}".`,
    });
  } catch (err) {
    return res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : 'Could not link existing account to Jaystarbliss Studios.',
    });
  }
}

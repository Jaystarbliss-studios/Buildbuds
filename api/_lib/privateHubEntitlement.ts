import {
  adminGetDoc,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from './firestoreAdmin.ts';
import {
  authorizeStudentPostWithJaystarbliss,
  getJaystarblissConfigState,
  recordIntegrationDiagnostic,
  recordIntegrationFailureCounter,
  type JaystarblissApiResult,
  type JaystarblissAuthorizePostResponse,
} from './jaystarblissClient.ts';
import type { VerifiedFirebaseUser } from './firebaseAuthVerifier.ts';
import type {
  JaystarblissIdentityLink,
  PublicityPermissionStatus,
  StudentEntitlementState,
} from '../../src/types/ecosystem.ts';

export interface StudentEntitlementEvaluation {
  allowed: boolean;
  httpStatus: number;
  isAdmin: boolean;
  linkedToJaystarbliss: boolean;
  jaystarblissStudentId?: string;
  identityStatus: StudentEntitlementState | 'unlinked';
  privateHubAccess: boolean;
  schoolId?: string;
  schoolName?: string;
  publicityPermission?: PublicityPermissionStatus;
  source: 'jaystarbliss_live' | 'admin_override' | 'unlinked' | 'configuration_required';
  message: string;
  checkedAt: string;
}

export interface EntitlementDependencies {
  getIdentityLink?: (uid: string) => Promise<JaystarblissIdentityLink | null>;
  getUserRecord?: (uid: string) => Promise<Record<string, unknown> | null>;
  authorizeWithJaystarbliss?: (params: {
    jaystarblissStudentId: string;
    buildBudsUid: string;
    action: 'publish_post' | 'submit_showcase' | 'upload_student_media';
  }) => Promise<JaystarblissApiResult<JaystarblissAuthorizePostResponse>>;
  persistEntitlementCheck?: (params: {
    uid: string;
    identityStatus: StudentEntitlementState;
    privateHubAccess: boolean;
    schoolId?: string;
    schoolName?: string;
    publicityPermission?: PublicityPermissionStatus;
    entitlementLastUpdatedAt?: string;
    checkedAt: string;
  }) => Promise<void>;
  isAdminStoreConfigured?: () => boolean;
  isJaystarblissApiConfigured?: () => boolean;
}

const GENERIC_RESTRICTED_MESSAGE =
  'Active Jaystarbliss Studios Private Hub membership is required to publish student projects or upload project media.';

/**
 * Authoritative server-side Private Hub publishing gate (Phase 4 — NON-NEGOTIABLE).
 *
 * Security invariants:
 * - Never trusts client-supplied roles, claims, or jaystarblissStudentId values.
 * - Fails CLOSED if Jaystarbliss verification is unavailable or unconfigured.
 * - Requires identityStatus === 'active_private_hub' and privateHubAccess === true on a fresh live check.
 * - Immediately blocks registered_student, identity_verified, unlinked, and suspended_or_revoked users.
 * - Never leaks private student records or account existence details in denial responses.
 */
export async function evaluateStudentPublishingEntitlement(params: {
  verifiedUser: VerifiedFirebaseUser;
  action: 'publish_post' | 'submit_showcase' | 'upload_student_media';
  deps?: EntitlementDependencies;
}): Promise<StudentEntitlementEvaluation> {
  const checkedAt = new Date().toISOString();
  const { verifiedUser, action, deps } = params;

  // Authorized Build Buds Super Admin override
  if (verifiedUser.isAdmin) {
    return {
      allowed: true,
      httpStatus: 200,
      isAdmin: true,
      linkedToJaystarbliss: false,
      identityStatus: 'active_private_hub',
      privateHubAccess: true,
      source: 'admin_override',
      message: 'Authorized Build Buds administrator.',
      checkedAt,
    };
  }

  const adminStoreReady = deps?.isAdminStoreConfigured
    ? deps.isAdminStoreConfigured()
    : isFirestoreAdminConfigured();

  if (!adminStoreReady) {
    await recordIntegrationDiagnostic({
      category: 'entitlement',
      action,
      status: 'not_configured',
      httpStatus: 503,
      actorUid: verifiedUser.uid,
      message: 'Blocked student action because FB_ADMIN_SERVICE_ACCOUNT_JSON is not configured.',
    });
    return {
      allowed: false,
      httpStatus: 503,
      isAdmin: false,
      linkedToJaystarbliss: false,
      identityStatus: 'unlinked',
      privateHubAccess: false,
      source: 'configuration_required',
      message:
        'Student publishing verification is temporarily unavailable while server credentials are being configured.',
      checkedAt,
    };
  }

  // 1. Check local Build Buds moderation status (ban / suspension / publishingDisabled)
  const userDoc = deps?.getUserRecord
    ? await deps.getUserRecord(verifiedUser.uid)
    : (await adminGetDoc(`users/${verifiedUser.uid}`)).data;

  if (
    userDoc &&
    (userDoc.status === 'banned' ||
      userDoc.status === 'suspended' ||
      userDoc.publishingDisabled === true)
  ) {
    await recordIntegrationDiagnostic({
      category: 'entitlement',
      action,
      status: 'denied',
      httpStatus: 403,
      actorUid: verifiedUser.uid,
      message: 'Student publishing denied due to local Build Buds account moderation status.',
    });
    return {
      allowed: false,
      httpStatus: 403,
      isAdmin: false,
      linkedToJaystarbliss: false,
      identityStatus: 'suspended_or_revoked',
      privateHubAccess: false,
      source: 'jaystarbliss_live',
      message: 'Publishing is currently disabled for this account.',
      checkedAt,
    };
  }

  // 2. Resolve canonical server-owned jaystarblissStudentId from jaystarblissIdentityLinks/{uid}
  const linkDoc = deps?.getIdentityLink
    ? await deps.getIdentityLink(verifiedUser.uid)
    : ((await adminGetDoc(`jaystarblissIdentityLinks/${verifiedUser.uid}`)).data as
        | JaystarblissIdentityLink
        | null);

  const linkStatusNormalized = linkDoc?.linkStatus ? String(linkDoc.linkStatus) : 'ACTIVE';
  const isApprovedActiveLink =
    Boolean(linkDoc && linkDoc.jaystarblissStudentId) &&
    linkStatusNormalized === 'ACTIVE' &&
    linkDoc?.linkSource !== 'admin_manual_link' &&
    linkDoc?.identityStatus !== 'suspended_or_revoked';

  if (!linkDoc || !linkDoc.jaystarblissStudentId || !isApprovedActiveLink) {
    await recordIntegrationDiagnostic({
      category: 'entitlement',
      action,
      status: 'denied',
      httpStatus: 403,
      actorUid: verifiedUser.uid,
      message: !linkDoc?.jaystarblissStudentId
        ? 'Student publishing denied: account has no verified Jaystarbliss identity link.'
        : `Student publishing denied: identity link is not ACTIVE (status: ${linkStatusNormalized}).`,
    });
    return {
      allowed: false,
      httpStatus: 403,
      isAdmin: false,
      linkedToJaystarbliss: Boolean(linkDoc?.jaystarblissStudentId),
      ...(linkDoc?.jaystarblissStudentId
        ? { jaystarblissStudentId: linkDoc.jaystarblissStudentId }
        : {}),
      identityStatus:
        linkDoc?.identityStatus === 'suspended_or_revoked' || linkStatusNormalized === 'REVOKED'
          ? 'suspended_or_revoked'
          : 'unlinked',
      privateHubAccess: false,
      source: 'unlinked',
      message: GENERIC_RESTRICTED_MESSAGE,
      checkedAt,
    };
  }

  // 2a. Verify 1-to-1 reverse index integrity when running against live Firestore
  if (!deps) {
    const reverseIndexDoc = await adminGetDoc(
      `jaystarblissStudentIndex/${encodeURIComponent(linkDoc.jaystarblissStudentId)}`
    );
    const indexedUid =
      typeof reverseIndexDoc.data?.buildBudsUid === 'string'
        ? reverseIndexDoc.data.buildBudsUid.trim()
        : '';
    if (
      !reverseIndexDoc.exists ||
      indexedUid !== verifiedUser.uid ||
      reverseIndexDoc.data?.status === 'revoked'
    ) {
      await recordIntegrationDiagnostic({
        category: 'entitlement',
        action,
        status: 'denied',
        httpStatus: 403,
        actorUid: verifiedUser.uid,
        message: 'Student publishing denied: 1-to-1 Jaystarbliss identity reverse index is missing or revoked.',
      });
      return {
        allowed: false,
        httpStatus: 403,
        isAdmin: false,
        linkedToJaystarbliss: false,
        identityStatus: 'suspended_or_revoked',
        privateHubAccess: false,
        source: 'unlinked',
        message: GENERIC_RESTRICTED_MESSAGE,
        checkedAt,
      };
    }
  }

  // 2b. Enforce global session logout webhook marker if student was signed out after last SSO verification
  if (
    linkDoc.sessionInvalidatedAt &&
    (!linkDoc.verifiedAt || Date.parse(linkDoc.sessionInvalidatedAt) > Date.parse(linkDoc.verifiedAt))
  ) {
    await recordIntegrationDiagnostic({
      category: 'entitlement',
      action,
      status: 'denied',
      httpStatus: 401,
      actorUid: verifiedUser.uid,
      message: 'Blocked protected student action because Jaystarbliss session was invalidated via logout webhook.',
    });
    return {
      allowed: false,
      httpStatus: 401,
      isAdmin: false,
      linkedToJaystarbliss: true,
      jaystarblissStudentId: linkDoc.jaystarblissStudentId,
      identityStatus: linkDoc.identityStatus || 'registered_student',
      privateHubAccess: false,
      source: 'jaystarbliss_live',
      message:
        'Your Jaystarbliss Studios session was signed out. Please sign in again via Jaystarbliss Studios.',
      checkedAt,
    };
  }

  // 3. Verify Jaystarbliss Integration API is configured (fail CLOSED)
  const jbsReady = deps?.isJaystarblissApiConfigured
    ? deps.isJaystarblissApiConfigured()
    : getJaystarblissConfigState().configured;

  if (!jbsReady) {
    await recordIntegrationDiagnostic({
      category: 'entitlement',
      action,
      status: 'not_configured',
      httpStatus: 503,
      actorUid: verifiedUser.uid,
      message:
        'Blocked student action (fail-closed): Jaystarbliss authorization endpoint is not yet configured.',
    });
    return {
      allowed: false,
      httpStatus: 503,
      isAdmin: false,
      linkedToJaystarbliss: true,
      jaystarblissStudentId: linkDoc.jaystarblissStudentId,
      identityStatus: linkDoc.identityStatus || 'registered_student',
      privateHubAccess: false,
      source: 'configuration_required',
      message:
        'Live Jaystarbliss Private Hub verification is awaiting external API configuration. Publishing is safely paused.',
      checkedAt,
    };
  }

  // 4. Perform FRESH live authorization request against Jaystarbliss Studios
  const authResult = deps?.authorizeWithJaystarbliss
    ? await deps.authorizeWithJaystarbliss({
        jaystarblissStudentId: linkDoc.jaystarblissStudentId,
        buildBudsUid: verifiedUser.uid,
        action,
      })
    : await authorizeStudentPostWithJaystarbliss({
        jaystarblissStudentId: linkDoc.jaystarblissStudentId,
        buildBudsUid: verifiedUser.uid,
        action,
      });

  if (!authResult.ok || !authResult.data) {
    const errMsg = authResult.error || 'Jaystarbliss live authorization call failed (fail-closed).';
    await recordIntegrationDiagnostic({
      category: 'entitlement',
      action,
      status: 'failed',
      httpStatus: authResult.status,
      retryCount: authResult.retriesUsed,
      actorUid: verifiedUser.uid,
      message: errMsg,
    });
    if (!deps) {
      await recordIntegrationFailureCounter({
        counterField: 'failedEntitlementCount',
        extraFields: {
          lastEntitlementError: errMsg,
          lastEntitlementErrorAt: checkedAt,
        },
      });
    }
    return {
      allowed: false,
      httpStatus: authResult.status === 403 ? 403 : 503,
      isAdmin: false,
      linkedToJaystarbliss: true,
      jaystarblissStudentId: linkDoc.jaystarblissStudentId,
      identityStatus: linkDoc.identityStatus || 'registered_student',
      privateHubAccess: false,
      source: 'jaystarbliss_live',
      message:
        authResult.status === 403
          ? GENERIC_RESTRICTED_MESSAGE
          : 'Could not verify active Private Hub status with Jaystarbliss Studios right now. Please try again shortly.',
      checkedAt,
    };
  }

  const upstream = authResult.data;
  // Policy invariant: official school affiliation alone NEVER grants Private Hub access.
  const isStrictlyActiveHub =
    upstream.authorized === true &&
    upstream.privateHubAccess === true &&
    upstream.identityStatus === 'active_private_hub' &&
    upstream.explicitPrivateHubGrant !== false &&
    upstream.schoolAffiliationOnly !== true;

  // Persist fresh entitlement snapshot to server-controlled identity link
  if (deps?.persistEntitlementCheck) {
    await deps.persistEntitlementCheck({
      uid: verifiedUser.uid,
      identityStatus: upstream.identityStatus,
      privateHubAccess: isStrictlyActiveHub,
      schoolId: upstream.schoolId,
      schoolName: upstream.schoolName,
      publicityPermission: upstream.publicityPermission,
      entitlementLastUpdatedAt: upstream.entitlementLastUpdatedAt,
      checkedAt,
    });
  } else {
    try {
      await adminSetDoc(
        `jaystarblissIdentityLinks/${verifiedUser.uid}`,
        {
          identityStatus: upstream.identityStatus,
          privateHubAccess: isStrictlyActiveHub,
          explicitPrivateHubGrant: isStrictlyActiveHub,
          entitlementCheckedAt: checkedAt,
          ...(upstream.entitlementLastUpdatedAt
            ? { entitlementLastUpdatedAt: upstream.entitlementLastUpdatedAt }
            : {}),
          ...(upstream.schoolId ? { schoolId: upstream.schoolId } : {}),
          ...(upstream.schoolName ? { schoolName: upstream.schoolName } : {}),
          ...(upstream.publicityPermission
            ? { publicityPermission: upstream.publicityPermission }
            : {}),
          ...(upstream.approvedPublicityPreference
            ? { approvedPublicityPreference: upstream.approvedPublicityPreference }
            : {}),
          ...(upstream.publicityConsentEvidence
            ? { publicityConsentEvidence: upstream.publicityConsentEvidence }
            : {}),
          updatedAt: checkedAt,
        },
        { merge: true }
      );

      // Immediately revoke local Private Hub membership if suspended/revoked or not explicitly granted
      if (upstream.identityStatus === 'suspended_or_revoked' || !isStrictlyActiveHub) {
        await adminSetDoc(
          `communityMemberships/${verifiedUser.uid}`,
          {
            uid: verifiedUser.uid,
            status: upstream.identityStatus === 'suspended_or_revoked' ? 'suspended' : 'revoked',
            updatedAt: checkedAt,
          },
          { merge: true }
        );
      }

      await adminSetDoc(
        'integrationStatus/jaystarbliss',
        {
          lastEntitlementCheckAt: checkedAt,
          lastVerifiedCommunicationAt: checkedAt,
          updatedAt: checkedAt,
        },
        { merge: true }
      );
    } catch {
      // Non-fatal persistence warning; enforcement result below remains authoritative
    }
  }

  if (!isStrictlyActiveHub) {
    await recordIntegrationDiagnostic({
      category: 'entitlement',
      action,
      status: 'denied',
      httpStatus: 403,
      actorUid: verifiedUser.uid,
      message: `Live Jaystarbliss check denied publishing (state: ${upstream.identityStatus}).`,
    });
    return {
      allowed: false,
      httpStatus: 403,
      isAdmin: false,
      linkedToJaystarbliss: true,
      jaystarblissStudentId: linkDoc.jaystarblissStudentId,
      identityStatus: upstream.identityStatus,
      privateHubAccess: false,
      schoolId: upstream.schoolId || linkDoc.schoolId,
      schoolName: upstream.schoolName || linkDoc.schoolName,
      publicityPermission: upstream.publicityPermission || linkDoc.publicityPermission,
      source: 'jaystarbliss_live',
      message: GENERIC_RESTRICTED_MESSAGE,
      checkedAt,
    };
  }

  await recordIntegrationDiagnostic({
    category: 'entitlement',
    action,
    status: 'success',
    httpStatus: 200,
    actorUid: verifiedUser.uid,
    message: `Live Jaystarbliss Private Hub entitlement confirmed for ${action}.`,
  });

  return {
    allowed: true,
    httpStatus: 200,
    isAdmin: false,
    linkedToJaystarbliss: true,
    jaystarblissStudentId: linkDoc.jaystarblissStudentId,
    identityStatus: 'active_private_hub',
    privateHubAccess: true,
    schoolId: upstream.schoolId || linkDoc.schoolId,
    schoolName: upstream.schoolName || linkDoc.schoolName,
    publicityPermission: upstream.publicityPermission || linkDoc.publicityPermission,
    source: 'jaystarbliss_live',
    message: 'Active Jaystarbliss Private Hub entitlement verified.',
    checkedAt,
  };
}

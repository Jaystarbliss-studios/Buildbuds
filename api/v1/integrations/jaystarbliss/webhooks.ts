import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  ECOSYSTEM_API_VERSION,
  extractRawBodyString,
  JAYSTARBLISS_SERVICE_ID,
  verifyWebhookSignaturePersistent,
} from '../../../_lib/ecosystemSecurity.ts';
import {
  markVerifiedJaystarblissCommunication,
  normalizeOfficialSchoolRecord,
  recordIntegrationDiagnostic,
  recordIntegrationFailureCounter,
} from '../../../_lib/jaystarblissClient.ts';
import {
  adminActivateIdentityLinkAtomically,
  adminGetDoc,
  adminQueryCollectionEquals,
  adminRevokeIdentityLinkAtomically,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../../../_lib/firestoreAdmin.ts';
import { sanitizePlainText } from '../../../_lib/ecosystemSecurity.ts';
import type {
  CanonicalWebhookEnvelope,
  EcosystemWebhookEventType,
  PublicityAttributionPreference,
  PublicityConsentEvidence,
  ShowcaseForwardStatus,
  StudentEntitlementState,
} from '../../../../src/types/ecosystem.ts';

const VALID_SHOWCASE_STATUSES = new Set<ShowcaseForwardStatus>([
  'pending_review',
  'under_review',
  'changes_requested',
  'approved',
  'published',
  'rejected',
]);

const VALID_ENTITLEMENT_STATES = new Set<StudentEntitlementState>([
  'registered_student',
  'identity_verified',
  'active_private_hub',
  'suspended_or_revoked',
]);

const VALID_PUBLICITY_PREFERENCES = new Set<PublicityAttributionPreference>([
  'first_name_initial',
  'nickname_only',
  'nickname_or_first_initial',
  'school_attributed_only',
  'private_only',
]);

export interface ParsedWebhookEnvelopeResult {
  valid: boolean;
  envelope?: CanonicalWebhookEnvelope;
  error?: string;
}

/**
 * Validates the canonical V1.1 Jaystarbliss webhook envelope:
 *   { apiVersion: "v1", eventId, eventType, payload: { ... }, ... }
 */
export function parseCanonicalWebhookEnvelope(rawBody: string): ParsedWebhookEnvelopeResult {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody || '{}') as Record<string, unknown>;
  } catch {
    return { valid: false, error: 'Malformed JSON webhook payload.' };
  }

  const apiVersion = String(parsed.apiVersion || ECOSYSTEM_API_VERSION).trim();
  if (apiVersion !== ECOSYSTEM_API_VERSION) {
    return {
      valid: false,
      error: `Unsupported webhook apiVersion "${apiVersion}". Expected "${ECOSYSTEM_API_VERSION}".`,
    };
  }

  const eventId = String(parsed.eventId || '').trim();
  if (!eventId || eventId.length < 4 || eventId.length > 160) {
    return { valid: false, error: 'Missing or invalid eventId in canonical webhook envelope.' };
  }

  const eventType = String(parsed.eventType || '').trim();
  if (!eventType) {
    return { valid: false, error: 'Missing eventType in canonical webhook envelope.' };
  }

  if (!parsed.payload || typeof parsed.payload !== 'object' || Array.isArray(parsed.payload)) {
    return {
      valid: false,
      error: 'Missing canonical "payload" object in webhook envelope (V1.1 requires "payload").',
    };
  }

  const rawEntityType = typeof parsed.entityType === 'string' ? parsed.entityType.trim() : '';
  const entityType =
    rawEntityType === 'school' ||
    rawEntityType === 'student' ||
    rawEntityType === 'showcase' ||
    rawEntityType === 'identity_link'
      ? rawEntityType
      : undefined;

  return {
    valid: true,
    envelope: {
      apiVersion: 'v1',
      eventId,
      idempotencyKey:
        typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey.trim() : undefined,
      sourceSystem:
        parsed.sourceSystem === 'jaystarbliss-studios' ? 'jaystarbliss-studios' : undefined,
      targetApp: parsed.targetApp === 'build-buds' ? 'build-buds' : undefined,
      eventType: eventType as EcosystemWebhookEventType,
      entityType,
      entityId: typeof parsed.entityId === 'string' ? parsed.entityId.trim() : undefined,
      occurredAt:
        typeof parsed.occurredAt === 'string' ? parsed.occurredAt : new Date().toISOString(),
      payload: parsed.payload as Record<string, unknown>,
    },
  };
}

function sanitizeEventDocId(eventId: string): string {
  return eventId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 160);
}

/**
 * Signed Webhook Receiver for Jaystarbliss Studios Ecosystem Sync Events (V1.1).
 * Route: POST /api/v1/integrations/jaystarbliss/webhooks
 * Auth: Dedicated 6-line webhook HMAC (`TIMESTAMP\nNONCE\nEVENT_ID\nSERVICE_ID\nKEY_ID\nSHA256`) + `v1=<hex>`
 * Supported canonical events (11+):
 * - school.approved (and legacy alias school.created) | school.updated | school.suspended | school.deaffiliated | school.reactivated
 * - student.entitlement_updated | student.suspended | student.revoked | student.entitlement_restored | student.session.logout
 * - showcase.status_updated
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

  const rl = checkRateLimit('jbs_webhooks', 120, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Webhook rate limit exceeded.' });
  }

  const rawBody = extractRawBodyString(req);
  const sigCheck = await verifyWebhookSignaturePersistent({
    headers: req.headers,
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    replayNamespace: 'jbs_webhook',
  });

  if (!sigCheck.valid) {
    const errMsg = sigCheck.error || 'Rejected webhook with invalid or replayed HMAC signature.';
    await recordIntegrationDiagnostic({
      category: 'webhook',
      action: 'receive_webhook',
      status: 'denied',
      httpStatus: 401,
      message: errMsg,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedWebhookCount',
      extraFields: {
        lastWebhookError: errMsg,
        lastWebhookErrorAt: new Date().toISOString(),
      },
    });
    return res.status(401).json({ error: sigCheck.error || 'Invalid webhook signature.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Build Buds Firestore Admin credentials are not configured.',
    });
  }

  const envelopeCheck = parseCanonicalWebhookEnvelope(rawBody);
  if (!envelopeCheck.valid || !envelopeCheck.envelope) {
    const errMsg = envelopeCheck.error || 'Invalid webhook envelope.';
    await recordIntegrationFailureCounter({
      counterField: 'failedWebhookCount',
      extraFields: {
        lastWebhookError: errMsg,
        lastWebhookErrorAt: new Date().toISOString(),
      },
    });
    return res.status(400).json({ error: errMsg });
  }

  const { eventId, eventType, payload, occurredAt, idempotencyKey, entityId } =
    envelopeCheck.envelope;

  if (sigCheck.eventId && sigCheck.eventId !== eventId) {
    const mismatchErr = `Signed X-JBS-Event-Id "${sigCheck.eventId}" does not match envelope eventId "${eventId}".`;
    await recordIntegrationFailureCounter({
      counterField: 'failedWebhookCount',
      extraFields: {
        lastWebhookError: mismatchErr,
        lastWebhookErrorAt: new Date().toISOString(),
      },
    });
    return res.status(400).json({ error: mismatchErr });
  }

  const deliveryId = sigCheck.deliveryId || '';
  const safeEventDocId = sanitizeEventDocId(eventId);
  const nowIso = new Date().toISOString();

  // Persistent eventId deduplication check (written ONLY after critical writes succeed)
  const existingEventSnap = await adminGetDoc(`integrationProcessedEvents/${safeEventDocId}`);
  if (existingEventSnap.exists) {
    await markVerifiedJaystarblissCommunication({
      lastWebhookReceivedAt: nowIso,
      lastWebhookSuccessAt: nowIso,
    });
    return res.status(200).json({
      received: true,
      deduplicated: true,
      eventId,
      deliveryId,
      eventType,
    });
  }

  const markEventProcessed = async (summary: Record<string, unknown>) => {
    await adminSetDoc(`integrationProcessedEvents/${safeEventDocId}`, {
      eventId,
      deliveryId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(entityId ? { envelopeEntityId: entityId } : {}),
      eventType,
      occurredAt,
      processedAt: nowIso,
      ...summary,
    });
  };

  try {
    // 1. Official School Directory Sync Events
    if (
      eventType === 'school.approved' ||
      eventType === 'school.created' ||
      eventType === 'school.updated' ||
      eventType === 'school.suspended' ||
      eventType === 'school.deaffiliated' ||
      eventType === 'school.reactivated'
    ) {
      const forcedStatus =
        eventType === 'school.suspended'
          ? 'suspended'
          : eventType === 'school.deaffiliated'
            ? 'deaffiliated'
            : eventType === 'school.reactivated' ||
                eventType === 'school.approved' ||
                eventType === 'school.created'
              ? 'active'
              : String(payload.affiliationStatus || 'active');

      const normalized = normalizeOfficialSchoolRecord({
        id: String(payload.id || payload.schoolId || entityId || ''),
        name: String(payload.name || payload.schoolName || ''),
        logoUrl: typeof payload.logoUrl === 'string' ? payload.logoUrl : undefined,
        location: typeof payload.location === 'string' ? payload.location : undefined,
        affiliationStatus: forcedStatus,
        updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : nowIso,
      });

      if (!normalized) {
        return res.status(400).json({ error: 'Invalid school payload (id and name required).' });
      }

      // Always upsert by stable ID — never deletes historical records
      await adminSetDoc(
        `officialSchools/${normalized.id}`,
        normalized as unknown as Record<string, unknown>,
        { merge: true }
      );
      await markEventProcessed({ entityType: 'school', entityId: normalized.id });
      await markVerifiedJaystarblissCommunication({
        lastWebhookReceivedAt: nowIso,
        lastWebhookSuccessAt: nowIso,
        lastSchoolSyncAt: nowIso,
        lastSchoolSyncStatus: 'success',
        lastSchoolSyncError: null,
      });

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        correlationId: deliveryId || eventId,
        message: `Processed ${eventType} for official school "${normalized.name}" (${normalized.affiliationStatus}).`,
      });

      return res.status(200).json({
        received: true,
        eventId,
        deliveryId,
        eventType,
        schoolId: normalized.id,
      });
    }

    // 2. Student Entitlement, Restoration, Suspension/Revocation & Logout Events
    if (
      eventType === 'student.entitlement_updated' ||
      eventType === 'student.entitlement_restored' ||
      eventType === 'student.suspended' ||
      eventType === 'student.revoked' ||
      eventType === 'student.session.logout'
    ) {
      const jaystarblissStudentId = String(
        payload.jaystarblissStudentId || entityId || ''
      ).trim();
      if (!jaystarblissStudentId) {
        return res.status(400).json({ error: 'jaystarblissStudentId is required.' });
      }

      const indexSnap = await adminGetDoc(`jaystarblissStudentIndex/${jaystarblissStudentId}`);
      if (!indexSnap.exists || typeof indexSnap.data?.buildBudsUid !== 'string') {
        await markEventProcessed({
          entityType: 'student',
          entityId: jaystarblissStudentId,
          ignored: true,
        });
        await markVerifiedJaystarblissCommunication({
          lastWebhookReceivedAt: nowIso,
          lastWebhookSuccessAt: nowIso,
        });
        return res.status(200).json({
          received: true,
          ignored: true,
          eventId,
          deliveryId,
          eventType,
          reason: 'Student is not yet linked in Build Buds.',
        });
      }

      const buildBudsUid = indexSnap.data.buildBudsUid;

      // Dedicated session logout event: marks sessionInvalidatedAt so live checks require re-auth
      if (eventType === 'student.session.logout') {
        await adminSetDoc(
          `jaystarblissIdentityLinks/${buildBudsUid}`,
          {
            sessionInvalidatedAt: nowIso,
            updatedAt: nowIso,
          },
          { merge: true }
        );
        await markEventProcessed({ entityType: 'student', entityId: buildBudsUid });
        await markVerifiedJaystarblissCommunication({
          lastWebhookReceivedAt: nowIso,
          lastWebhookSuccessAt: nowIso,
        });
        await recordIntegrationDiagnostic({
          category: 'webhook',
          action: eventType,
          status: 'success',
          httpStatus: 200,
          actorUid: buildBudsUid,
          correlationId: deliveryId || eventId,
          message: `Recorded Jaystarbliss global session logout marker for linked student.`,
        });
        return res.status(200).json({
          received: true,
          eventId,
          deliveryId,
          eventType,
          buildBudsUid,
        });
      }

      const requestedStatus: StudentEntitlementState =
        eventType === 'student.suspended' || eventType === 'student.revoked'
          ? 'suspended_or_revoked'
          : eventType === 'student.entitlement_restored'
            ? ((String(payload.identityStatus || 'active_private_hub')) as StudentEntitlementState)
            : ((String(payload.identityStatus || 'registered_student')) as StudentEntitlementState);

      const safeStatus: StudentEntitlementState = VALID_ENTITLEMENT_STATES.has(requestedStatus)
        ? requestedStatus
        : 'registered_student';

      // Strict policy invariant: school affiliation alone NEVER grants Private Hub access
      const explicitGrant =
        payload.explicitPrivateHubGrant !== false && payload.schoolAffiliationOnly !== true;
      const privateHubAccess =
        safeStatus === 'active_private_hub' &&
        (payload.privateHubAccess === true || eventType === 'student.entitlement_restored') &&
        explicitGrant;

      const linkUpdate: Record<string, unknown> = {
        identityStatus: safeStatus,
        privateHubAccess,
        explicitPrivateHubGrant: privateHubAccess,
        entitlementLastUpdatedAt:
          typeof payload.entitlementLastUpdatedAt === 'string'
            ? payload.entitlementLastUpdatedAt
            : nowIso,
        updatedAt: nowIso,
      };
      if (typeof payload.schoolId === 'string') linkUpdate.schoolId = payload.schoolId;
      if (typeof payload.schoolName === 'string') linkUpdate.schoolName = payload.schoolName;
      if (typeof payload.publicityPermission === 'string') {
        linkUpdate.publicityPermission = payload.publicityPermission;
      }
      if (
        typeof payload.approvedPublicityPreference === 'string' &&
        VALID_PUBLICITY_PREFERENCES.has(
          payload.approvedPublicityPreference as PublicityAttributionPreference
        )
      ) {
        linkUpdate.approvedPublicityPreference = payload.approvedPublicityPreference;
      }
      if (
        payload.publicityConsentEvidence &&
        typeof payload.publicityConsentEvidence === 'object' &&
        !Array.isArray(payload.publicityConsentEvidence)
      ) {
        linkUpdate.publicityConsentEvidence =
          payload.publicityConsentEvidence as PublicityConsentEvidence;
      }

      await adminSetDoc(`jaystarblissIdentityLinks/${buildBudsUid}`, linkUpdate, { merge: true });

      // Reflect revocation/suspension/restoration immediately in Private Hub membership & users profile
      if (safeStatus === 'suspended_or_revoked' || !privateHubAccess) {
        const revokedMembershipStatus =
          eventType === 'student.suspended' || safeStatus === 'suspended_or_revoked'
            ? 'suspended'
            : 'revoked';
        await adminSetDoc(
          `communityMemberships/${buildBudsUid}`,
          {
            uid: buildBudsUid,
            status: revokedMembershipStatus,
            updatedAt: nowIso,
          },
          { merge: true }
        );
        await adminSetDoc(
          `users/${buildBudsUid}`,
          {
            isApprovedStudent: false,
            studentAccessStatus:
              eventType === 'student.suspended' ? 'suspended' : 'rejected',
            updatedAt: nowIso,
          },
          { merge: true }
        );
      } else {
        await adminSetDoc(
          `communityMemberships/${buildBudsUid}`,
          {
            uid: buildBudsUid,
            status: 'approved',
            approvedBy: 'jaystarbliss_webhook',
            approvedAt: nowIso,
            ...(typeof payload.schoolName === 'string' ? { schoolName: payload.schoolName } : {}),
            updatedAt: nowIso,
          },
          { merge: true }
        );
        await adminSetDoc(
          `users/${buildBudsUid}`,
          {
            accountType: 'student',
            isApprovedStudent: true,
            studentAccessStatus: 'approved',
            ...(typeof payload.schoolName === 'string' && payload.schoolName.trim()
              ? {
                  schoolName: payload.schoolName.trim(),
                  ...(typeof payload.schoolId === 'string' && payload.schoolId.trim()
                    ? { schoolId: payload.schoolId.trim() }
                    : {}),
                  schoolNameVerified: true,
                }
              : {}),
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      await markEventProcessed({ entityType: 'student', entityId: buildBudsUid, status: safeStatus });
      await markVerifiedJaystarblissCommunication({
        lastWebhookReceivedAt: nowIso,
        lastWebhookSuccessAt: nowIso,
      });

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        actorUid: buildBudsUid,
        correlationId: deliveryId || eventId,
        message: `Updated entitlement for linked student (${safeStatus}, privateHubAccess: ${privateHubAccess}).`,
      });

      return res.status(200).json({
        received: true,
        eventId,
        deliveryId,
        eventType,
        buildBudsUid,
        status: safeStatus,
        privateHubAccess,
      });
    }

    // 3. Showcase Editorial Review Status Updates
    if (eventType === 'showcase.status_updated') {
      const externalSubmissionId = String(payload.submissionId || entityId || '').trim();
      const sourceProjectId = String(
        payload.sourceProjectId || payload.buildBudsProjectId || ''
      ).trim();
      const nextStatus = String(payload.status || '').trim() as ShowcaseForwardStatus;

      if (!VALID_SHOWCASE_STATUSES.has(nextStatus)) {
        return res.status(400).json({ error: `Invalid showcase status "${nextStatus}".` });
      }

      let forwardDocId = '';
      if (sourceProjectId) {
        const candidateId = `fwd_${sourceProjectId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
        const snap = await adminGetDoc(`jaystarblissShowcaseForwards/${candidateId}`);
        if (snap.exists) forwardDocId = candidateId;
      }

      if (!forwardDocId && externalSubmissionId) {
        const matches = await adminQueryCollectionEquals(
          'jaystarblissShowcaseForwards',
          'externalSubmissionId',
          externalSubmissionId,
          1
        );
        if (matches.length > 0) {
          forwardDocId = matches[0].id;
        }
      }

      if (!forwardDocId) {
        return res.status(404).json({ error: 'Matching forwarded showcase record not found.' });
      }

      const patch: Record<string, unknown> = {
        status: nextStatus,
        lastStatusSyncAt: nowIso,
        updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : nowIso,
      };
      if (typeof payload.reviewerResponse === 'string') {
        patch.reviewerResponse = payload.reviewerResponse.slice(0, 1000);
      }
      if (typeof payload.publishedUrl === 'string' && payload.publishedUrl.startsWith('https://')) {
        patch.publishedUrl = payload.publishedUrl;
      }
      if (typeof payload.publishedAt === 'string') {
        patch.publishedAt = payload.publishedAt;
      }

      await adminSetDoc(`jaystarblissShowcaseForwards/${forwardDocId}`, patch, { merge: true });
      await markEventProcessed({ entityType: 'showcase', entityId: forwardDocId, status: nextStatus });
      await markVerifiedJaystarblissCommunication({
        lastWebhookReceivedAt: nowIso,
        lastWebhookSuccessAt: nowIso,
      });

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        correlationId: deliveryId || eventId,
        message: `Updated showcase forward ${forwardDocId} to "${nextStatus}".`,
      });

      return res.status(200).json({
        received: true,
        eventId,
        deliveryId,
        eventType,
        forwardDocId,
        status: nextStatus,
      });
    }

    // 4. Two-Sided Student Identity Link Lifecycle Webhooks (Authoritative from Jaystarbliss Super Admin)
    const isIdentityLinkApproval =
      eventType === 'identity_link.approved' || eventType === 'student.identity_link_approved';
    const isIdentityLinkRevocation =
      eventType === 'identity_link.revoked' ||
      eventType === 'identity_link.unlinked' ||
      eventType === 'student.identity_link_revoked';
    if (
      isIdentityLinkApproval ||
      eventType === 'identity_link.rejected' ||
      eventType === 'identity_link.verification_requested' ||
      isIdentityLinkRevocation
    ) {
      const requestId = sanitizePlainText(payload.requestId || entityId, 128);
      const buildBudsUid = sanitizePlainText(payload.buildBudsUid, 128);
      const jaystarblissStudentId = sanitizePlainText(payload.jaystarblissStudentId, 120);

      // 4a. Identity Link Rejected by Jaystarbliss Super Admin
      if (eventType === 'identity_link.rejected') {
        const reason = sanitizePlainText(
          payload.reason || payload.decisionReason || 'Rejected by Jaystarbliss Studios Super Admin.',
          300
        );
        if (requestId) {
          await adminSetDoc(
            `jaystarblissIdentityLinkRequests/${requestId}`,
            {
              status: 'REJECTED',
              decisionReason: reason,
              decidedAt: nowIso,
              updatedAt: nowIso,
            },
            { merge: true }
          );
        }
        await markEventProcessed({
          entityType: 'identity_link',
          entityId: requestId || buildBudsUid || jaystarblissStudentId,
          status: 'REJECTED',
        });
        await markVerifiedJaystarblissCommunication({
          lastWebhookReceivedAt: nowIso,
          lastWebhookSuccessAt: nowIso,
        });
        await recordIntegrationDiagnostic({
          category: 'identity_link',
          action: eventType,
          status: 'denied',
          httpStatus: 200,
          actorUid: buildBudsUid || undefined,
          correlationId: requestId || deliveryId || eventId,
          message: `Jaystarbliss Studios rejected identity link request ${requestId || '(none)'}: ${reason}`,
        });
        return res.status(200).json({
          received: true,
          eventId,
          deliveryId,
          eventType,
          requestId,
          status: 'REJECTED',
          acknowledged: true,
        });
      }

      // 4b. Additional verification requested by Jaystarbliss Super Admin.
      if (eventType === 'identity_link.verification_requested') {
        const reason = sanitizePlainText(
          payload.reason || 'Additional verification is required before this identity link can be approved.',
          300
        );
        if (!requestId) {
          return res.status(400).json({
            error: 'identity_link.verification_requested requires a requestId.',
          });
        }
        await adminSetDoc(
          `jaystarblissIdentityLinkRequests/${requestId}`,
          {
            status: 'ADDITIONAL_VERIFICATION_REQUESTED',
            decisionReason: reason,
            decidedAt: nowIso,
            updatedAt: nowIso,
          },
          { merge: true }
        );
        await markEventProcessed({
          entityType: 'identity_link',
          entityId: requestId,
          status: 'ADDITIONAL_VERIFICATION_REQUESTED',
        });
        await markVerifiedJaystarblissCommunication({
          lastWebhookReceivedAt: nowIso,
          lastWebhookSuccessAt: nowIso,
        });
        await recordIntegrationDiagnostic({
          category: 'identity_link',
          action: eventType,
          status: 'success',
          httpStatus: 200,
          actorUid: buildBudsUid || undefined,
          correlationId: requestId || deliveryId || eventId,
          message: `Jaystarbliss Studios requested additional verification for identity link request ${requestId}: ${reason}`,
        });
        return res.status(200).json({
          received: true,
          eventId,
          deliveryId,
          eventType,
          requestId,
          status: 'ADDITIONAL_VERIFICATION_REQUESTED',
          acknowledged: true,
        });
      }

      // 4b. Identity Link Revoked / Unlinked by Jaystarbliss Studios
      if (isIdentityLinkRevocation) {
        let resolvedUid = buildBudsUid;
        let resolvedStudentId = jaystarblissStudentId;

        if (!resolvedUid && resolvedStudentId) {
          const idxSnap = await adminGetDoc(`jaystarblissStudentIndex/${resolvedStudentId}`);
          if (idxSnap.exists && typeof idxSnap.data?.buildBudsUid === 'string') {
            resolvedUid = idxSnap.data.buildBudsUid;
          }
        }
        if (!resolvedStudentId && resolvedUid) {
          const linkSnap = await adminGetDoc(`jaystarblissIdentityLinks/${resolvedUid}`);
          if (linkSnap.exists && typeof linkSnap.data?.jaystarblissStudentId === 'string') {
            resolvedStudentId = linkSnap.data.jaystarblissStudentId;
          }
        }

        if (!resolvedUid || !resolvedStudentId) {
          return res.status(400).json({
            error: 'buildBudsUid or jaystarblissStudentId is required to revoke an identity link.',
          });
        }

        const reason = sanitizePlainText(
          payload.reason || payload.decisionReason || 'Revoked by Jaystarbliss Studios.',
          300
        );

        await adminRevokeIdentityLinkAtomically({
          buildBudsUid: resolvedUid,
          jaystarblissStudentId: resolvedStudentId,
          reason,
          nowIso,
          requestId: requestId || undefined,
        });

        await adminSetDoc(
          `users/${resolvedUid}`,
          {
            isApprovedStudent: false,
            studentAccessStatus: 'revoked',
            updatedAt: nowIso,
          },
          { merge: true }
        );

        await markEventProcessed({
          entityType: 'identity_link',
          entityId: resolvedUid,
          status: 'REVOKED',
        });
        await markVerifiedJaystarblissCommunication({
          lastWebhookReceivedAt: nowIso,
          lastWebhookSuccessAt: nowIso,
        });
        await recordIntegrationDiagnostic({
          category: 'identity_link',
          action: eventType,
          status: 'success',
          httpStatus: 200,
          actorUid: resolvedUid,
          correlationId: requestId || deliveryId || eventId,
          message: `Atomically revoked identity link between ${resolvedUid} and ${resolvedStudentId}: ${reason}`,
        });

        return res.status(200).json({
          received: true,
          eventId,
          deliveryId,
          eventType,
          buildBudsUid: resolvedUid,
          jaystarblissStudentId: resolvedStudentId,
          status: 'REVOKED',
          acknowledged: true,
        });
      }

      // 4c. Identity Link Approved by Jaystarbliss Super Admin -> Atomic Activation Transaction
      if (!buildBudsUid || !jaystarblissStudentId) {
        return res.status(400).json({
          error: 'identity_link.approved requires both buildBudsUid and jaystarblissStudentId.',
        });
      }

      // Verify existing Build Buds user exists (never create shadow account; preserve existing UID & data)
      const userSnap = await adminGetDoc(`users/${buildBudsUid}`);
      if (!userSnap.exists || !userSnap.data) {
        if (requestId) {
          await adminSetDoc(
            `jaystarblissIdentityLinkRequests/${requestId}`,
            {
              status: 'SYNC_FAILED',
              syncError: 'Target Build Buds user account does not exist.',
              updatedAt: nowIso,
            },
            { merge: true }
          );
        }
        return res.status(404).json({ error: 'Target Build Buds user account does not exist.' });
      }

      // Transition request into APPROVED_SYNC_PENDING before atomic commit
      if (requestId) {
        await adminSetDoc(
          `jaystarblissIdentityLinkRequests/${requestId}`,
          {
            status: 'APPROVED_SYNC_PENDING',
            decidedAt: nowIso,
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      const suppliedIdentityStatus = String(payload.identityStatus || '');
      const rawEntitlementStatus = String(payload.entitlementStatus || '').toUpperCase();
      const isExplicitlyDeniedEntitlement =
        rawEntitlementStatus === 'SUSPENDED' ||
        rawEntitlementStatus === 'REVOKED' ||
        rawEntitlementStatus === 'IDENTITY_ONLY' ||
        payload.explicitPrivateHubGrant === false ||
        payload.schoolAffiliationOnly === true;
      const derivedIdentityStatus =
        payload.privateHubAccess === true && !isExplicitlyDeniedEntitlement
          ? 'active_private_hub'
          : 'identity_verified';
      // Link lifecycle state is separate from the Private Hub entitlement state.
      const rawStatus = (
        suppliedIdentityStatus === 'APPROVED_SYNC_PENDING' ||
        suppliedIdentityStatus === 'ACTIVE' ||
        suppliedIdentityStatus === 'VERIFIED'
          ? derivedIdentityStatus
          : suppliedIdentityStatus || derivedIdentityStatus
      ) as StudentEntitlementState;
      const safeStatus: StudentEntitlementState = VALID_ENTITLEMENT_STATES.has(rawStatus)
        ? rawStatus
        : 'identity_verified';

      const explicitGrant =
        payload.explicitPrivateHubGrant !== false && payload.schoolAffiliationOnly !== true;
      const privateHubAccess =
        safeStatus === 'active_private_hub' &&
        payload.privateHubAccess === true &&
        explicitGrant;

      const schoolId = typeof payload.schoolId === 'string' ? payload.schoolId.trim() : '';
      const schoolName = typeof payload.schoolName === 'string' ? payload.schoolName.trim() : '';

      const linkRecord: Record<string, unknown> = {
        buildBudsUid,
        jaystarblissStudentId,
        linkStatus: 'ACTIVE',
        ...(requestId ? { linkRequestId: requestId } : {}),
        verifiedAt: typeof payload.verifiedAt === 'string' ? payload.verifiedAt : nowIso,
        approvedByJaystarblissAt: nowIso,
        identityStatus: safeStatus,
        privateHubAccess,
        explicitPrivateHubGrant: privateHubAccess,
        entitlementCheckedAt: nowIso,
        entitlementLastUpdatedAt:
          typeof payload.entitlementLastUpdatedAt === 'string'
            ? payload.entitlementLastUpdatedAt
            : nowIso,
        displayName:
          typeof payload.displayName === 'string' && payload.displayName.trim()
            ? payload.displayName.trim()
            : String(userSnap.data.displayName || 'Builder'),
        ...(schoolId ? { schoolId } : {}),
        ...(schoolName ? { schoolName } : {}),
        ...(typeof payload.publicityPermission === 'string'
          ? { publicityPermission: payload.publicityPermission }
          : {}),
        ...(typeof payload.approvedPublicityPreference === 'string' &&
        VALID_PUBLICITY_PREFERENCES.has(
          payload.approvedPublicityPreference as PublicityAttributionPreference
        )
          ? { approvedPublicityPreference: payload.approvedPublicityPreference }
          : {}),
        ...(payload.publicityConsentEvidence &&
        typeof payload.publicityConsentEvidence === 'object' &&
        !Array.isArray(payload.publicityConsentEvidence)
          ? { publicityConsentEvidence: payload.publicityConsentEvidence }
          : {}),
        linkSource: 'jaystarbliss_approved_link',
        linkedAt: nowIso,
        updatedAt: nowIso,
      };

      const indexRecord: Record<string, unknown> = {
        jaystarblissStudentId,
        buildBudsUid,
        linkStatus: 'ACTIVE',
        ...(requestId ? { linkRequestId: requestId } : {}),
        updatedAt: nowIso,
      };

      const membershipUpdate: Record<string, unknown> = privateHubAccess
        ? {
            uid: buildBudsUid,
            status: 'approved',
            approvedBy: 'jaystarbliss_identity_link_webhook',
            approvedAt: nowIso,
            privateHubAccess: true,
            jaystarblissStudentId,
            jaystarblissIdentityStatus: safeStatus,
            ...(schoolName ? { schoolName } : {}),
            updatedAt: nowIso,
          }
        : {
            uid: buildBudsUid,
            status: safeStatus === 'suspended_or_revoked' ? 'suspended' : 'revoked',
            privateHubAccess: false,
            jaystarblissStudentId,
            jaystarblissIdentityStatus: safeStatus,
            updatedAt: nowIso,
          };

      try {
        const txResult = await adminActivateIdentityLinkAtomically({
          buildBudsUid,
          jaystarblissStudentId,
          linkRecord,
          indexRecord,
          requestId: requestId || undefined,
          requestUpdate: requestId
            ? {
                status: 'ACTIVE',
                activatedAt: nowIso,
                syncError: '',
                updatedAt: nowIso,
              }
            : undefined,
          membershipUpdate,
        });

        if (txResult.status === 'conflict') {
          if (requestId) {
            await adminSetDoc(
              `jaystarblissIdentityLinkRequests/${requestId}`,
              {
                status: 'SYNC_FAILED',
                syncError: txResult.conflictReason || '1-to-1 identity link conflict.',
                updatedAt: nowIso,
              },
              { merge: true }
            );
          }
          await recordIntegrationFailureCounter({
            counterField: 'failedIdentitySyncCount',
            extraFields: {
              lastIdentitySyncError: txResult.conflictReason || '1-to-1 identity link conflict.',
              lastIdentitySyncErrorAt: nowIso,
            },
          });
          await recordIntegrationDiagnostic({
            category: 'identity_link',
            action: eventType,
            status: 'denied',
            httpStatus: 409,
            actorUid: buildBudsUid,
            correlationId: requestId || deliveryId || eventId,
            message: txResult.conflictReason || '1-to-1 identity link conflict.',
          });
          return res.status(409).json({
            error: txResult.conflictReason || '1-to-1 identity link conflict.',
            requestId,
          });
        }
      } catch (txErr) {
        const txMsg =
          txErr instanceof Error ? txErr.message : 'Atomic identity link activation failed.';
        if (requestId) {
          await adminSetDoc(
            `jaystarblissIdentityLinkRequests/${requestId}`,
            {
              status: 'SYNC_FAILED',
              syncError: sanitizePlainText(txMsg, 300),
              updatedAt: nowIso,
            },
            { merge: true }
          );
        }
        await recordIntegrationFailureCounter({
          counterField: 'failedIdentitySyncCount',
          extraFields: {
            lastIdentitySyncError: sanitizePlainText(txMsg, 300),
            lastIdentitySyncErrorAt: nowIso,
          },
        });
        throw txErr;
      }

      // Sync verified school affiliation on existing user doc without touching posts/projects/messages
      if (schoolName || privateHubAccess) {
        await adminSetDoc(
          `users/${buildBudsUid}`,
          {
            ...(schoolName
              ? {
                  schoolName,
                  ...(schoolId ? { schoolId } : {}),
                  schoolNameVerified: true,
                }
              : {}),
            accountType: privateHubAccess ? 'student' : String(userSnap.data.accountType || 'public'),
            isApprovedStudent: privateHubAccess,
            studentAccessStatus: privateHubAccess ? 'approved' : 'not_requested',
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      if (privateHubAccess) {
        await adminSetDoc(
          `studentAccessRequests/${buildBudsUid}`,
          {
            uid: buildBudsUid,
            status: 'approved',
            verifiedAgainstOfficialRecords: true,
            publicStatusNote:
              'Approved! Your Jaystarbliss Studios student membership is verified. You can now enter the Build Buds Student Hub.',
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      await markEventProcessed({
        entityType: 'identity_link',
        entityId: buildBudsUid,
        status: 'ACTIVE',
      });
      await markVerifiedJaystarblissCommunication({
        lastWebhookReceivedAt: nowIso,
        lastWebhookSuccessAt: nowIso,
      });
      await recordIntegrationDiagnostic({
        category: 'identity_link',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        actorUid: buildBudsUid,
        correlationId: requestId || deliveryId || eventId,
        message: `Atomically activated Jaystarbliss identity link for ${buildBudsUid} <-> ${jaystarblissStudentId} (${safeStatus}, privateHubAccess: ${privateHubAccess}).`,
      });

      return res.status(200).json({
        received: true,
        eventId,
        deliveryId,
        eventType,
        requestId,
        buildBudsUid,
        jaystarblissStudentId,
        status: 'ACTIVE',
        privateHubAccess,
        acknowledged: true,
      });
    }

    await recordIntegrationFailureCounter({
      counterField: 'failedWebhookCount',
      extraFields: {
        lastWebhookError: `Unsupported webhook eventType "${eventType}".`,
        lastWebhookErrorAt: nowIso,
      },
    });
    return res.status(400).json({ error: `Unsupported webhook eventType "${eventType}".` });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Webhook processing error.';
    await recordIntegrationDiagnostic({
      category: 'webhook',
      action: eventType,
      status: 'failed',
      httpStatus: 500,
      correlationId: deliveryId || eventId,
      message: errMsg,
    });
    await recordIntegrationFailureCounter({
      counterField: 'failedWebhookCount',
      extraFields: {
        lastWebhookError: errMsg,
        lastWebhookErrorAt: nowIso,
      },
    });
    return res.status(500).json({ error: 'Internal error processing webhook.' });
  }
}

import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  ECOSYSTEM_API_VERSION,
  extractRawBodyString,
  JAYSTARBLISS_SERVICE_ID,
  verifyServiceRequestSignaturePersistent,
} from '../../../_lib/ecosystemSecurity.ts';
import {
  markVerifiedJaystarblissCommunication,
  normalizeOfficialSchoolRecord,
  recordIntegrationDiagnostic,
} from '../../../_lib/jaystarblissClient.ts';
import {
  adminGetDoc,
  adminQueryCollectionEquals,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../../../_lib/firestoreAdmin.ts';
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
    rawEntityType === 'school' || rawEntityType === 'student' || rawEntityType === 'showcase'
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
 * Supported canonical events:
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
  const sigCheck = await verifyServiceRequestSignaturePersistent({
    headers: req.headers,
    method: 'POST',
    path: '/api/v1/integrations/jaystarbliss/webhooks',
    rawBody,
    expectedServiceId: JAYSTARBLISS_SERVICE_ID,
    replayNamespace: 'jbs_webhook',
  });

  if (!sigCheck.valid) {
    await recordIntegrationDiagnostic({
      category: 'webhook',
      action: 'receive_webhook',
      status: 'denied',
      httpStatus: 401,
      message: sigCheck.error || 'Rejected webhook with invalid or replayed HMAC signature.',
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
    return res.status(400).json({ error: envelopeCheck.error || 'Invalid webhook envelope.' });
  }

  const { eventId, eventType, payload, occurredAt } = envelopeCheck.envelope;
  const safeEventDocId = sanitizeEventDocId(eventId);
  const nowIso = new Date().toISOString();

  // Persistent eventId deduplication check (written ONLY after critical writes succeed)
  const existingEventSnap = await adminGetDoc(`integrationProcessedEvents/${safeEventDocId}`);
  if (existingEventSnap.exists) {
    await markVerifiedJaystarblissCommunication({ lastWebhookReceivedAt: nowIso });
    return res.status(200).json({
      received: true,
      deduplicated: true,
      eventId,
      eventType,
    });
  }

  const markEventProcessed = async (summary: Record<string, unknown>) => {
    await adminSetDoc(`integrationProcessedEvents/${safeEventDocId}`, {
      eventId,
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
            : eventType === 'school.reactivated' || eventType === 'school.approved'
              ? 'active'
              : String(payload.affiliationStatus || 'active');

      const normalized = normalizeOfficialSchoolRecord({
        id: String(payload.id || payload.schoolId || envelopeCheck.envelope.entityId || ''),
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
        lastSchoolSyncAt: nowIso,
        lastSchoolSyncStatus: 'success',
      });

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        correlationId: eventId,
        message: `Processed ${eventType} for official school "${normalized.name}" (${normalized.affiliationStatus}).`,
      });

      return res.status(200).json({ received: true, eventId, eventType, schoolId: normalized.id });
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
        payload.jaystarblissStudentId || envelopeCheck.envelope.entityId || ''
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
        await markVerifiedJaystarblissCommunication({ lastWebhookReceivedAt: nowIso });
        return res.status(200).json({
          received: true,
          ignored: true,
          eventId,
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
        await markVerifiedJaystarblissCommunication({ lastWebhookReceivedAt: nowIso });
        await recordIntegrationDiagnostic({
          category: 'webhook',
          action: eventType,
          status: 'success',
          httpStatus: 200,
          actorUid: buildBudsUid,
          correlationId: eventId,
          message: `Recorded Jaystarbliss global session logout marker for linked student.`,
        });
        return res.status(200).json({ received: true, eventId, eventType, buildBudsUid });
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

      // Reflect revocation/suspension/restoration immediately in Private Hub membership collection
      if (safeStatus === 'suspended_or_revoked' || !privateHubAccess) {
        await adminSetDoc(
          `communityMemberships/${buildBudsUid}`,
          {
            uid: buildBudsUid,
            status: safeStatus === 'suspended_or_revoked' ? 'suspended' : 'revoked',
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
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      await markEventProcessed({ entityType: 'student', entityId: buildBudsUid, status: safeStatus });
      await markVerifiedJaystarblissCommunication({ lastWebhookReceivedAt: nowIso });

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        actorUid: buildBudsUid,
        correlationId: eventId,
        message: `Updated entitlement for linked student (${safeStatus}, privateHubAccess: ${privateHubAccess}).`,
      });

      return res.status(200).json({
        received: true,
        eventId,
        eventType,
        buildBudsUid,
        status: safeStatus,
        privateHubAccess,
      });
    }

    // 3. Showcase Editorial Review Status Updates
    if (eventType === 'showcase.status_updated') {
      const externalSubmissionId = String(
        payload.submissionId || envelopeCheck.envelope.entityId || ''
      ).trim();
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
      await markVerifiedJaystarblissCommunication({ lastWebhookReceivedAt: nowIso });

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        correlationId: eventId,
        message: `Updated showcase forward ${forwardDocId} to "${nextStatus}".`,
      });

      return res.status(200).json({
        received: true,
        eventId,
        eventType,
        forwardDocId,
        status: nextStatus,
      });
    }

    return res.status(400).json({ error: `Unsupported webhook eventType "${eventType}".` });
  } catch (err) {
    await recordIntegrationDiagnostic({
      category: 'webhook',
      action: eventType,
      status: 'failed',
      httpStatus: 500,
      correlationId: eventId,
      message: err instanceof Error ? err.message : 'Webhook processing error.',
    });
    return res.status(500).json({ error: 'Internal error processing webhook.' });
  }
}

import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  extractRawBodyString,
  verifyServiceRequestSignature,
} from '../../../_lib/ecosystemSecurity.ts';
import {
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

/**
 * Signed Webhook Receiver for Jaystarbliss Studios Ecosystem Sync Events (Phases 5, 6, 8, 11).
 * Route: POST /api/v1/integrations/jaystarbliss/webhooks
 * Supported events:
 * - school.created | school.updated | school.suspended | school.deaffiliated | school.reactivated
 * - student.entitlement_updated | student.suspended | student.revoked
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
  const sigCheck = verifyServiceRequestSignature({
    headers: req.headers,
    method: 'POST',
    path: '/api/v1/integrations/jaystarbliss/webhooks',
    rawBody,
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

  let parsedBody: {
    eventId?: string;
    eventType?: string;
    data?: Record<string, unknown>;
  };
  try {
    parsedBody = JSON.parse(rawBody || '{}');
  } catch {
    return res.status(400).json({ error: 'Malformed JSON webhook payload.' });
  }

  const eventType = String(parsedBody.eventType || '').trim();
  const data = (parsedBody.data || {}) as Record<string, unknown>;
  const nowIso = new Date().toISOString();

  if (!eventType) {
    return res.status(400).json({ error: 'Missing eventType in webhook payload.' });
  }

  try {
    // 1. Official School Directory Sync Events (Phase 5)
    if (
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
            : eventType === 'school.reactivated'
              ? 'active'
              : String(data.affiliationStatus || 'active');

      const normalized = normalizeOfficialSchoolRecord({
        id: String(data.id || ''),
        name: String(data.name || ''),
        logoUrl: typeof data.logoUrl === 'string' ? data.logoUrl : undefined,
        location: typeof data.location === 'string' ? data.location : undefined,
        affiliationStatus: forcedStatus,
        updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : nowIso,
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
      await adminSetDoc(
        'integrationStatus/jaystarbliss',
        {
          lastWebhookReceivedAt: nowIso,
          lastSchoolSyncAt: nowIso,
          lastSchoolSyncStatus: 'success',
          updatedAt: nowIso,
        },
        { merge: true }
      );

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        correlationId: parsedBody.eventId,
        message: `Processed ${eventType} for official school "${normalized.name}" (${normalized.affiliationStatus}).`,
      });

      return res.status(200).json({ received: true, eventType, schoolId: normalized.id });
    }

    // 2. Student Entitlement & Suspension/Revocation Sync Events (Phases 4 & 6)
    if (
      eventType === 'student.entitlement_updated' ||
      eventType === 'student.suspended' ||
      eventType === 'student.revoked'
    ) {
      const jaystarblissStudentId = String(data.jaystarblissStudentId || '').trim();
      if (!jaystarblissStudentId) {
        return res.status(400).json({ error: 'jaystarblissStudentId is required.' });
      }

      const indexSnap = await adminGetDoc(`jaystarblissStudentIndex/${jaystarblissStudentId}`);
      if (!indexSnap.exists || typeof indexSnap.data?.buildBudsUid !== 'string') {
        return res.status(200).json({
          received: true,
          ignored: true,
          reason: 'Student is not yet linked in Build Buds.',
        });
      }

      const buildBudsUid = indexSnap.data.buildBudsUid;
      const requestedStatus =
        eventType === 'student.suspended' || eventType === 'student.revoked'
          ? 'suspended_or_revoked'
          : (String(data.identityStatus || 'registered_student') as StudentEntitlementState);

      const safeStatus: StudentEntitlementState = VALID_ENTITLEMENT_STATES.has(requestedStatus)
        ? requestedStatus
        : 'registered_student';
      const privateHubAccess =
        safeStatus === 'active_private_hub' && data.privateHubAccess === true;

      await adminSetDoc(
        `jaystarblissIdentityLinks/${buildBudsUid}`,
        {
          identityStatus: safeStatus,
          privateHubAccess,
          entitlementLastUpdatedAt:
            typeof data.entitlementLastUpdatedAt === 'string'
              ? data.entitlementLastUpdatedAt
              : nowIso,
          ...(typeof data.schoolId === 'string' ? { schoolId: data.schoolId } : {}),
          ...(typeof data.schoolName === 'string' ? { schoolName: data.schoolName } : {}),
          ...(typeof data.publicityPermission === 'string'
            ? { publicityPermission: data.publicityPermission }
            : {}),
          updatedAt: nowIso,
        },
        { merge: true }
      );

      // Reflect revocation/suspension immediately in Private Hub membership collection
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

      await adminSetDoc(
        'integrationStatus/jaystarbliss',
        { lastWebhookReceivedAt: nowIso, updatedAt: nowIso },
        { merge: true }
      );

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        actorUid: buildBudsUid,
        correlationId: parsedBody.eventId,
        message: `Updated entitlement for linked student (${safeStatus}, privateHubAccess: ${privateHubAccess}).`,
      });

      return res.status(200).json({ received: true, eventType, buildBudsUid, status: safeStatus });
    }

    // 3. Showcase Editorial Review Status Updates (Phase 8)
    if (eventType === 'showcase.status_updated') {
      const externalSubmissionId = String(data.submissionId || '').trim();
      const buildBudsProjectId = String(data.buildBudsProjectId || '').trim();
      const nextStatus = String(data.status || '').trim() as ShowcaseForwardStatus;

      if (!VALID_SHOWCASE_STATUSES.has(nextStatus)) {
        return res.status(400).json({ error: `Invalid showcase status "${nextStatus}".` });
      }

      let forwardDocId = '';
      if (buildBudsProjectId) {
        const candidateId = `fwd_${buildBudsProjectId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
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
        updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : nowIso,
      };
      if (typeof data.reviewerResponse === 'string') {
        patch.reviewerResponse = data.reviewerResponse.slice(0, 1000);
      }
      if (typeof data.publishedUrl === 'string' && data.publishedUrl.startsWith('https://')) {
        patch.publishedUrl = data.publishedUrl;
      }
      if (typeof data.publishedAt === 'string') {
        patch.publishedAt = data.publishedAt;
      }

      await adminSetDoc(`jaystarblissShowcaseForwards/${forwardDocId}`, patch, { merge: true });
      await adminSetDoc(
        'integrationStatus/jaystarbliss',
        { lastWebhookReceivedAt: nowIso, updatedAt: nowIso },
        { merge: true }
      );

      await recordIntegrationDiagnostic({
        category: 'webhook',
        action: eventType,
        status: 'success',
        httpStatus: 200,
        correlationId: parsedBody.eventId,
        message: `Updated showcase forward ${forwardDocId} to "${nextStatus}".`,
      });

      return res.status(200).json({ received: true, eventType, forwardDocId, status: nextStatus });
    }

    return res.status(400).json({ error: `Unsupported webhook eventType "${eventType}".` });
  } catch (err) {
    await recordIntegrationDiagnostic({
      category: 'webhook',
      action: eventType,
      status: 'failed',
      httpStatus: 500,
      correlationId: parsedBody.eventId,
      message: err instanceof Error ? err.message : 'Webhook processing error.',
    });
    return res.status(500).json({ error: 'Internal error processing webhook.' });
  }
}

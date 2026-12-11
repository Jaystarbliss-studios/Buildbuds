import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import {
  fetchShowcaseStatusFromJaystarbliss,
  markVerifiedJaystarblissCommunication,
  recordIntegrationDiagnostic,
} from '../_lib/jaystarblissClient.ts';
import {
  adminGetDoc,
  adminListCollection,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import type {
  JaystarblissShowcaseForward,
  ShowcaseForwardStatus,
} from '../../src/types/ecosystem.ts';

const VALID_FORWARD_STATUSES = new Set<ShowcaseForwardStatus>([
  'pending_review',
  'under_review',
  'changes_requested',
  'approved',
  'published',
  'rejected',
]);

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
 * Refreshes forwarded showcase submission statuses directly from Jaystarbliss Studios API (V1.1).
 * Build Buds admins can NEVER edit submission status manually — status updates only flow from
 * authenticated Jaystarbliss API responses or signed webhooks.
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

  const rl = checkRateLimit(`sync_forward_status:${verifiedUser.uid}`, 20, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Rate limit exceeded. Please wait a minute.' });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'Server Firestore Admin credentials (FB_ADMIN_SERVICE_ACCOUNT_JSON) are not configured.',
    });
  }

  const body = parseBody(req.body);
  const targetForwardId = typeof body.forwardId === 'string' ? body.forwardId.trim() : '';

  const targets: JaystarblissShowcaseForward[] = [];
  if (targetForwardId) {
    const snap = await adminGetDoc(`jaystarblissShowcaseForwards/${targetForwardId}`);
    if (!snap.exists || !snap.data) {
      return res.status(404).json({ error: 'Forwarded submission record not found.' });
    }
    targets.push(snap.data as unknown as JaystarblissShowcaseForward);
  } else {
    const all = await adminListCollection('jaystarblissShowcaseForwards', { maxDocs: 100 });
    for (const item of all) {
      const rec = item.data as unknown as JaystarblissShowcaseForward;
      if (rec.externalSubmissionId && rec.status !== 'published' && rec.status !== 'rejected') {
        targets.push(rec);
      }
    }
  }

  const nowIso = new Date().toISOString();
  const updatedRecords: JaystarblissShowcaseForward[] = [];
  let failedCount = 0;

  for (const record of targets) {
    if (!record.externalSubmissionId) continue;
    const statusRes = await fetchShowcaseStatusFromJaystarbliss({
      externalSubmissionId: record.externalSubmissionId,
    });
    if (!statusRes.ok || !statusRes.data) {
      failedCount += 1;
      await recordIntegrationDiagnostic({
        category: 'showcase_forward',
        action: 'sync_status',
        status: statusRes.notConfigured ? 'not_configured' : 'failed',
        httpStatus: statusRes.status,
        actorUid: verifiedUser.uid,
        message: statusRes.error || `Failed to refresh status for ${record.id}.`,
      });
      continue;
    }

    const nextStatus = VALID_FORWARD_STATUSES.has(statusRes.data.status)
      ? statusRes.data.status
      : record.status;

    const patch: Record<string, unknown> = {
      status: nextStatus,
      lastStatusSyncAt: nowIso,
      updatedAt: statusRes.data.updatedAt || nowIso,
    };
    if (statusRes.data.reviewerResponse !== undefined) {
      patch.reviewerResponse = statusRes.data.reviewerResponse;
    }
    if (statusRes.data.publishedUrl !== undefined) {
      patch.publishedUrl = statusRes.data.publishedUrl;
    }
    if (statusRes.data.publishedAt !== undefined) {
      patch.publishedAt = statusRes.data.publishedAt;
    }

    await adminSetDoc(`jaystarblissShowcaseForwards/${record.id}`, patch, { merge: true });
    updatedRecords.push({ ...record, ...(patch as Partial<JaystarblissShowcaseForward>) });
  }

  if (updatedRecords.length > 0) {
    await markVerifiedJaystarblissCommunication();
  }

  return res.status(200).json({
    refreshed: updatedRecords.length,
    failed: failedCount,
    records: updatedRecords,
    syncedAt: nowIso,
  });
}

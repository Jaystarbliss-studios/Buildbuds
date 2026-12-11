import crypto from 'node:crypto';
import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import {
  adminListCollection,
  adminSetDoc,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';

const BLOCKED_PLACEHOLDER_NAMES = new Set([
  '',
  'not specified',
  'build buds',
  'build buds community',
  'build buds network',
  'build buds creator club',
  'public member',
  'public community account',
  'school or academy',
  'school or club',
  'school / academy',
  'school / club',
  'jaystarbliss studios partner school',
  'jaystarbliss partner school',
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
 * Authenticated Missing-School Review Request endpoint.
 * Route: POST /api/schools/request-review
 *
 * Allows authenticated Build Buds users whose official Jaystarbliss-affiliated school is not
 * yet listed in `officialSchools` to submit a review request for administrators.
 * NEVER creates or alters records inside `officialSchools`.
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
    return res.status(401).json({ error: 'Authentication required to request a school review.' });
  }

  const rl = checkRateLimit(`school_review:${verifiedUser.uid}`, 5, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({
      error: 'Too many school review requests. Please wait a minute before trying again.',
    });
  }

  const body = parseBody(req.body);
  const requestedSchoolName = String(body.requestedSchoolName || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
  const cityOrLocation = String(body.cityOrLocation || body.location || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
  const studentFullName = String(body.studentFullName || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 100);
  const notes = String(body.notes || '')
    .trim()
    .slice(0, 600);

  if (!requestedSchoolName || requestedSchoolName.length < 3) {
    return res.status(400).json({ error: 'Please enter a valid school name (at least 3 characters).' });
  }

  if (BLOCKED_PLACEHOLDER_NAMES.has(requestedSchoolName.toLowerCase())) {
    return res.status(400).json({
      error: 'Please enter your actual school name rather than a generic placeholder.',
    });
  }

  if (!isFirestoreAdminConfigured()) {
    return res.status(503).json({
      error: 'School review submissions are temporarily unavailable while server credentials are configured.',
    });
  }

  try {
    const existingOfficial = await adminListCollection('officialSchools', { maxDocs: 500 });
    const normalizedInput = requestedSchoolName.toLowerCase();
    const matchedOfficial = existingOfficial.find(
      (doc) => String(doc.data?.name || '').trim().replace(/\s+/g, ' ').toLowerCase() === normalizedInput
    );

    if (matchedOfficial) {
      const status = String(matchedOfficial.data?.affiliationStatus || 'active');
      if (status === 'active') {
        return res.status(409).json({
          error: `"${String(matchedOfficial.data?.name || requestedSchoolName)}" is already in the official school dropdown.`,
        });
      }
      return res.status(409).json({
        error: `"${String(matchedOfficial.data?.name || requestedSchoolName)}" is currently ${status} by Jaystarbliss Studios and cannot be added manually.`,
      });
    }

    const requestId = `srr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const nowIso = new Date().toISOString();

    const record = {
      id: requestId,
      uid: verifiedUser.uid,
      requesterEmail: verifiedUser.email || '',
      requestedSchoolName,
      cityOrLocation,
      studentFullName,
      notes,
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    await adminSetDoc(`schoolReviewRequests/${requestId}`, record);

    return res.status(201).json({
      submitted: true,
      request: record,
      message:
        'Your missing school review request has been sent to Build Buds and Jaystarbliss Studios administrators.',
    });
  } catch {
    return res.status(500).json({
      error: 'Could not save your school review request. Please try again.',
    });
  }
}

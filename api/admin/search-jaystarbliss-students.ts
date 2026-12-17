import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import {
  applyStrictCorsHeaders,
  checkRateLimit,
  sanitizePlainText,
} from '../_lib/ecosystemSecurity.ts';
import {
  adminGetDoc,
  isFirestoreAdminConfigured,
} from '../_lib/firestoreAdmin.ts';
import {
  getJaystarblissConfigState,
  maskEmailAddress,
  recordIntegrationDiagnostic,
  searchJaystarblissStudents,
} from '../_lib/jaystarblissClient.ts';
import type {
  JaystarblissStudentSearchResponse,
  JaystarblissStudentSearchResult,
} from '../../src/types/ecosystem.ts';

export function evaluateStudentSearchAmbiguity(params: {
  query: string;
  searchBy: 'auto' | 'student_id' | 'name' | 'email' | 'school';
  results: JaystarblissStudentSearchResult[];
}): { requiresAdditionalVerification: boolean; warningMessage?: string } {
  const { query, searchBy, results } = params;
  if (results.length === 0) {
    return { requiresAdditionalVerification: false };
  }

  const normalizedQuery = query.trim().toLowerCase();
  const exactIdMatch = results.some(
    (r) => r.jaystarblissStudentId.trim().toLowerCase() === normalizedQuery
  );

  // Never allow name-only or ambiguous multi-match linking without unique disambiguation
  if (results.length > 1 && !exactIdMatch) {
    return {
      requiresAdditionalVerification: true,
      warningMessage:
        'Multiple official Jaystarbliss student records matched. Verify the official Student ID, school, and masked email before submitting a link request.',
    };
  }

  if (
    !exactIdMatch &&
    (searchBy === 'name' || searchBy === 'school' || !normalizedQuery.includes('@'))
  ) {
    const first = results[0];
    if (!first.schoolName && !first.maskedEmail) {
      return {
        requiresAdditionalVerification: true,
        warningMessage:
          'Name-only match cannot be confirmed without additional identifying details. Search by official Student ID or registered email.',
      };
    }
    if (searchBy === 'name') {
      return {
        requiresAdditionalVerification: true,
        warningMessage:
          'Confirm the official Jaystarbliss Student ID, registered school, and masked email before submitting this link request.',
      };
    }
  }

  return { requiresAdditionalVerification: false };
}

/**
 * Admin-only server proxy for searching official Jaystarbliss Studios student records.
 * Route: GET /api/admin/search-jaystarbliss-students?q=...&searchBy=auto|student_id|name|email|school&schoolId=...
 *
 * Security invariants:
 * - Requires authenticated Build Buds Super Admin Firebase ID token.
 * - Uses authenticated HTTPS V1.1 server-to-server request to Jaystarbliss (never accesses JBS DB directly).
 * - Never returns full student rosters (strictly capped to <= 15 results).
 * - Masks student email addresses and exposes only minimum matching attributes.
 */
export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (!applyStrictCorsHeaders(req, res, 'GET, OPTIONS')) {
    return res.status(403).json({ error: 'Origin not permitted.' });
  }
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed. Use GET.' });
  }

  const verifiedUser = await verifyFirebaseIdTokenOptional(req.headers.authorization);
  if (!verifiedUser || !verifiedUser.isAdmin) {
    return res.status(403).json({
      error: 'Only authorized Build Buds Super Admins can search official Jaystarbliss student records.',
    });
  }

  const rl = checkRateLimit(`admin-jbs-search:${verifiedUser.uid}`, 30, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many search requests. Please wait a moment.' });
  }

  const rawQuery = sanitizePlainText(
    Array.isArray(req.query?.q) ? req.query?.q[0] : req.query?.q,
    100
  );
  const rawSearchBy = sanitizePlainText(
    Array.isArray(req.query?.searchBy) ? req.query?.searchBy[0] : req.query?.searchBy,
    24
  ).toLowerCase();
  const schoolId = sanitizePlainText(
    Array.isArray(req.query?.schoolId) ? req.query?.schoolId[0] : req.query?.schoolId,
    120
  );

  if (rawQuery.length < 2) {
    return res.status(400).json({
      error: 'Enter at least 2 characters (Student ID, full name, registered email, or school) to search.',
    });
  }

  const allowedSearchBy = new Set(['auto', 'student_id', 'name', 'email', 'school']);
  const searchBy = (
    allowedSearchBy.has(rawSearchBy) ? rawSearchBy : 'auto'
  ) as 'auto' | 'student_id' | 'name' | 'email' | 'school';

  const cfg = getJaystarblissConfigState();
  if (!cfg.outboundConfigured) {
    const response: JaystarblissStudentSearchResponse = {
      results: [],
      requiresAdditionalVerification: false,
      warningMessage:
        'Jaystarbliss Studios outbound API is not configured yet. Configure JBS_INTEGRATION_API_BASE_URL and JBS_OUTBOUND_HMAC_SECRET to search official student records.',
      source: 'not_configured',
    };
    return res.status(503).json(response);
  }

  const apiRes = await searchJaystarblissStudents({
    query: rawQuery,
    searchBy,
    schoolId: schoolId || undefined,
    limit: 10,
    requestedByAdminId: verifiedUser.uid,
    requestedByAdminName: verifiedUser.displayName || verifiedUser.email || 'Build Buds Administrator',
  });

  if (!apiRes.ok) {
    await recordIntegrationDiagnostic({
      category: 'identity_link',
      action: 'search_jaystarbliss_students',
      status: apiRes.notConfigured ? 'not_configured' : 'failed',
      httpStatus: apiRes.status,
      retryCount: apiRes.retriesUsed,
      actorUid: verifiedUser.uid,
      message: apiRes.error || 'Official Jaystarbliss student search failed.',
    });
    return res.status(apiRes.status >= 400 && apiRes.status < 600 ? apiRes.status : 502).json({
      error:
        apiRes.error ||
        'Could not search official Jaystarbliss Studios student records right now.',
    });
  }

  const rawItems = Array.isArray(apiRes.data?.students)
    ? apiRes.data.students
    : Array.isArray(apiRes.data?.results)
      ? apiRes.data.results
      : [];

  const capped = rawItems.slice(0, 10);
  const results: JaystarblissStudentSearchResult[] = [];

  for (const item of capped) {
    const studentId = sanitizePlainText(item.jaystarblissStudentId || item.studentId, 120);
    const fullName = sanitizePlainText(item.fullName || item.displayName, 120);
    if (!studentId || !fullName) continue;

    let alreadyLinkedToBuildBudsUid: string | null = null;
    if (isFirestoreAdminConfigured()) {
      try {
        const idxSnap = await adminGetDoc(`jaystarblissStudentIndex/${studentId}`);
        if (idxSnap.exists && idxSnap.data?.buildBudsUid) {
          alreadyLinkedToBuildBudsUid = String(idxSnap.data.buildBudsUid);
        }
      } catch {
        // Non-fatal lookup
      }
    }

    const maskedEmail = item.maskedEmail
      ? sanitizePlainText(item.maskedEmail, 120)
      : maskEmailAddress(item.email);

    results.push({
      jaystarblissStudentId: studentId,
      fullName,
      ...(item.schoolId ? { schoolId: sanitizePlainText(item.schoolId, 120) } : {}),
      ...(item.schoolName ? { schoolName: sanitizePlainText(item.schoolName, 140) } : {}),
      ...(maskedEmail ? { maskedEmail } : {}),
      verificationStatus: sanitizePlainText(
        item.verificationStatus || item.identityStatus || 'registered_student',
        48
      ),
      ...(item.identityStatus ? { identityStatus: item.identityStatus } : {}),
      alreadyLinked: Boolean(item.alreadyLinked),
      alreadyLinkedToBuildBudsUid,
    });
  }

  const ambiguity = evaluateStudentSearchAmbiguity({
    query: rawQuery,
    searchBy,
    results,
  });

  await recordIntegrationDiagnostic({
    category: 'identity_link',
    action: 'search_jaystarbliss_students',
    status: 'success',
    httpStatus: 200,
    actorUid: verifiedUser.uid,
    message: `Returned ${results.length} official Jaystarbliss student match(es) for admin search.`,
  });

  const payload: JaystarblissStudentSearchResponse = {
    results,
    requiresAdditionalVerification: ambiguity.requiresAdditionalVerification,
    ...(ambiguity.warningMessage ? { warningMessage: ambiguity.warningMessage } : {}),
    source: 'jaystarbliss_live',
  };

  return res.status(200).json(payload);
}

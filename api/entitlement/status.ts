import type { ApiRequest, ApiResponse } from '../cloudinary/signature.ts';
import { verifyFirebaseIdTokenOptional } from '../_lib/firebaseAuthVerifier.ts';
import { applyStrictCorsHeaders, checkRateLimit } from '../_lib/ecosystemSecurity.ts';
import { evaluateStudentPublishingEntitlement } from '../_lib/privateHubEntitlement.ts';
import type { StudentEntitlementCheckResponse } from '../../src/types/ecosystem.ts';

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
  if (!verifiedUser) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const rl = checkRateLimit(`entitlement:${verifiedUser.uid}`, 30, 60_000);
  if (!rl.allowed) {
    return res.status(429).json({ error: 'Too many entitlement checks. Please wait a moment.' });
  }

  const evaluation = await evaluateStudentPublishingEntitlement({
    verifiedUser,
    action: 'publish_post',
  });

  const responsePayload: StudentEntitlementCheckResponse = {
    authenticated: true,
    uid: verifiedUser.uid,
    isAdmin: evaluation.isAdmin,
    linkedToJaystarbliss: evaluation.linkedToJaystarbliss,
    ...(evaluation.jaystarblissStudentId
      ? { jaystarblissStudentId: evaluation.jaystarblissStudentId }
      : {}),
    identityStatus: evaluation.identityStatus,
    canPublishStudentContent: evaluation.allowed,
    privateHubAccess: evaluation.privateHubAccess,
    checkedAt: evaluation.checkedAt,
    source: evaluation.source,
    message: evaluation.message,
  };

  return res.status(200).json(responsePayload);
}

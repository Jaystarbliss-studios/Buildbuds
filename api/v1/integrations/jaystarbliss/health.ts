import type { ApiRequest, ApiResponse } from '../../../cloudinary/signature.ts';
import {
  applyStrictCorsHeaders,
  ECOSYSTEM_API_VERSION,
} from '../../../_lib/ecosystemSecurity.ts';
import { getJaystarblissConfigState } from '../../../_lib/jaystarblissClient.ts';
import { isFirestoreAdminConfigured } from '../../../_lib/firestoreAdmin.ts';

/**
 * Integration Health Check Endpoint (Phase 11).
 * Route: GET /api/v1/integrations/jaystarbliss/health
 * Exposes readiness flags and version metadata without leaking any secrets or credentials.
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

  const jbsCfg = getJaystarblissConfigState();
  const firebaseAdminReady = isFirestoreAdminConfigured();
  const cloudinaryReady = Boolean(
    process.env.CLOUDINARY_CLOUD_NAME?.trim() &&
      process.env.CLOUDINARY_API_KEY?.trim() &&
      process.env.CLOUDINARY_API_SECRET?.trim()
  );

  return res.status(200).json({
    service: 'build-buds-ecosystem-integration',
    apiVersion: ECOSYSTEM_API_VERSION,
    status: jbsCfg.configured && firebaseAdminReady ? 'ready' : 'awaiting_external_configuration',
    timestamp: new Date().toISOString(),
    checks: {
      jaystarblissApiConfigured: jbsCfg.configured,
      hmacSigningConfigured: jbsCfg.hmacSecretConfigured,
      ssoConfigured: jbsCfg.ssoConfigured,
      firebaseAdminConfigured: firebaseAdminReady,
      cloudinaryConfigured: cloudinaryReady,
    },
  });
}
